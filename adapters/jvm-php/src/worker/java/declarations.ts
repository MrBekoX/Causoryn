/**
 * Declarations: types (class, record, enum, interface, annotation type), methods and constructors,
 * and the variables whose declared type a call receiver may use (fields, parameters, locals).
 *
 * Members of anonymous classes, initializer blocks and enum constant bodies are not declarations: they
 * produce no node, and their calls belong to the enclosing method (or to nothing, outside a method).
 */
import type { AccessLevel, ImplicitMember, SymbolDecl, TreeCursorLike, TreeNodeLike, TypeVariableDecl } from "../types.js";
import { codeKids, scanKids, scanLedger } from "../extras.js";
import { unnamedDamage } from "../common/damaged-headers.js";
import { localTypeName } from "../common/local-names.js";
import { annotationsOf, itemsOf } from "./annotations.js";
import { UNREAD_ANNOTATION, aliasOf } from "../common/annotation-evidence.js";
import { UNREADABLE_PARAMETER } from "../common/type-identity.js";
import { readHeritage } from "./heritage.js";
import { anonymousSupersOf, declareVariable, type JavaState, type TypeScope } from "./state.js";
import { compactText, eachChild, spanOf, stripTypeArguments, typeNameOf } from "./syntax.js";

/** Most children of a `type_parameters` node that are read. */
const MAX_TYPE_VARIABLE_CHILDREN = 64;
/** Most children of one `type_parameter` that are read: its annotations, its name and its bound. */
const MAX_TYPE_PARAMETER_PARTS = 128;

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
function declareRecordComponents(state: JavaState, cursor: TreeCursorLike, scope: TypeScope): ImplicitMember[] {
  const names: ImplicitMember[] = [];
  eachChild(cursor, (header) => {
    if (header.currentFieldName !== "parameters") return true;
    eachChild(header, (component) => {
      const node = component.currentNode;
      // A variable arity component (`int... xs`) is a component like the others: a field of the array type and an accessor (JLS 8.10.3).
      const spread = component.nodeType === "spread_parameter";
      if (component.nodeType !== "formal_parameter" && !spread) return true;
      const declarator = spread ? kidDeclaratorOf(node) : null;
      const name = textOf(spread ? (declarator?.childForFieldName("name") ?? null) : node.childForFieldName("name"));
      if (name === undefined) {
        dropMember(state, scope.qualifiedName);
        return;
      }
      names.push({ name, arity: 0, replaceable: true });
      declareVariable(scope.fields, name, spread ? undefined : typeNameOf(node.childForFieldName("type")));
    });
    return false;
  });
  return names;
}

/** A member of the type `owner` that the reader could not read: the type has members the worker does not know (`membersCut`), and the file is not fully analyzed. */
function dropMember(state: JavaState, owner: string): void {
  state.cappedOwners.add(owner);
  state.cut = true;
}

/**
 * Records that the declaration under the walk (a type or a member, just entered) has a header the parser could not read: its name is a damaged name, and the type that holds it
 * (the type itself, for a type) is open (see `common/damaged-headers.ts`).
 */
