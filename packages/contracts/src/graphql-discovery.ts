import { nodeId } from "@causoryn/domain";

import { ContractDiscoveryError } from "./errors.js";
import {
  parseGraphqlSdl,
  type GraphqlDefinitionNode,
  type GraphqlDocument,
  type GraphqlEnumNode,
  type GraphqlFieldNode,
  type GraphqlInputNode,
  type GraphqlInputValueNode,
  type GraphqlObjectNode,
  type GraphqlScalarNode,
  type GraphqlSchemaNode,
  type GraphqlUnionNode,
} from "./graphql-parser.js";
import { appendAll, compareContractCandidates, compareDiagnostics, compareStrings } from "./order.js";
import type {
  ContractCandidate,
  ContractDiagnostic,
  ContractProperty,
  DiscoveryOutput,
  GraphqlDefinitionKind,
} from "./types.js";

/**
 * GraphQL SDL discovery (GraphQL specification, October 2021). Every
 * definition of a `.graphql` / `.graphqls` / `.gql` file becomes a contract
 * candidate; the syntax tree comes from the bounded hand-written parser in
 * graphql-parser.ts.
 *
 * Mapping (documented slice):
 * - object / interface / input / enum / union / scalar -> `SchemaContract`
 *   (`graphqlKind`), `properties` = fields (name, type reference, required)
 *   with field `arguments`; enum values (`type: "enum-value"`), union members
 *   (`"union-member"`) and implemented interfaces (name `&Interface`,
 *   `type: "implements"`) are members too.
 * - Query / Mutation / Subscription root fields -> one `ApiContract` per
 *   field (`method` QUERY / MUTATION / SUBSCRIPTION, `route` = field name,
 *   `properties` = arguments, `responses[0]` = the result type reference).
 *   Root types follow `schema { query: X }` when present, otherwise the
 *   default names; root types are NOT also emitted as object candidates.
 * - `extend ...` is merged into its base definition when both are in the file;
 *   an extension without a base is `partial` (the member list is incomplete).
 * - Required: a field is required when its type is non-null; an argument or
 *   input field only when it is non-null AND has no default value.
 * - Limits: descriptions, directives and default values are discarded;
 *   directive definitions are recognised and not modelled; operations and
 *   fragments are skipped (counted in a diagnostic). GraphQL candidates have
 *   no service-side anchor source, so no PRODUCES/CONSUMES edge is derived
 *   (match.ts rule 4).
 * - Cost: the tree is bounded by the 1 MiB input quota and every candidate
 *   copies only text that occurs once in the input (no `$ref` fan-out), so no
 *   ProjectionBudget is needed.
 */

/** Diagnostics kept per code; the rest of a repeated kind is summarised in one counted diagnostic. */
const MAX_DIAGNOSTICS_PER_CODE = 50;

type TypeNode = GraphqlObjectNode | GraphqlInputNode | GraphqlEnumNode | GraphqlUnionNode | GraphqlScalarNode;

type OperationKind = "query" | "mutation" | "subscription";

interface MergedType {
  readonly kind: GraphqlDefinitionKind;
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
  readonly partial: boolean;
  readonly interfaces: string[];
  readonly fields: GraphqlFieldNode[];
  readonly inputFields: GraphqlInputValueNode[];
  readonly values: string[];
  readonly members: string[];
}

const DEFAULT_ROOTS: ReadonlyMap<string, OperationKind> = new Map([
  ["Query", "query"],
  ["Mutation", "mutation"],
  ["Subscription", "subscription"],
]);

function isNonNull(type: string): boolean {
  return type.endsWith("!");
}

/** Last named type of a reference: `[Post!]!` -> `Post`. */
function namedTypeOf(type: string): string {
  let start = 0;
  let end = type.length;
  while (start < end && type.charAt(start) === "[") start += 1;
  while (end > start && (type.charAt(end - 1) === "!" || type.charAt(end - 1) === "]")) end -= 1;
  return type.slice(start, end);
}

function argumentProperty(arg: GraphqlInputValueNode): ContractProperty {
  return { name: arg.name, type: arg.type, required: isNonNull(arg.type) && !arg.hasDefault };
}

function sortedByName<T extends { readonly name: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => compareStrings(a.name, b.name));
}

/** First declaration wins; each repeated name is reported once. */
function uniqueByName<T extends { readonly name: string }>(items: readonly T[], repeated: Set<string>): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    if (seen.has(item.name)) repeated.add(item.name);
    else {
      seen.add(item.name);
      out.push(item);
    }
  }
  return out;
}

