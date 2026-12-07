/**
 * Declarations: types (class, record, enum, interface, annotation type), methods and constructors,
 * and the variables whose declared type a call receiver may use (fields, parameters, locals).
 *
 * Members of anonymous classes, initializer blocks and enum constant bodies are not declarations: they
 * produce no node, and their calls belong to the enclosing method (or to nothing, outside a method).
 */
import type { AccessLevel, ImplicitMember, SymbolDecl, TreeCursorLike, TreeNodeLike } from "../types.js";
import { localTypeName } from "../common/local-names.js";
import { UNREADABLE_PARAMETER } from "../common/overloads.js";
import { isPlatformType } from "../common/platform-types.js";
import { annotationsOf } from "./annotations.js";
import { readHeritage } from "./heritage.js";
import { declareVariable, type JavaState, type TypeScope } from "./state.js";
import { compactText, eachChild, spanOf, stripTypeArguments, typeNameOf } from "./syntax.js";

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
 * The members an enum has without declaring them: the static `values` and `valueOf` (JLS 8.9.3), the static
 * `Enum.valueOf(Class, String)` it inherits, and the methods it inherits from `java.lang.Enum` (`name`, `ordinal`,
 * `compareTo`, `getDeclaringClass`, `describeConstable`); the methods of `Object` are covered separately. A method of the
 * enum with the same name and number of parameters is an overload of one of them, never a replacement.
 */
const ENUM_IMPLICIT_MEMBERS: readonly ImplicitMember[] = [
  { name: "values", arity: 0, isStatic: true },
  { name: "valueOf", arity: 1, isStatic: true },
  { name: "valueOf", arity: 2, isStatic: true },
  { name: "name", arity: 0 },
  { name: "ordinal", arity: 0 },
  { name: "compareTo", arity: 1 },
  { name: "getDeclaringClass", arity: 0 },
  { name: "describeConstable", arity: 0 },
];

/** Registers the components of a record header as fields of the record and returns their accessors (JLS 8.10.3: a declared accessor takes the place of the implicit one). */
function declareRecordComponents(cursor: TreeCursorLike, scope: TypeScope): ImplicitMember[] {
  const names: ImplicitMember[] = [];
  eachChild(cursor, (header) => {
    if (header.currentFieldName !== "parameters") return true;
    eachChild(header, (component) => {
      if (component.nodeType !== "formal_parameter") return true;
      const node = component.currentNode;
      const name = textOf(node.childForFieldName("name"));
      if (name === undefined) return;
      names.push({ name, arity: 0, replaceable: true });
      declareVariable(scope.fields, name, typeNameOf(node.childForFieldName("type")));
    });
    return false;
  });
  return names;
}

/** The nodes a member type of a class or interface stands directly in; a type declared anywhere else is a local type (JLS 14.3). */
const MEMBER_CONTAINERS: ReadonlySet<string> = new Set(["program", "class_body", "interface_body", "enum_body_declarations", "enum_body", "annotation_type_body"]);