export function noteDamagedHeader(state: JavaState, node: TreeNodeLike): void {
  const name = textOf(node.childForFieldName("name"));
  if (name === undefined) unnamedDamage();
  else state.damagedNames.add(name);
  const owner = state.currentType;
  if (owner !== undefined) state.cappedOwners.add(owner.qualifiedName);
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
  // A member type of an anonymous class body or of an enum constant body is a member of that class: its scope is the entire body, the code before the declaration included (JLS 6.3).
  const memberOfAnonymousBody = local && state.anonymousDepth > 0 && MEMBER_CONTAINERS.has(state.kinds[depth - 1] ?? "");
  const enclosing = local ? state.currentBody?.typeVariables : undefined;
  const chain: TypeScope[] = [];
  // A local type reads the variables of the body, or of the initializer code, that declares it; a member type of a local type reads the same.
  const captured = local ? [state.currentBody?.variables ?? parent.initializerVariables, ...(state.currentBody?.captured ?? parent.captured)] : (parent?.captured ?? []);
  const ownVariables = typeVariablesOf(node.childForFieldName("type_parameters"));
  const scope: TypeScope = { qualifiedName, name, isInterface: kind === "Interface", annotations: annotationsOf(cursor), chain, fields: new Map(), typeVariables: ownVariables.list, initializerVariables: new Map(), captured };
  if (ownVariables.cut) dropMember(state, qualifiedName);
  chain.push(scope, ...(parent?.chain ?? []));
  const components = cursor.nodeType === "record_declaration" ? declareRecordComponents(state, cursor, scope) : undefined;
  const implicitMembers = cursor.nodeType === "enum_declaration" ? ENUM_IMPLICIT_MEMBERS : components;
  const typeMods = modifiersOf(cursor, false);
  const symbol: SymbolDecl = {
    kind,
    qualifiedName,
    name,
    ...(parent === undefined ? {} : { parent: parent.qualifiedName }),
    span: spanOf(node),
    ...(implicitMembers === undefined || implicitMembers.length === 0 ? {} : { implicitMembers }),
    ...(scope.typeVariables.length === 0 ? {} : { typeVariables: scope.typeVariables }),
    ...(local ? { visible: [memberOfAnonymousBody ? (state.starts[depth - 1] ?? node.startIndex) : node.startIndex, state.ends[depth - 1] ?? node.endIndex] as const } : {}),
    ...(enclosing === undefined || enclosing.length === 0 ? {} : { enclosingVariables: enclosing }),
    ...((parent !== undefined && !local && (parent.isInterface || kind === "Interface" || cursor.nodeType === "enum_declaration" || cursor.nodeType === "record_declaration" || typeMods.isStatic)) || (local && state.currentBody?.isStatic === true) ? { staticMember: true as const } : {}),
    ...(cursor.nodeType === "enum_declaration" ? { isEnum: true as const } : {}),
    ...(cursor.nodeType === "record_declaration" || (cursor.nodeType === "class_declaration" && typeMods.isFinal) ? { isFinal: true as const } : {}),
    ...(cursor.nodeType === "record_declaration" ? canonicalOf(cursor) : {}),
    ...(scope.annotations.length === 0 ? {} : { annotations: scope.annotations }),
    ...(cursor.nodeType === "class_declaration" && typeMods.isAbstract ? { abstractType: true as const } : {}),
    ...(cursor.nodeType === "annotation_type_declaration" ? { annotationType: true as const } : {}),
    ...(cursor.nodeType === "class_declaration" && parent !== undefined && !local && !parent.isInterface && !typeMods.isStatic ? { instanceMember: true as const } : {}),
    // The access of a member type decides whether a subclass inherits it (JLS 8.5): private, package access, protected, or public.
    // A top-level type is public or has package access: an import on demand brings in only the public ones from another package (JLS 7.5.2, 6.6.1).
    ...(local ? {} : memberTypeAccess(cursor, parent?.isInterface ?? false)),
    // A type declared in an anonymous class body is reached from there past the anonymous object and its supertypes.
    ...(state.anonymousDepth > 0 ? { outerScope: "anonymous" as const, anonymousSupers: anonymousSupersOf(state.anonymousSupers) } : {}),
  };
  state.symbols.push({ symbol, bodyKey: undefined });
  scope.symbol = symbol;
  state.heritage.push(...readHeritage(cursor, qualifiedName));
  state.typeStack.push(scope);
  state.bodyStack.push(undefined);
  const savedAnonymous = state.anonymousDepth;
  const savedSupers = state.anonymousSupers.splice(0);
  state.anonymousDepth = 0;
  state.onLeave(depth, () => {
    state.typeStack.pop();
    state.bodyStack.pop();
    state.anonymousDepth = savedAnonymous;
    state.anonymousSupers.push(...savedSupers);
  });
}