function mergeType(
  base: TypeNode | undefined,
  extensions: readonly TypeNode[],
  report: (code: string, message: string, line: number) => void,
): MergedType {
  const first = base ?? (extensions[0] as TypeNode);
  const parts: TypeNode[] = [first];
  for (const extension of base === undefined ? extensions.slice(1) : extensions) {
    if (extension.kind !== first.kind) {
      report(
        "contracts/graphql-extension-kind-mismatch",
        `extension of "${first.name}" is a ${extension.kind} but the definition is a ${first.kind}; the extension is ignored`,
        extension.line,
      );
    } else {
      parts.push(extension);
    }
  }
  const interfaces: string[] = [];
  const fields: GraphqlFieldNode[] = [];
  const inputFields: GraphqlInputValueNode[] = [];
  const values: string[] = [];
  const members: string[] = [];
  let endLine = first.endLine;
  for (const part of parts) {
    endLine = Math.max(endLine, part.endLine);
    if (part.kind === "object" || part.kind === "interface") {
      appendAll(interfaces, part.interfaces);
      appendAll(fields, part.fields);
    } else if (part.kind === "input") {
      appendAll(inputFields, part.fields);
    } else if (part.kind === "enum") {
      appendAll(values, part.values);
    } else if (part.kind === "union") {
      appendAll(members, part.members);
    }
  }
  const repeated = new Set<string>();
  const merged: MergedType = {
    kind: first.kind,
    name: first.name,
    line: first.line,
    endLine,
    partial: base === undefined,
    interfaces: [...new Set(interfaces)],
    fields: uniqueByName(fields, repeated),
    inputFields: uniqueByName(inputFields, repeated),
    values: [...new Set(values)],
    members: [...new Set(members)],
  };
  if (repeated.size > 0) {
    report(
      "contracts/graphql-duplicate-member",
      `"${first.name}" declares ${String(repeated.size)} member name(s) more than once; the first declaration of each is used`,
      first.line,
    );
  }
  return merged;
}

function rootTypes(
  schemaBase: GraphqlSchemaNode | undefined,
  schemaExtensions: readonly GraphqlSchemaNode[],
): ReadonlyMap<string, OperationKind> {
  if (schemaBase === undefined && schemaExtensions.length === 0) return DEFAULT_ROOTS;
  const roots = new Map<string, OperationKind>();
  for (const schema of [...(schemaBase === undefined ? [] : [schemaBase]), ...schemaExtensions]) {
    for (const operation of schema.operations) {
      if (!roots.has(operation.typeName)) roots.set(operation.typeName, operation.operation);
    }
  }
  return roots;
}

export function discoverGraphqlContracts(workspaceId: string, relativePath: string, text: string): DiscoveryOutput {
  if (typeof workspaceId !== "string" || workspaceId.trim().length === 0) {
    throw new ContractDiscoveryError("contracts/invalid-input", "workspaceId must not be empty");
  }
  let document: GraphqlDocument;
  try {
    document = parseGraphqlSdl(text);
  } catch (error) {
    if (error instanceof ContractDiscoveryError) {
      throw new ContractDiscoveryError(error.code, `${relativePath}: ${error.message}`, error.issues);
    }
    throw error;
  }

  const diagnostics: ContractDiagnostic[] = [];
  // A file inside the 1 MiB quota can repeat one problem 100k+ times; each kind
  // keeps its first MAX_DIAGNOSTICS_PER_CODE diagnostics and then one counted summary.
  const reportedPerCode = new Map<string, number>();
  const omittedPerCode = new Map<string, { count: number; line: number }>();
  const report = (code: string, message: string, line: number): void => {
    const reported = reportedPerCode.get(code) ?? 0;
    reportedPerCode.set(code, reported + 1);
    if (reported < MAX_DIAGNOSTICS_PER_CODE) {
      diagnostics.push({ relativePath, code, message, line });
      return;
    }
    const omitted = omittedPerCode.get(code);
    if (omitted === undefined) omittedPerCode.set(code, { count: 1, line });
    else omitted.count += 1;
  };

  const bases = new Map<string, TypeNode>();
  const extensions = new Map<string, TypeNode[]>();
  let schemaBase: GraphqlSchemaNode | undefined;
  const schemaExtensions: GraphqlSchemaNode[] = [];
  let typeDefinitions = 0;

  const classify = (definition: GraphqlDefinitionNode): void => {
    if (definition.kind === "directive") return;
    if (definition.kind === "schema") {
      if (definition.extension) schemaExtensions.push(definition);
      else if (schemaBase === undefined) schemaBase = definition;
      else report("contracts/graphql-duplicate-definition", "the schema is defined more than once; the first definition is used", definition.line);
      return;
    }
    typeDefinitions += 1;
    if (definition.extension) {
      const list = extensions.get(definition.name) ?? [];
      list.push(definition);
      extensions.set(definition.name, list);
    } else if (bases.has(definition.name)) {
      report(
        "contracts/graphql-duplicate-definition",
        `"${definition.name}" is defined more than once; the first definition is used`,
        definition.line,
      );
    } else {
      bases.set(definition.name, definition);
    }
  };
  for (const definition of document.definitions) classify(definition);

  if (document.executableSkipped > 0) {
    report(
      "contracts/graphql-executable-skipped",
      `${String(document.executableSkipped)} executable definition(s) (operations or fragments) were skipped; they are not contracts`,
      1,
    );
  }
  if (typeDefinitions === 0) {
    report("contracts/graphql-no-definitions", "no GraphQL type definitions were found; no contract was produced", 1);
  }

  const roots = rootTypes(schemaBase, schemaExtensions);
  const contracts: ContractCandidate[] = [];
  const names = [...new Set([...bases.keys(), ...extensions.keys()])].sort(compareStrings);
  for (const name of names) {
    const base = bases.get(name);
    const merged = mergeType(base, extensions.get(name) ?? [], report);
    const operation = merged.kind === "object" ? roots.get(name) : undefined;
    if (operation !== undefined) {
      for (const field of sortedByName(merged.fields)) {
        contracts.push(operationCandidate(workspaceId, relativePath, name, operation, field));
      }
      continue;
    }
    if (merged.partial) {
      report(
        "contracts/graphql-extension-without-base",
        `"${name}" is only extended in this file; its member list is incomplete (partial)`,
        merged.line,
      );
    }
    contracts.push(typeCandidate(workspaceId, relativePath, merged));
  }

  for (const [code, omitted] of omittedPerCode) {
    diagnostics.push({
      relativePath,
      code,
      message: `${String(omitted.count)} more diagnostic(s) of this kind were omitted (the first ${String(MAX_DIAGNOSTICS_PER_CODE)} are listed)`,
      line: omitted.line,
    });
  }

  return {
    contracts: contracts.sort(compareContractCandidates),
    diagnostics: diagnostics.sort(compareDiagnostics),
  };
}