/** Enters a type declaration: declares its symbol, its supertypes and opens its scope. */
export function enterType(state: JavaState, cursor: TreeCursorLike, depth: number): void {
  const node = cursor.currentNode;
  const name = textOf(node.childForFieldName("name"));
  const kind = TYPE_KINDS[cursor.nodeType];
  if (name === undefined || kind === undefined) return;
  const parent = state.currentType;
  // A type declared in a block, or in the body of an anonymous class, is visible there only (JLS 6.3): its name comes from the
  // body that declares it (a method, or the initializers of the type, which are not in a method) and from its place in the
  // source, so no lookup by name reaches it from outside its block and two local types never share a name.
  const local = parent !== undefined && (!MEMBER_CONTAINERS.has(state.kinds[depth - 1] ?? "") || state.anonymousDepth > 0);
  const qualifiedName =
    local
      ? localTypeName(state.localCounts, `${state.currentBody?.caller ?? `${parent.qualifiedName}.$init`}(${state.path})`, name)
      : parent !== undefined
        ? `${parent.qualifiedName}.${name}`
        : state.namespace === ""
          ? name
          : `${state.namespace}.${name}`;
  const chain: TypeScope[] = [];
  const scope: TypeScope = { qualifiedName, name, isInterface: kind === "Interface", annotations: annotationsOf(cursor), chain, fields: new Map(), typeVariables: typeVariablesOf(node.childForFieldName("type_parameters"), new Map(parent?.typeVariables)) };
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
    ...(local ? { visible: [node.startIndex, state.ends[depth - 1] ?? node.endIndex] as const } : {}),
    // The access of a member type decides whether a subclass inherits it (JLS 8.5): private, package access, protected, or public.
    ...(parent === undefined || local ? {} : memberTypeAccess(cursor, parent.isInterface)),
    // A type declared in an anonymous class body is reached from there past the anonymous object and its supertypes.
    ...(state.anonymousDepth > 0 ? { outerScope: "anonymous" as const } : {}),
  };
  state.symbols.push({ symbol, bodyKey: undefined });
  state.heritage.push(...readHeritage(cursor, qualifiedName));
  state.typeStack.push(scope);
  state.bodyStack.push(undefined);
  const savedAnonymous = state.anonymousDepth;
  state.anonymousDepth = 0;
  state.onLeave(depth, () => {
    state.typeStack.pop();
    state.bodyStack.pop();
    state.anonymousDepth = savedAnonymous;
  });
}

/**
 * The erasure that a bound written as `written` stands for: a `java.lang` type is written in full (JLS 4.6). Any other name stays as
 * written for the caller, which replaces a type variable of the list by its own erasure and reads anything else as `?`.
 */
function erasureOfBound(written: string): string {
  return isPlatformType("java", written) ? `java.lang.${written}` : written;
}

/**
 * The type variables a `type_parameters` node declares, each with its erasure: the erasure of the leftmost bound, `Object` when it has none
 * (JLS 4.6). A bound that is a type variable of the same list has its erasure.
 */
function typeVariablesOf(node: TreeNodeLike | null, outer: ReadonlyMap<string, string>): Map<string, string> {
  const found = new Map<string, string>();
  if (node === null) return found;
  const bounds = new Map<string, string>();
  const limit = Math.min(node.childCount, 64);
  for (let index = 0; index < limit; index += 1) {
    const parameter = node.child(index);
    if (parameter?.type !== "type_parameter") continue;
    const name = textOf(parameter.child(0));
    if (name === undefined) continue;
    // The erasure is a type, written in full so that no scope can bind the name again (JLS 4.6): `java.lang.Object` when there is no bound.
    let bound = "java.lang.Object";
    for (let at = 1; at < Math.min(parameter.childCount, 4); at += 1) {
      const part = parameter.child(at);
      if (part?.type !== "type_bound") continue;
      const first = Array.from({ length: Math.min(part.childCount, 4) }, (_unused, k) => part.child(k)).find((child) => child !== null && child.isNamed);
      const text = first === undefined || first === null ? undefined : compactText(first);
      if (text !== undefined) bound = erasureOfBound(stripTypeArguments(text));
    }
    bounds.set(name, bound);
  }
  // What is left that is not a type of `java.lang` is a name that the scope of a member would bind again (the header of a class is
  // outside its body, JLS 6.3), so it is not read: `?` equals nothing, and the member is a rival.
  for (const [name, bound] of bounds) {
    const erasure = bounds.get(bound) ?? outer.get(bound) ?? bound;
    found.set(name, erasure.startsWith("java.lang.") || erasure === UNREADABLE_PARAMETER ? erasure : UNREADABLE_PARAMETER);
  }
  return found;
}

/**
 * The type of a parameter as written, without type arguments and spaces (`List<String>` is `List`), `?` when it cannot be read.
 * A type variable is written as its erasure. The dims written after the parameter name (`String s[]`) belong to its type
 * (JLS 8.4.1), as does the `...` of a variable arity parameter.
 */