/** The canonical constructor an implicit declaration stands for: the record header as a parameter list (JLS 8.10.4). */
function canonicalOf(cursor: TreeCursorLike): { readonly canonicalConstructor: { readonly arity: number; readonly parameters: readonly string[]; readonly variadic?: true } } {
  const header = parametersOf(cursor);
  return { canonicalConstructor: { arity: header.arity ?? 0, parameters: header.types, ...(header.variadic ? { variadic: true as const } : {}) } };
}

/**
 * The type variables a `type_parameters` node declares, each with its leftmost bound as written, without type arguments (JLS 4.4); `""` when
 * it has none. Nothing is rewritten here: what a name stands for (a type variable, a member type, a local class, a package type) is decided
 * where the name is read, by the scope that declares it (JLS 6.4.1, `common/type-identity.ts`), never by its spelling.
 */
function typeVariablesOf(node: TreeNodeLike | null): { readonly list: TypeVariableDecl[]; readonly cut: boolean } {
  const found: TypeVariableDecl[] = [];
  let cut = false;
  if (node === null) return { list: found, cut };
  // More children than are read: a name past the cap may be a type variable, so the list is marked cut.
  const scan = scanKids(node, MAX_TYPE_VARIABLE_CHILDREN + 1);
  if (scan.kids.length > MAX_TYPE_VARIABLE_CHILDREN || !scan.complete) cut = true;
  for (const parameter of scan.kids.slice(0, MAX_TYPE_VARIABLE_CHILDREN)) {
    if (parameter.type !== "type_parameter") continue;
    // A type parameter is `repeat(annotation) type_identifier type_bound?` (tree-sitter-java): the name and the bound are read by their type among all the children, whatever stands
    // before them, never by position (`<@Ann T>` has the annotation first). A name or a bound past the children that are read may exist: the list is cut.
    const parts = scanKids(parameter, MAX_TYPE_PARAMETER_PARTS);
    const name = parts.kids.find((part) => part.type === "type_identifier");
    const written = name === undefined ? undefined : compactText(name);
    if (written === undefined || !parts.complete) cut = true;
    if (written === undefined) continue;
    let bound = "";
    for (const part of parts.kids) {
      if (part.type !== "type_bound") continue;
      const first = codeKids(part, 4).find((child) => child.isNamed);
      const text = first === undefined ? undefined : compactText(first);
      // A bound that cannot be read is not "no bound": the erasure of the variable is unknown.
      bound = text === undefined ? UNREADABLE_PARAMETER : stripTypeArguments(text);
    }
    found.push({ name: written, bound });
  }
  // A type variable that was not read shadows a type of its name in the whole declaration: what the names of the declaration stand for is unknown (the file is unreadable).
  if (cut) scanLedger.unreadScans += 1;
  return { list: found, cut };
}

/**
 * The type of a parameter as written, without type arguments and spaces (`List<String>` is `List`), `?` when it cannot be read. A name is not
 * replaced by what it may stand for: a type variable is read where the parameter is compared (`SymbolDecl.typeVariables`). The dims written
 * after the parameter name (`String s[]`) belong to its type (JLS 8.4.1), as does the `...` of a variable arity parameter.
 */
function erasedType(node: TreeNodeLike | null, spread: boolean, declarator: TreeNodeLike | null): string {
  const text = node === null ? undefined : compactText(node);
  const dims = declarator === null ? undefined : kidOfDimensions(declarator);
  const written = dims === undefined ? "" : "[]".repeat(openBrackets(dims));
  if (text === undefined) return "?";
  return `${stripTypeArguments(text)}${written}${spread ? "[]" : ""}`;
}

/** The number of dims of a `dimensions` node: its `[` tokens. An annotation between them may hold a string that has a bracket, and a comment may hold one, so the text is not searched. */
function openBrackets(dims: TreeNodeLike): number {
  let count = 0;
  for (let index = 0; index < dims.childCount; index += 1) if (dims.child(index)?.type === "[") count += 1;
  return count;
}

/** The `dimensions` node a parameter or declarator has after its name. */
function kidOfDimensions(node: TreeNodeLike): TreeNodeLike | undefined {
  return codeKids(node, 8).find((child) => child.type === "dimensions");
}

