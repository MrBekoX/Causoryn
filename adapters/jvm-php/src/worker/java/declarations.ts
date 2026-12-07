/**
 * Declarations: types (class, record, enum, interface, annotation type), methods and constructors,
 * and the variables whose declared type a call receiver may use (fields, parameters, locals).
 *
 * Members of anonymous classes, initializer blocks and enum constant bodies are not declarations: they
 * produce no node, and their calls belong to the enclosing method (or to nothing, outside a method).
 */
import type { AccessLevel, SymbolDecl, TreeCursorLike, TreeNodeLike } from "../types.js";
import { annotationsOf } from "./annotations.js";
import { readHeritage } from "./heritage.js";
import { declareVariable, type JavaState, type TypeScope } from "./state.js";
import { compactText, eachChild, spanOf, typeNameOf } from "./syntax.js";

/** Most overloads of one name in one type that are analyzed; the rest are reported and skipped. */
export const MAX_OVERLOADS = 256;

/** Graph kind of each type declaration node. */
const TYPE_KINDS: Readonly<Record<string, "Class" | "Interface">> = {
  class_declaration: "Class",
  enum_declaration: "Class",
  record_declaration: "Class",
  interface_declaration: "Interface",
  annotation_type_declaration: "Interface",
};

/** True for a node type that declares a type. */
export function isTypeDeclaration(type: string): boolean {
  return Object.hasOwn(TYPE_KINDS, type);
}

function textOf(node: TreeNodeLike | null): string | undefined {
  return node === null ? undefined : compactText(node);
}

/**
 * The members an enum has without declaring them: the static `values` and `valueOf` (JLS 8.9.3) and the
 * methods it inherits from `java.lang.Enum` (`name`, `ordinal`, `compareTo`, `getDeclaringClass`,
 * `describeConstable`); the methods of `Object` are covered separately.
 */
const ENUM_IMPLICIT_MEMBERS: readonly string[] = ["values", "valueOf", "name", "ordinal", "compareTo", "getDeclaringClass", "describeConstable"];

/** Registers the components of a record header as fields of the record and returns their names (each one has an accessor method, JLS 8.10.3). */
function declareRecordComponents(cursor: TreeCursorLike, scope: TypeScope): string[] {
  const names: string[] = [];
  eachChild(cursor, (header) => {
    if (header.currentFieldName !== "parameters") return true;
    eachChild(header, (component) => {
      if (component.nodeType !== "formal_parameter") return true;
      const node = component.currentNode;
      const name = textOf(node.childForFieldName("name"));
      if (name === undefined) return;
      names.push(name);
      declareVariable(scope.fields, name, typeNameOf(node.childForFieldName("type")));
    });
    return false;
  });
  return names;
}

/** Enters a type declaration: declares its symbol, its supertypes and opens its scope. */
export function enterType(state: JavaState, cursor: TreeCursorLike, depth: number): void {
  const node = cursor.currentNode;
  const name = textOf(node.childForFieldName("name"));
  const kind = TYPE_KINDS[cursor.nodeType];
  if (name === undefined || kind === undefined) return;
  const parent = state.currentType;
  const qualifiedName =
    parent !== undefined ? `${parent.qualifiedName}.${name}` : state.namespace === "" ? name : `${state.namespace}.${name}`;
  const chain: TypeScope[] = [];
  const scope: TypeScope = { qualifiedName, name, isInterface: kind === "Interface", annotations: annotationsOf(cursor), chain, fields: new Map() };
  chain.push(scope, ...(parent?.chain ?? []));
  const components = cursor.nodeType === "record_declaration" ? declareRecordComponents(cursor, scope) : undefined;
  const implicitMembers = cursor.nodeType === "enum_declaration" ? ENUM_IMPLICIT_MEMBERS : components;
  const symbol: SymbolDecl = {
    kind,
    qualifiedName,
    name,
    ...(parent === undefined ? {} : { parent: parent.qualifiedName }),
    span: spanOf(node),
    ...(implicitMembers === undefined || implicitMembers.length === 0 ? {} : { implicitMembers }),
  };
  state.symbols.push({ symbol, bodyKey: undefined });
  state.heritage.push(...readHeritage(cursor, qualifiedName));
  state.typeStack.push(scope);
  const savedAnonymous = state.anonymousDepth;
  state.anonymousDepth = 0;
  state.onLeave(depth, () => {
    state.typeStack.pop();
    state.anonymousDepth = savedAnonymous;
  });
}

/** Parameter count and varargs of the member under `cursor`. */
function parametersOf(cursor: TreeCursorLike): { readonly arity?: number; readonly variadic: boolean } {
  let result: { arity?: number; variadic: boolean } = { variadic: false };
  eachChild(cursor, (header) => {
    if (header.currentFieldName !== "parameters") return true;
    let count = 0;
    let variadic = false;
    eachChild(header, (parameter) => {
      if (parameter.nodeType === "formal_parameter") count += 1;
      else if (parameter.nodeType === "spread_parameter") {
        count += 1;
        variadic = true;
      }
    });
    result = { arity: count, variadic };
    return false;
  });
  return result;
}

/**
 * The access and `static` of a member, read from its modifiers (JLS 6.6.1, 8.4.3): no modifier is
 * package access in a class and public in an interface (JLS 9.4), `private` and `protected` are
 * kept, `public` is the absent access.
 */