function erasedType(node: TreeNodeLike | null, spread: boolean, declarator: TreeNodeLike | null, variables: ReadonlyMap<string, string>): string {
  const text = node === null ? undefined : compactText(node);
  const dims = declarator === null ? undefined : kidOfDimensions(declarator);
  const written = dims === undefined ? "" : "[]".repeat((dims.text.match(/\[/gu) ?? []).length);
  if (text === undefined) return "?";
  const stripped = stripTypeArguments(text);
  const base = stripped.replace(/(\[\])+$/u, "");
  const erased = variables.get(base);
  return `${erased === undefined ? stripped : `${erased}${stripped.slice(base.length)}`}${written}${spread ? "[]" : ""}`;
}

/** The `dimensions` node a parameter or declarator has after its name. */
function kidOfDimensions(node: TreeNodeLike): TreeNodeLike | undefined {
  const limit = Math.min(node.childCount, 8);
  for (let index = 0; index < limit; index += 1) {
    const child = node.child(index);
    if (child?.type === "dimensions") return child;
  }
  return undefined;
}

/** Parameter count, parameter types and varargs of the member under `cursor`. */
function parametersOf(cursor: TreeCursorLike, owner: TypeScope): { readonly arity?: number; readonly variadic: boolean; readonly types: readonly string[] } {
  let result: { arity?: number; variadic: boolean; types: string[] } = { variadic: false, types: [] };
  const inherited = new Map<string, string>();
  for (const scope of [...owner.chain].reverse()) for (const [name, bound] of scope.typeVariables) inherited.set(name, bound);
  const variables = new Map([...inherited, ...typeVariablesOf(cursor.currentNode.childForFieldName("type_parameters"), inherited)]);
  eachChild(cursor, (header) => {
    if (header.currentFieldName !== "parameters") return true;
    let count = 0;
    let variadic = false;
    const types: string[] = [];
    eachChild(header, (parameter) => {
      if (parameter.nodeType === "formal_parameter") {
        count += 1;
        types.push(erasedType(parameter.currentNode.childForFieldName("type"), false, parameter.currentNode, variables));
      } else if (parameter.nodeType === "spread_parameter") {
        count += 1;
        variadic = true;
        const type = kidTypeOf(parameter.currentNode);
        types.push(erasedType(type, true, kidDeclaratorOf(parameter.currentNode), variables));
      }
    });
    result = { arity: count, variadic, types };
    return false;
  });
  return result;
}

/** The `variable_declarator` of a `spread_parameter` (`int... n[]`), which holds the dims written after the name. */
function kidDeclaratorOf(node: TreeNodeLike): TreeNodeLike | null {
  const limit = Math.min(node.childCount, 8);
  for (let index = 0; index < limit; index += 1) {
    const child = node.child(index);
    if (child?.type === "variable_declarator") return child;
  }
  return null;
}

/** The type child of a `spread_parameter` (`String... names`), which the grammar does not give a field name. */
function kidTypeOf(node: TreeNodeLike): TreeNodeLike | null {
  const limit = Math.min(node.childCount, 8);
  for (let index = 0; index < limit; index += 1) {
    const child = node.child(index);
    if (child !== null && child.isNamed && child.type !== "modifiers" && child.type !== "variable_declarator") return child;
  }
  return null;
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

/** The `access` field of the symbol of a member type: absent for a public one, and for any member of an interface (JLS 9.5). */
function memberTypeAccess(cursor: TreeCursorLike, inInterface: boolean): { readonly access?: AccessLevel } {
  const { access } = modifiersOf(cursor, inInterface);
  return access === undefined ? {} : { access };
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
  const { arity, variadic, types } = parametersOf(cursor, owner);
  const hasBody = node.childForFieldName("body") !== null;
  const bodyKey = hasBody ? state.nextBodyKey() : undefined;
  const { access, isStatic } = modifiersOf(cursor, owner.isInterface);
  const symbol: SymbolDecl = {
    kind: "Method",
    qualifiedName,
    name,
    parent: owner.qualifiedName,
    span: spanOf(node),
    ...(arity === undefined ? {} : { arity, parameters: types }),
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