/** Most parameter annotations kept from one method; a method with more has an unread part. */
const MAX_PARAMETER_ANNOTATIONS = 32;

/** The names of the annotations on the parameter under `cursor`, added to `into` (the marker of an unread part past the cap or for an annotation that could not be read). */
function noteParameterAnnotations(cursor: TreeCursorLike, into: string[]): void {
  for (const annotation of annotationsOf(cursor)) {
    if (into.length >= MAX_PARAMETER_ANNOTATIONS) {
      if (!into.includes(UNREAD_ANNOTATION)) into.push(UNREAD_ANNOTATION);
      return;
    }
    if (!into.includes(annotation.name)) into.push(annotation.name);
  }
}

/** Parameter count, parameter types, varargs, parameter annotations and own type variables of the member under `cursor`. */
function parametersOf(cursor: TreeCursorLike): {
  readonly arity?: number;
  readonly variadic: boolean;
  readonly types: readonly string[];
  readonly annotations: readonly string[];
  readonly typeVariables: readonly TypeVariableDecl[];
  readonly variablesCut?: true;
} {
  let result: { arity?: number; variadic: boolean; types: string[] } = { variadic: false, types: [] };
  const annotations: string[] = [];
  const { list: typeVariables, cut: variablesCut } = typeVariablesOf(cursor.currentNode.childForFieldName("type_parameters"));
  eachChild(cursor, (header) => {
    if (header.currentFieldName !== "parameters") return true;
    let count = 0;
    let variadic = false;
    const types: string[] = [];
    eachChild(header, (parameter) => {
      if (parameter.nodeType === "formal_parameter") {
        count += 1;
        noteParameterAnnotations(parameter, annotations);
        types.push(erasedType(parameter.currentNode.childForFieldName("type"), false, parameter.currentNode));
      } else if (parameter.nodeType === "spread_parameter") {
        count += 1;
        variadic = true;
        noteParameterAnnotations(parameter, annotations);
        const type = kidTypeOf(parameter.currentNode);
        types.push(erasedType(type, true, kidDeclaratorOf(parameter.currentNode)));
      }
    });
    result = { arity: count, variadic, types };
    return false;
  });
  // A type variable that was not read may be the name a parameter is written with: no parameter type is told.
  return { ...result, types: variablesCut ? result.types.map(() => UNREADABLE_PARAMETER) : result.types, annotations, typeVariables, ...(variablesCut ? { variablesCut: true as const } : {}) };
}

/** The `variable_declarator` of a `spread_parameter` (`int... n[]`), which holds the dims written after the name. */
function kidDeclaratorOf(node: TreeNodeLike): TreeNodeLike | null {
  return codeKids(node, 8).find((child) => child.type === "variable_declarator") ?? null;
}

/** The type child of a `spread_parameter` (`String... names`), which the grammar does not give a field name. */
function kidTypeOf(node: TreeNodeLike): TreeNodeLike | null {
  return codeKids(node, 8).find((child) => child.isNamed && child.type !== "modifiers" && child.type !== "variable_declarator") ?? null;
}

/**
 * The access and `static` of a member, read from its modifiers (JLS 6.6.1, 8.4.3): no modifier is
 * package access in a class and public in an interface (JLS 9.4), `private` and `protected` are
 * kept, `public` is the absent access.
 */