function operationCandidate(
  workspaceId: string,
  relativePath: string,
  typeName: string,
  operation: OperationKind,
  field: GraphqlFieldNode,
): ContractCandidate {
  const qualifiedName = `${typeName}.${field.name}`;
  const args = sortedByName(field.args).map(argumentProperty);
  const resultType = namedTypeOf(field.type);
  return {
    contractId: nodeId({ workspaceId, kind: "ApiContract", qualifiedName, relativePath }),
    sourceKind: "graphql",
    nodeKind: "ApiContract",
    name: qualifiedName,
    qualifiedName,
    method: operation.toUpperCase(),
    route: field.name,
    graphqlKind: "operation",
    responseSchemaIds: [resultType],
    responses: [{ status: "data", schemaId: resultType, bodyType: field.type, resolved: true, properties: [] }],
    properties: args,
    requiredPropertyNames: args.filter((arg) => arg.required).map((arg) => arg.name),
    resolvedRefs: [],
    certainty: "full",
    evidence: { relativePath, startLine: field.line, endLine: field.endLine },
    diagnostics: [],
  };
}

function typeCandidate(workspaceId: string, relativePath: string, merged: MergedType): ContractCandidate {
  let properties: ContractProperty[] = [];
  let requiredPropertyNames: string[] = [];
  if (merged.kind === "object" || merged.kind === "interface") {
    const fields: ContractProperty[] = merged.fields.map((field) => ({
      name: field.name,
      type: field.type,
      required: isNonNull(field.type),
      ...(field.args.length === 0 ? {} : { arguments: sortedByName(field.args).map(argumentProperty) }),
    }));
    const implemented: ContractProperty[] = merged.interfaces.map((name) => ({
      name: `&${name}`,
      type: "implements",
      required: true,
    }));
    properties = sortedByName([...fields, ...implemented]);
    requiredPropertyNames = fields.filter((field) => field.required).map((field) => field.name).sort(compareStrings);
  } else if (merged.kind === "input") {
    properties = sortedByName(merged.inputFields.map(argumentProperty));
    requiredPropertyNames = properties.filter((property) => property.required).map((property) => property.name);
  } else if (merged.kind === "enum") {
    properties = sortedByName(merged.values.map((name) => ({ name, type: "enum-value", required: true })));
  } else if (merged.kind === "union") {
    properties = sortedByName(merged.members.map((name) => ({ name, type: "union-member", required: true })));
  }
  return {
    contractId: nodeId({ workspaceId, kind: "SchemaContract", qualifiedName: merged.name, relativePath }),
    sourceKind: "graphql",
    nodeKind: "SchemaContract",
    name: merged.name,
    qualifiedName: merged.name,
    graphqlKind: merged.kind,
    responseSchemaIds: [],
    properties,
    requiredPropertyNames,
    resolvedRefs: [],
    certainty: merged.partial ? "partial" : "full",
    evidence: { relativePath, startLine: merged.line, endLine: merged.endLine },
    diagnostics: merged.partial
      ? ["graphql: extension without a base definition in this file — the member list is incomplete"]
      : [],
  };
}