function modifiersOf(cursor: TreeCursorLike, inInterface: boolean): { readonly access: AccessLevel | undefined; readonly isStatic: boolean } {
  let access: AccessLevel | undefined = inInterface ? undefined : "package";
  let isStatic = false;
  eachChild(cursor, (child) => {
    if (child.nodeType !== "modifiers") return true;
    eachChild(child, (modifier) => {
      switch (modifier.nodeType) {
        case "private":
          access = "private";
          break;
        case "protected":
          access = "protected";
          break;
        case "public":
          access = undefined;
          break;
        case "static":
          isStatic = true;
          break;
        default:
      }
    });
    return false;
  });
  return { access, isStatic };
}

/**
 * Enters a method, constructor or compact constructor. Members outside a named type, and members of
 * anonymous classes, are not declarations.
 */
export function enterMember(state: JavaState, cursor: TreeCursorLike, depth: number): void {
  const owner = state.currentType;
  if (owner === undefined || state.anonymousDepth > 0) return;
  const node = cursor.currentNode;
  const isMethod = cursor.nodeType === "method_declaration";
  const name = textOf(node.childForFieldName("name"));
  if (name === undefined) return;
  const qualifiedName = `${owner.qualifiedName}.${name}`;
  const seen = (state.overloads.get(qualifiedName) ?? 0) + 1;
  state.overloads.set(qualifiedName, seen);
  if (seen > MAX_OVERLOADS) {
    // Every call of the name is matched against every overload, so a hostile file with thousands of
    // overloads would make the resolution quadratic; the rest are not analyzed.
    if (seen === MAX_OVERLOADS + 1) state.cappedOverloads.push(qualifiedName);
    return;
  }
  const { arity, variadic } = parametersOf(cursor);
  const hasBody = node.childForFieldName("body") !== null;
  const bodyKey = hasBody ? state.nextBodyKey() : undefined;
  const { access, isStatic } = modifiersOf(cursor, owner.isInterface);
  const symbol: SymbolDecl = {
    kind: "Method",
    qualifiedName,
    name,
    parent: owner.qualifiedName,
    span: spanOf(node),
    ...(arity === undefined ? {} : { arity }),
    ...(variadic ? { variadic: true } : {}),
    ...(isMethod ? {} : { isConstructor: true }),
    ...(access === undefined ? {} : { access }),
    ...(isStatic ? { isStatic: true as const } : {}),
  };
  state.symbols.push({ symbol, bodyKey });
  state.members.push({ symbol, bodyKey, owner, isMethod, annotations: isMethod ? annotationsOf(cursor) : [] });
  if (bodyKey === undefined) return;
  state.bodyStack.push({ caller: qualifiedName, chain: owner.chain, variables: new Map() });
  state.counter.enter(bodyKey);
  state.onLeave(depth, () => {
    state.counter.exit();
    state.bodyStack.pop();
  });
}

/** Opens the scope of an anonymous class body (`new T() { ... }`, an enum constant body). */
export function enterAnonymousBody(state: JavaState, depth: number): void {
  state.anonymousDepth += 1;
  state.onLeave(depth, () => {
    state.anonymousDepth -= 1;
  });
}

function variableMap(state: JavaState, field: boolean): Map<string, string | undefined> | undefined {
  if (field && state.anonymousDepth === 0 && state.currentType !== undefined) return state.currentType.fields;
  return state.currentBody?.variables;
}

/** Records the declarators of a field, constant or local variable declaration. */
export function enterVariables(state: JavaState, cursor: TreeCursorLike): void {
  const field = cursor.nodeType !== "local_variable_declaration";
  const map = variableMap(state, field);
  if (map === undefined) return;
  const typeName = typeNameOf(cursor.currentNode.childForFieldName("type"));
  eachChild(cursor, (child) => {
    if (child.currentFieldName !== "declarator") return true;
    const name = textOf(child.currentNode.childForFieldName("name"));
    if (name !== undefined) declareVariable(map, name, typeName);
  });
}

/**
 * Records a parameter, a loop variable, a resource, a catch parameter or a pattern variable of the
 * body being walked. `kinds` is the node type of each depth, so a record header is told apart.
 */
export function enterBinding(state: JavaState, cursor: TreeCursorLike, depth: number): void {
  const map = state.currentBody?.variables;
  if (map === undefined) return;
  const node = cursor.currentNode;
  switch (cursor.nodeType) {
    case "formal_parameter": {
      if (state.kinds[depth - 2] === "record_declaration") return;
      const name = textOf(node.childForFieldName("name"));
      if (name !== undefined) declareVariable(map, name, typeNameOf(node.childForFieldName("type")));
      return;
    }
    case "spread_parameter": {
      eachChild(cursor, (child) => {
        if (child.nodeType !== "variable_declarator") return true;
        const name = textOf(child.currentNode.childForFieldName("name"));
        if (name !== undefined) declareVariable(map, name, undefined);
        return false;
      });
      return;
    }
    case "catch_formal_parameter": {
      const name = textOf(node.childForFieldName("name"));
      if (name === undefined) return;
      let single: TreeNodeLike | undefined;
      let count = 0;
      eachChild(cursor, (child) => {
        if (child.nodeType !== "catch_type") return true;
        eachChild(child, (alternative) => {
          if (!alternative.nodeIsNamed) return true;
          count += 1;
          single = alternative.currentNode;
        });
        return false;
      });
      declareVariable(map, name, count === 1 ? typeNameOf(single ?? null) : undefined);
      return;
    }
    case "instanceof_expression": {
      const name = textOf(node.childForFieldName("name"));
      if (name !== undefined) declareVariable(map, name, typeNameOf(node.childForFieldName("right")));
      return;
    }
    default: {
      // enhanced_for_statement and resource: a type and a name.
      const name = textOf(node.childForFieldName("name"));
      if (name !== undefined) declareVariable(map, name, typeNameOf(node.childForFieldName("type")));
    }
  }
}