function modifiersOf(cursor: TreeCursorLike, inInterface: boolean): { readonly access: AccessLevel | undefined; readonly isStatic: boolean; readonly isAbstract: boolean; readonly isFinal: boolean } {
  let access: AccessLevel | undefined = inInterface ? undefined : "package";
  let isStatic = false;
  let isAbstract = false;
  let isFinal = false;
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
        case "abstract":
          isAbstract = true;
          break;
        case "final":
          isFinal = true;
          break;
        default:
      }
    });
    return false;
  });
  return { access, isStatic, isAbstract, isFinal };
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
  if (name === undefined) {
    dropMember(state, owner.qualifiedName);
    return;
  }
  const qualifiedName = `${owner.qualifiedName}.${name}`;
  const seen = (state.overloads.get(qualifiedName) ?? 0) + 1;
  state.overloads.set(qualifiedName, seen);
  if (seen > MAX_OVERLOADS) {
    // Every call of the name is matched against every overload, so a hostile file with thousands of
    // overloads would make the resolution quadratic; the rest are not analyzed.
    if (seen === MAX_OVERLOADS + 1) {
      state.cappedOverloads.push(qualifiedName);
      state.cappedOwners.add(owner.qualifiedName);
    }
    return;
  }
  const { arity, variadic, types, annotations: parameterAnnotations, typeVariables, variablesCut } = parametersOf(cursor);
  if (variablesCut === true) state.cut = true;
  const hasBody = node.childForFieldName("body") !== null;
  const bodyKey = hasBody ? state.nextBodyKey() : undefined;
  const { access, isStatic, isFinal } = modifiersOf(cursor, owner.isInterface);
  const annotations = isMethod ? annotationsOf(cursor) : [];
  const symbol: SymbolDecl = {
    kind: "Method",
    qualifiedName,
    name,
    parent: owner.qualifiedName,
    span: spanOf(node),
    ...(annotations.length === 0 ? {} : { annotations }),
    ...(isMethod && parameterAnnotations.length > 0 ? { parameterAnnotations } : {}),
    ...(isMethod && !hasBody ? { bodiless: true as const } : {}),
    ...(isMethod && node.childForFieldName("type")?.type === "void_type" ? { voidReturn: true as const } : {}),
    ...(arity === undefined ? {} : { arity, parameters: types }),
    ...(variadic ? { variadic: true } : {}),
    ...(typeVariables.length === 0 ? {} : { typeVariables }),
    ...(isMethod ? {} : { isConstructor: true }),
    ...(access === undefined ? {} : { access }),
    ...(isStatic ? { isStatic: true as const } : {}),
    ...(isFinal ? { isFinal: true as const } : {}),
  };
  state.symbols.push({ symbol, bodyKey });
  state.members.push({ symbol, bodyKey, owner, isMethod, annotations });
  if (bodyKey === undefined) return;
  state.bodyStack.push({ caller: qualifiedName, chain: owner.chain, variables: new Map(), typeVariables, captured: owner.captured, ...(isStatic ? { isStatic: true } : {}) });
  state.counter.enter(bodyKey);
  state.onLeave(depth, () => {
    state.counter.exit();
    state.bodyStack.pop();
  });
}

/** Most elements of one annotation type that are kept; a type with more cannot be read as a composed annotation. */
const MAX_ANNOTATION_ELEMENTS = 128;

/** Records an element of an annotation type: its default value and its `@AliasFor` (`@AliasFor(annotation = X.class, attribute = "path")`). */
export function enterAnnotationElement(state: JavaState, cursor: TreeCursorLike): void {
  const owner = state.currentType;
  if (owner === undefined || state.anonymousDepth > 0) return;
  const node = cursor.currentNode;
  const element = textOf(node.childForFieldName("name"));
  const list = state.elements.get(owner.qualifiedName) ?? [];
  state.elements.set(owner.qualifiedName, list);
  if (element === undefined || list.length >= MAX_ANNOTATION_ELEMENTS) {
    state.cutElements.add(owner.qualifiedName);
    return;
  }
  const alias = annotationsOf(cursor).find((annotation) => annotation.name.slice(annotation.name.lastIndexOf(".") + 1) === "AliasFor");
  const value = node.childForFieldName("value");
  list.push({
    name: element,
    ...(value === null ? {} : { default: itemsOf(value, false) }),
    ...(alias === undefined ? {} : { alias: aliasOf(alias.arguments) }),
  });
}

