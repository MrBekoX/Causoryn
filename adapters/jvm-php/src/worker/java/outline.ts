/**
 * The Java language support: one iterative walk over the syntax tree that collects declarations,
 * imports, supertypes, call sites, tests, routes and cyclomatic complexity, and the facts that need
 * the whole file are settled when the walk is over. Comments and string contents are never entered,
 * so a text block that contains `@Test` or a commented-out route produces no fact.
 */
import { referenceKey } from "../names.js";
import { walkPreOrder } from "../walk.js";
import type { LanguageSupport, OutlineFile, SourceFile, TreeCursorLike, WalkLimits } from "../types.js";
import { headerDamaged } from "../common/damaged-headers.js";
import { hasDangerousEscape } from "../common/java-escapes.js";
import { hidesAfterLoneCarriageReturn } from "../comments.js";
import { scanLedger } from "../extras.js";
import { enterCall, qualifierOf, settleCalls } from "./calls.js";
import {
  enterAnonymousBody,
  enterBinding,
  enterAnnotationElement,
  enterEnumConstant,
  enterMember,
  enterType,
  enterVariables,
  isTypeDeclaration,
  MAX_OVERLOADS,
  noteDamagedHeader,
} from "./declarations.js";
import { readImport, readPackage } from "./imports.js";
import { typeNameOf } from "./syntax.js";
import { buildRoutes } from "./routes.js";
import { JavaState } from "./state.js";
import { buildTests } from "./tests.js";

/** Most over-the-bound overload names that are named in warnings. */
const MAX_REPORTED_CAPS = 20;
/** Longest identifier kept as a referenced name. */

const MEMBER_NODES: ReadonlySet<string> = new Set([
  "method_declaration",
  "constructor_declaration",
  "compact_constructor_declaration",
]);
/** The nodes that are the body of a type or a member: what is in them is not a part of the header. */
const BODY_NODES: ReadonlySet<string> = new Set(["class_body", "interface_body", "enum_body", "annotation_type_body", "block", "constructor_body"]);
const VARIABLE_NODES: ReadonlySet<string> = new Set(["field_declaration", "constant_declaration", "local_variable_declaration"]);
const BINDING_NODES: ReadonlySet<string> = new Set([
  "formal_parameter",
  "spread_parameter",
  "catch_formal_parameter",
  "instanceof_expression",
  "enhanced_for_statement",
  "resource",
  "lambda_expression",
  "type_pattern",
  "record_pattern_component",
]);
const CALL_NODES: ReadonlySet<string> = new Set(["method_invocation", "object_creation_expression", "explicit_constructor_invocation"]);

function enterNode(state: JavaState, cursor: TreeCursorLike, depth: number): boolean {
  const type = cursor.nodeType;
  state.kinds[depth] = type;
  state.ends[depth] = cursor.endIndex;
  state.starts[depth] = cursor.startIndex;
  // The supertype of the anonymous class of a qualified creation is a member type of its qualifier, which is not read: it is not written (JLS 15.9.1).
  if (type === "object_creation_expression") state.creations[depth] = qualifierOf(cursor.currentNode) === null ? typeNameOf(cursor.currentNode.childForFieldName("type")) : undefined;
  state.counter.visit(type, cursor);
  switch (type) {
    case "line_comment":
    case "block_comment":
    case "string_literal":
    case "module_declaration":
      return false;
    case "ERROR":
      state.damaged.push(depth);
      return true;
    case "package_declaration": {
      const namespace = readPackage(cursor);
      if (namespace !== undefined && state.namespace === "") state.namespace = namespace;
      if (namespace === undefined) state.unreadableImport = state.cut = true;
      return false;
    }
    case "import_declaration": {
      const decl = readImport(cursor);
      if (decl !== undefined) state.imports.push(decl);
      else state.unreadableImport = state.cut = true;
      return false;
    }
    case "marker_annotation":
    case "annotation": {
      // The annotation itself was read with its declaration; only its type name is a reference.
      const name = cursor.currentNode.childForFieldName("name")?.text;
      if (name !== undefined) state.references.add(referenceKey(name.slice(name.lastIndexOf(".") + 1)));
      return false;
    }
    case "identifier":
    case "type_identifier": {
      // A name that is being declared (or called) is not a reference to a type.
      if (cursor.currentFieldName !== "name") {
        const text = cursor.nodeText;
        state.references.add(referenceKey(text));
      }
      return true;
    }
    case "class_body":
      if (state.kinds[depth - 1] === "object_creation_expression" || state.kinds[depth - 1] === "enum_constant") {
        enterAnonymousBody(state, depth, state.kinds[depth - 1] === "object_creation_expression" ? state.creations[depth - 1] : undefined);
      }
      return true;
    default:
      break;
  }
  if (isTypeDeclaration(type) || MEMBER_NODES.has(type)) {
    if (isTypeDeclaration(type)) enterType(state, cursor, depth);
    else enterMember(state, cursor, depth);
    // A declaration whose header the parser could not read is misread, not missing: its name and its type are not proven (see `common/damaged-headers.ts`).
    if (state.damaged.length > 0 || headerDamaged(cursor.currentNode, BODY_NODES)) noteDamagedHeader(state, cursor.currentNode);
  } else if (type === "annotation_type_element_declaration") enterAnnotationElement(state, cursor);
  else if (VARIABLE_NODES.has(type)) enterVariables(state, cursor);
  else if (type === "enum_constant") enterEnumConstant(state, cursor);
  else if (BINDING_NODES.has(type)) enterBinding(state, cursor, depth);
  else if (CALL_NODES.has(type)) enterCall(state, cursor);
  return true;
}