/** Opens the scope of an anonymous class body (`new T() { ... }`, an enum constant body). */
export function enterAnonymousBody(state: JavaState, depth: number, supertype: string | undefined): void {
  state.anonymousDepth += 1;
  state.anonymousSupers.push(supertype ?? null);
  state.onLeave(depth, () => {
    state.anonymousDepth -= 1;
    state.anonymousSupers.pop();
  });
}

function variableMap(state: JavaState, field: boolean): Map<string, string | undefined> | undefined {
  if (field && state.anonymousDepth === 0 && state.currentType !== undefined) return state.currentType.fields;
  return state.currentBody?.variables ?? state.currentType?.initializerVariables;
}

/** Records the declarators of a field, constant or local variable declaration. */
export function enterVariables(state: JavaState, cursor: TreeCursorLike): void {
  const field = cursor.nodeType !== "local_variable_declaration";
  const map = variableMap(state, field);
  if (map === undefined) return;
  const typeName = typeNameOf(cursor.currentNode.childForFieldName("type"));
  // A field of a named type is a member of it: a subclass, an implementing class and a static import may see it (JLS 8.3, 9.3, 7.5.3).
  const owner = field && state.anonymousDepth === 0 ? state.currentType : undefined;
  const { access, isStatic } = owner === undefined ? { access: undefined, isStatic: false } : modifiersOf(cursor, owner.isInterface);
  eachChild(cursor, (child) => {
    if (child.currentFieldName !== "declarator") return true;
    const name = textOf(child.currentNode.childForFieldName("name"));
    if (name === undefined) {
      if (owner !== undefined) dropMember(state, owner.qualifiedName);
      return;
    }
    declareVariable(map, name, typeName);
    if (owner !== undefined) state.fields.push({ owner: owner.qualifiedName, name, ...(access === undefined ? {} : { access }), ...(isStatic || owner.isInterface ? { isStatic: true as const } : {}) });
  });
}

/** Records an enum constant: a public static field of the enum (JLS 8.9.1) that obscures a type of its name in the enum body. */
export function enterEnumConstant(state: JavaState, cursor: TreeCursorLike): void {
  const name = textOf(cursor.currentNode.childForFieldName("name"));
  const owner = state.anonymousDepth === 0 ? state.currentType : undefined;
  if (owner === undefined) return;
  if (name === undefined) dropMember(state, owner.qualifiedName);
  else state.fields.push({ owner: owner.qualifiedName, name, isStatic: true });
}

/**
 * Records a parameter, a loop variable, a resource, a catch parameter or a pattern variable of the
 * body being walked. `kinds` is the node type of each depth, so a record header is told apart.
 */
export function enterBinding(state: JavaState, cursor: TreeCursorLike, depth: number): void {
  const map = state.currentBody?.variables ?? state.currentType?.initializerVariables;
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
    case "lambda_expression": {
      // The parameters whose types are inferred: `K -> ...` and `(a, K) -> ...`. Typed ones are `formal_parameter` nodes and are read as such (JLS 15.27.1).
      eachChild(cursor, (child) => {
        if (child.nodeType === "identifier") {
          const name = textOf(child.currentNode);
          if (name !== undefined) declareVariable(map, name, undefined);
          return false;
        }
        if (child.nodeType !== "inferred_parameters") return child.nodeType !== "->";
        eachChild(child, (parameter) => {
          const name = parameter.nodeType === "identifier" ? textOf(parameter.currentNode) : undefined;
          if (name !== undefined) declareVariable(map, name, undefined);
        });
        return false;
      });
      return;
    }
    case "type_pattern":
    case "record_pattern_component": {
      // A variable of a pattern: a type and a name (`case Helper K`, `Box(Helper K)`); a component that is itself a record pattern declares no name of its own.
      let name: string | undefined;
      let type: TreeNodeLike | null = null;
      eachChild(cursor, (child) => {
        if (child.nodeType === "identifier") name = textOf(child.currentNode);
        else if (child.nodeIsNamed && type === null && child.nodeType !== "modifiers") type = child.currentNode;
      });
      if (name !== undefined) declareVariable(map, name, type === null ? undefined : typeNameOf(type));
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