function leaveNode(state: JavaState, depth: number): void {
  if (state.damaged[state.damaged.length - 1] === depth) state.damaged.pop();
  const action = state.leaveAt[depth];
  if (action === undefined) return;
  state.leaveAt[depth] = undefined;
  action();
}

/** The outline of one parsed Java file. */
export function outlineJava(root: TreeCursorLike, file: SourceFile, limits: WalkLimits): OutlineFile {
  const state = new JavaState(file.path);
  const damaged = root.currentNode.hasError;
  walkPreOrder(
    root,
    limits,
    (cursor, depth) => enterNode(state, cursor, depth),
    (_cursor, depth) => leaveNode(state, depth),
  );
  // A unicode escape that may change a token makes the text the parser read another text than the one Java reads (JLS 3.3): the file is unreadable (see `common/java-escapes.ts`).
  // A lone CR ends a line comment for Java (JLS 3.4, 3.7) and not for the parser: what follows it on the line is code that the parser read as a comment (see `comments.ts`).
  if (hasDangerousEscape(file.content) || hidesAfterLoneCarriageReturn(file.content, "java")) scanLedger.unreadScans += 1;
  // A walk cut by a budget leaves scopes open; closing them keeps the counted bodies.
  for (let depth = state.leaveAt.length - 1; depth >= 0; depth -= 1) leaveNode(state, depth);

  const { tests, unfit } = buildTests(state.members, state.imports, state.counter);
  const { routes, warnings: routeWarnings } = buildRoutes(state.members, state.imports);
  const warnings = [
    ...(damaged ? ["the file has syntax errors; declarations and calls in the damaged region may be missing"] : []),
    ...routeWarnings,
    ...state.cappedOverloads.slice(0, MAX_REPORTED_CAPS).map(
      (name) => `${name} has more than ${String(MAX_OVERLOADS)} overloads; the overloads after the first ${String(MAX_OVERLOADS)} were not analyzed`,
    ),
  ];
  return {
    path: file.path,
    language: "java",
    hash: file.hash,
    namespace: state.namespace,
    symbols: state.symbols.map(({ symbol: declared, bodyKey }) => {
      const elements = state.elements.get(declared.qualifiedName);
      const capped = state.cappedOwners.has(declared.qualifiedName) ? { ...declared, membersCut: true as const } : declared;
      const marked = unfit.has(declared.qualifiedName) ? { ...capped, junit4Rejects: true as const } : capped;
      const symbol = elements === undefined ? marked : { ...marked, annotationElements: elements, ...(state.cutElements.has(declared.qualifiedName) ? { annotationElementsCut: true as const } : {}) };
      const cyclomatic = bodyKey === undefined ? undefined : state.counter.valueOf(bodyKey);
      return cyclomatic === undefined ? symbol : { ...symbol, cyclomatic };
    }),
    imports: state.imports,
    heritage: state.heritage,
    ...(state.cut ? { cut: true as const } : {}),
    ...(state.unreadableImport ? { unreadableImport: true as const } : {}),
    ...(state.damagedNames.size === 0 ? {} : { damagedNames: [...state.damagedNames].sort() }),
    ...(state.fields.length === 0 ? {} : { fields: state.fields }),
    callSites: settleCalls(state.calls),
    tests,
    routes,
    referencedNames: [...state.references].sort(),
    warnings,
  };
}

/** Everything that is not modelled; the list is part of the claimed capability level. */
export const JAVA_UNSUPPORTED_CONSTRUCTS: readonly string[] = [
  "reflection-and-dynamic-dispatch",
  "annotation-processors-and-generated-sources (Lombok, MapStruct, Dagger)",
  "overload-resolution-beyond-argument-count",
  "local-variable-type-inference (var, lambda parameter types, generic return types)",
  "calls-outside-method-and-constructor-bodies (field initializers, initializer blocks, enum constant arguments)",
  "junit3-naming-convention-tests (extends TestCase)",
  "route-paths-built-from-constants-or-expressions",
  "spring-functional-endpoints (RouterFunction)",
  "composed-route-annotations-declared-outside-the-request (meta-annotations)",
  "jaxrs-sub-resource-locators",
  "route-paths-with-escaped-regular-expression-segments",
  "jaxrs-custom-http-method-annotations (@HttpMethod)",
  "spring-composed-annotations-overriding-a-meta-attribute-by-name (Spring 6.2 and Spring 7 differ)",
  "testng-ignore-on-a-package-and-enabled-given-by-a-constant",
  "spring-inherited-mappings-with-generic-parameter-types",
  "testng-ignore-on-a-subclass-of-a-concrete-test-class (TestNG decides it by the order of the classes)",
  "overrides-whose-parameter-types-cannot-be-compared (type aliases, names the request does not declare)",
  "spring-several-request-mapping-annotations-on-one-declaration (Spring uses the first one it finds)",
  "testng-class-level-test-methods-of-interfaces (default and static interface methods of the implemented interfaces)",
  "testng-main-with-an-array-of-a-type-variable-bounded-by-another-type-variable",
  "junit-jupiter-nested-classes-of-an-abstract-class-that-no-concrete-class-of-the-request-extends",
  "junit-jupiter-composed-test-annotations-in-classes-that-jupiter-may-not-run (the composition is proven by the simple name only)",
];

/** The Java language support of the tree-sitter worker. */
export const JAVA_SUPPORT: LanguageSupport = {
  language: "java",
  analyzerId: "java-worker",
  grammarFile: "tree-sitter-java.wasm",
  v8Flags: ["--max-semi-space-size=8"],
  separator: ".",
  routeDetection: "java-spring-and-jaxrs-annotation-routes",
  unsupportedConstructs: JAVA_UNSUPPORTED_CONSTRUCTS,
  outline: outlineJava,
};
