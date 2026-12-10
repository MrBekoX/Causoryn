/**
 * Declarations: classes, interfaces, objects and companions, functions and constructors, and the
 * variables whose declared type a call receiver may use (properties, parameters, locals).
 *
 * Type aliases, properties, enum entries and anonymous objects are not nodes (a property of a type is
 * kept in `properties`, because a call may reach it through `invoke`). A local function and a
 * lambda are scopes of the enclosing function: their calls belong to it, and the name of a local
 * function is remembered in the scope that declares it (it binds a later call of that name first). A class gets one constructor
 * symbol (`Type.Type`) when it has a primary constructor or property initializers; secondary
 * constructors merge into the same symbol, as overloads do.
 */
import type { AccessLevel, ImplicitMember, SymbolDecl, SourceSpan, TreeNodeLike, TypeVariableDecl } from "../types.js";
import { nthChild, scanLedger } from "../extras.js";
import { unnamedDamage } from "../common/damaged-headers.js";
import { localTypeName } from "../common/local-names.js";
import { annotationElementsOf } from "./annotation-elements.js";
import { annotationsOf, noteParameterAnnotations, routeAnnotations } from "./annotations.js";
import { constructorShape, jvmMethodOf, modifiersOf, returnShape } from "./modifiers.js";
import { outerScopeOf } from "./calls.js";
import { readHeritage } from "./heritage.js";
import { receiverRouteScope } from "./routes.js";
import { extensionSegment } from "../common/entries.js";
import { declareVar, type KotlinState, type SymbolDraft, type TypeScope, type Vars } from "./state.js";
import { annotationTest, junitShape, maySpec, otherEngines } from "./tests.js";
import { MAX_CHILDREN, UNREADABLE_RECEIVER, hasToken, kidOfType, kids, kidsScan, looksLikeType, nameOf, receiverNameOf, spanOf, typeKid, typeNameOf, typeTextOf } from "./shapes.js";

/** Longest qualified name of an enclosing type that still gets nested declarations. */
const MAX_NESTED_NAME_CHARS = 1_024;
/** Most parameters read from one list. */
const MAX_PARAMETERS = 512;

/** Children of a parameter list that are inspected: the parentheses, the commas and the defaults of that many parameters. */
const PARAMETER_CHILDREN = MAX_PARAMETERS * 2 + 4;

/** One parameter of a function or constructor. */
interface ParameterInfo {
  readonly name: string;
  readonly type: string | undefined;
  /** The type as compared in an overload, with its nullability and type arguments (`typeTextOf`); `undefined` for a `vararg` or a type that is not read. */
  readonly text: string | undefined;
  readonly hasDefault: boolean;
  readonly vararg: boolean;
  /** A constructor parameter declared with `val` or `var`. */
  readonly property: boolean;
}

/** The parameters of a function or a primary constructor. */
export interface ParameterList {
  readonly entries: readonly ParameterInfo[];
  readonly arity: number;
  readonly minArity: number;
  readonly variadic: boolean;
  /** True when parameters past `MAX_PARAMETERS` were not read, so the arity is not the one of the declaration. */
  readonly cut?: true;
  /** True when the modifiers of a parameter were not read completely (more children than the reader keeps): `vararg` may stand past them, so the arity and the types are unknown. */
  readonly unread?: true;
  /** The names of the annotations on the parameters, as written (see `SymbolDecl.parameterAnnotations`). */
  readonly annotations: readonly string[];
}

/**
 * Whether a modifier list holds the `vararg` modifier: a `parameter_modifier` child whose token is `vararg`. An annotation argument that spells the word is a string, and a comment
 * is no child. `undefined` when the list has more children than are read and none of the ones read is `vararg`: the modifier may stand past them (unknown, never `false` and never `true`).
 */
function hasVarargModifier(modifiers: TreeNodeLike): boolean | undefined {
  const scan = kidsScan(modifiers, MAX_CHILDREN);
  if (scan.kids.some((child) => child.type === "parameter_modifier" && hasToken(child, "vararg", 2))) return true;
  return scan.complete ? false : undefined;
}

/** Reads the flat parameter list of `function_value_parameters` or `class_parameters`. */
export function readParameters(list: TreeNodeLike | undefined): ParameterList {
  const entries: ParameterInfo[] = [];
  let cut = list !== undefined && kids(list, PARAMETER_CHILDREN + 1).length > PARAMETER_CHILDREN;
  let unread = false;
  const annotationNames: string[] = [];
  if (list !== undefined) {
    let pendingVararg: boolean | undefined = false;
    for (const part of kids(list, PARAMETER_CHILDREN)) {
      if (part.type === "parameter" || part.type === "class_parameter") {
        const name = nameOf(kidOfType(part, ["identifier"], 8));
        const modifiers = kidOfType(part, ["parameter_modifiers", "modifiers"], 8);
        const own = modifiers === undefined ? false : hasVarargModifier(modifiers);
        if (modifiers !== undefined) noteParameterAnnotations(modifiers, annotationNames);
        const unknown = pendingVararg === undefined || own === undefined;
        const vararg = pendingVararg === true || own === true;
        if (unknown && !vararg) unread = true;
        pendingVararg = false;
        if (name !== undefined && entries.length >= MAX_PARAMETERS) cut = true;
        if (name !== undefined && entries.length < MAX_PARAMETERS) {
          entries.push({
            name,
            type: vararg || unknown ? undefined : typeNameOf(typeKid(part)),
            text: vararg || unknown ? undefined : typeTextOf(typeKid(part)),
            // A `class_parameter` holds its default inside the node; a function `parameter` is followed by it.
            hasDefault: part.type === "class_parameter" && hasToken(part, "=", 24),
            vararg,
            property: hasToken(part, "val") || hasToken(part, "var"),
          });
        }
      } else if (part.type === "parameter_modifiers") {
        pendingVararg = hasVarargModifier(part);
        noteParameterAnnotations(part, annotationNames);
      } else if (part.isNamed && entries.length > 0) {
        // An expression after a parameter is its default value.
        const last = entries[entries.length - 1];
        if (last !== undefined) entries[entries.length - 1] = { ...last, hasDefault: true };
      }
    }
  }
  // Parameters past the cap were not read: the arity, the types and the names in scope of the declaration are unknown (never a value). The file is unreadable (see `markUnreadable`): no
  // call of it is proven, and no call written in the body or around it rests on the names that the list declares. `variadic` and `minArity` below only keep the symbol applicable.
  if (cut) scanLedger.unreadScans += 1;
  const variadic = cut || unread || entries.some((entry) => entry.vararg);
  return {
    entries,
    arity: entries.length,
    minArity: cut || unread ? 0 : entries.filter((entry) => !entry.hasDefault && !entry.vararg).length,
    variadic,
    annotations: annotationNames,
    ...(cut ? { cut: true as const } : {}),
    ...(unread ? { unread: true as const } : {}),
  };
}

function parametersAsVars(parameters: ParameterList): Vars {
  const vars: Vars = new Map();
  for (const entry of parameters.entries) declareVar(vars, entry.name, entry.type);
  return vars;
}

/**
 * Records that the declaration `name` was not read completely (the modifiers or the parameters have more children than the reader keeps): a call of that name is not proven
 * where it is written (`OutlineFile.unreadNames`), and the request is incomplete. A type that was not read completely is open (`OutlineFile.symbols[].membersCut`).
 */
function noteUnread(state: KotlinState, name: string | undefined, openType?: string): void {
  state.cut = true;
  if (name !== undefined) state.unreadNames.add(name);
  if (openType !== undefined) state.openTypes.add(openType);
}

/**
 * Records that the declaration `node`, just entered, has a header the parser could not read: its name (the class, for a secondary constructor) is a damaged name and the type that
 * holds it (the type itself, for a type) is open (see `common/damaged-headers.ts`). `owner` is the type that holds a member, read before the declaration was entered.
 */
export function noteDamagedHeader(state: KotlinState, node: TreeNodeLike, owner: TypeScope | undefined): void {
  const own = node.type === "class_declaration" || node.type === "object_declaration" || node.type === "companion_object";
  const holder = own ? state.currentType : owner;
  const name = node.type === "secondary_constructor" ? owner?.name : (nameOf(node.childForFieldName("name")) ?? (node.type === "companion_object" ? "Companion" : undefined));
  if (name === undefined) unnamedDamage();
  else state.damagedNames.add(name);
  if (holder !== undefined) state.openTypes.add(holder.qualified);
}

/**
 * The members of an enum class that its declaration does not show (Kotlin specification, Declarations, Enum class declaration):
 * the ones of `kotlin.Enum` (`name`, `ordinal`, `compareTo`, and on the JVM the protected `clone`; the members `equals`, `hashCode`
 * and `toString` are those of `Any`, which every class has) and the static ones of the enum class itself.
 * Sources: https://kotlinlang.org/api/core/kotlin-stdlib/kotlin/-enum/ and, for the JVM class it maps to,
 * https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/lang/Enum.html (`finalize`, `getDeclaringClass` and
 * `describeConstable` are not members of `kotlin.Enum`; `declaringJavaClass` is an extension).
 */
const ENUM_IMPLICIT_MEMBERS: readonly ImplicitMember[] = [
  { name: "values", arity: 0, isStatic: true },
  { name: "valueOf", arity: 1, isStatic: true },
  { name: "entries", arity: -1, isStatic: true },
  { name: "name", arity: -1 },
  { name: "ordinal", arity: -1 },
  { name: "compareTo", arity: 1 },
  { name: "clone", arity: 0 },
];

/** The library supertypes of every enum class (`kotlin.Enum`, which is `Comparable` and `java.io.Serializable`) and of every annotation class (`kotlin.Annotation`); see `SymbolDecl.libraryBases`. */
const ENUM_LIBRARY_BASES: readonly string[] = ["Enum", "Comparable", "Serializable"];
const ANNOTATION_LIBRARY_BASES: readonly string[] = ["Annotation"];

/**
 * The members of a data class that its declaration does not show (Kotlin specification, Declarations, Data class declaration):
 * - `copy` and one `componentN` per primary-constructor parameter. Neither is `replaceable`: "Other functions (copy, componentN) cannot be explicified", so a declaration of such a name that
 *   compiles is an overload of the generated function, never its replacement.
 * - `equals`, `hashCode` and `toString`, generated unless the body declares them or a supertype provides a `final` one with the same signature, and then they override an open or abstract
 *   function of a supertype "as if it was generated with an override modifier": `generated` and `replaceable` (by a body declaration or a final inherited one).
 * A data object has no primary constructor, so no `copy` and no `componentN`; its `toString` is generated like the one of a data class, and its `equals` and `hashCode` are always
 * generated (a data object cannot declare them), so they are `generated` and never `replaceable`.
 */
function dataImplicitMembers(parameters: number, dataObject: boolean): readonly ImplicitMember[] {
  const generated: readonly ImplicitMember[] = [
    { name: "equals", arity: 1, generated: true, ...(dataObject ? {} : { replaceable: true as const }) },
    { name: "hashCode", arity: 0, generated: true, ...(dataObject ? {} : { replaceable: true as const }) },
    { name: "toString", arity: 0, generated: true, replaceable: true },
  ];
  if (dataObject) return generated;
  return [{ name: "copy", arity: -1 }, ...Array.from({ length: parameters }, (_unused, at): ImplicitMember => ({ name: `component${String(at + 1)}`, arity: 0 })), ...generated];
}

/** Most children of a `type_parameters` node that are read. */
const MAX_TYPE_PARAMETER_CHILDREN = 64;

/** True when the declaration has more type parameters than are read: a name past the cap may be a type parameter, which shadows a classifier of that name. */
function typeParametersCut(node: TreeNodeLike): boolean {
  const list = kidOfType(node, ["type_parameters"], 8);
  const cut = list !== undefined && kids(list, MAX_TYPE_PARAMETER_CHILDREN + 1).length > MAX_TYPE_PARAMETER_CHILDREN;
  // A type parameter past the bound shadows a classifier of its name in the whole declaration: what the names of it stand for is unknown (the file is unreadable).
  if (cut) scanLedger.unreadScans += 1;
  return cut;
}

/** The names of the type parameters of a function (`fun <T> T.f()`). */
function typeParameterNames(node: TreeNodeLike): ReadonlySet<string> {
  const list = kidOfType(node, ["type_parameters"], 8);
  const names = new Set<string>();
  for (const parameter of list === undefined ? [] : kids(list, MAX_TYPE_PARAMETER_CHILDREN)) {
    const name = parameter.type === "type_parameter" ? nameOf(kidOfType(parameter, ["identifier"], 4)) : undefined;
    if (name !== undefined) names.add(name);
  }
  return names;
}

/** The type parameters of a class or a function as type variables (a Kotlin type parameter has no bound that identity reads, so the bound is empty). */
export function typeVariablesOf(node: TreeNodeLike): { typeVariables?: readonly TypeVariableDecl[] } {
  const names = typeParameterNames(node);
  return names.size === 0 ? {} : { typeVariables: [...names].map((name) => ({ name, bound: "" })) };
}

/** Most frames followed from a local class out to the type that holds it. */
const MAX_FRAME_HOPS = 256;

/**
 * The names of the type parameters in scope where the walk is: those of the enclosing types and of the enclosing functions (Kotlin specification, Declarations,
 * Type parameters). A name written there stands for the parameter, which shadows a classifier of the same name.
 */
function typeParametersInScope(state: KotlinState): ReadonlySet<string> {
  const names = new Set<string>();
  let hops = 0;
  for (let frame = state.top; frame !== undefined; frame = frame.parent, hops += 1) {
    // A declaration nested deeper than the search goes is not read: the type parameters beyond it are not known.
    if (hops >= MAX_FRAME_HOPS) {
      state.cut = true;
      scanLedger.unreadScans += 1;
      break;
    }
    for (const variable of frame.typeVariables ?? []) names.add(variable.name);
    for (const name of frame.type?.typeParameters ?? []) names.add(name);
  }
  return names;
}

/**
 * True when the receiver type of an extension, as written, stands for every type: `Any` and `kotlin.Any` (nullable or not), a type parameter of the declaration, or
 * a type parameter of a type or function around it (it is nearer than a classifier of the same name, and its bound is not read). The receiver of such an extension
 * is not a type of the request, so the extension applies to every receiver.
 */
function universalReceiver(state: KotlinState, node: TreeNodeLike, receiver: string): boolean {
  return typeParametersCut(node) || receiver === "Any" || receiver === "kotlin.Any" || receiver.startsWith(UNREADABLE_RECEIVER) || typeParameterNames(node).has(receiver) || typeParametersInScope(state).has(receiver);
}

/**
 * The type parameters of the functions around a local class, innermost first: they are in scope in the whole class (Kotlin specification, Declarations, Type
 * parameters) and shadow a classifier of the same name. The search ends at the type that holds the code, whose own type parameters are found through its symbol.
 */
function enclosingVariablesOf(state: KotlinState): { enclosingVariables?: readonly TypeVariableDecl[] } {
  const found: TypeVariableDecl[] = [];
  let hops = 0;
  for (let frame = state.top; frame !== undefined && frame.kind !== "type"; frame = frame.parent, hops += 1) {
    // A function nested deeper than the search goes is not read: the type variables beyond it are not known.
    if (hops >= MAX_FRAME_HOPS) {
      state.cut = true;
      scanLedger.unreadScans += 1;
      break;
    }
    found.push(...(frame.typeVariables ?? []));
  }
  return found.length === 0 ? {} : { enclosingVariables: found };
}

/** Records the properties a primary constructor declares with `val` or `var`. */
function recordConstructorProperties(state: KotlinState, owner: string, list: TreeNodeLike | undefined): void {
  for (const part of list === undefined ? [] : kids(list, PARAMETER_CHILDREN)) {
    if (part.type !== "class_parameter" || !(hasToken(part, "val") || hasToken(part, "var"))) continue;
    const name = nameOf(kidOfType(part, ["identifier"], 8));
    if (name === undefined) continue;
    const modifiers = modifiersOf(part);
    if (modifiers.unread) noteUnread(state, name);
    state.properties.push({ owner, name, ...optionalAccess(modifiers.access) });
  }
}

function optionalAccess(access: AccessLevel | undefined): { access?: AccessLevel } {
  return access === undefined ? {} : { access };
}

function qualify(namespace: string, name: string): string {
  return namespace === "" ? name : `${namespace}.${name}`;
}

/**
 * Primary-constructor parameters that are not properties: they are in scope in the initializer blocks and the
 * property initializers of the class, not in its member functions (Kotlin specification, Declarations, Classifier
 * initialization).
 */
function plainParameters(parameters: ParameterList): ReadonlySet<string> {
  return new Set(parameters.entries.filter((entry) => !entry.property).map((entry) => entry.name));
}

/** Fields of a constructor body: a primary constructor parameter declared with `val` or `var`. */
function propertyFields(parameters: ParameterList): Vars {
  const fields: Vars = new Map();
  for (const entry of parameters.entries) {
    if (entry.property) declareVar(fields, entry.name, entry.type);
  }
  return fields;
}

/** Registers the lambda arguments of a spec supertype (`FunSpec({ ... })`) as suite bodies. */
function registerSpecLambdas(state: KotlinState, declaration: TreeNodeLike): void {
  const list = kidOfType(declaration, ["delegation_specifiers"], 12);
  if (list === undefined) return;
  for (const specifier of kids(list, 64)) {
    const invocation = kidOfType(specifier, ["constructor_invocation"], 4);
    const args = invocation === undefined ? undefined : kidOfType(invocation, ["value_arguments"], 4);
    if (args === undefined) continue;
    for (const argument of kids(args, 16)) {
      const value = argument.type === "value_argument" ? kids(argument, 4).find((part) => part.isNamed) : undefined;
      if (value?.type === "lambda_literal") state.pendingLambdas.set(value.startIndex, { kind: "suite", suite: [] });
    }
  }
}

function constructorSymbol(
  scope: TypeScope,
  parameters: ParameterList,
  span: SourceSpan,
  qualifiedName: string,
): SymbolDraft {
  const decl: SymbolDecl = {
    kind: "Method",
    qualifiedName,
    name: scope.name,
    parent: scope.qualified,
    span,
    arity: parameters.arity,
    minArity: parameters.minArity,
    isConstructor: true,
    parameterNames: parameters.entries.map((entry) => entry.name),
    ...(parameters.variadic ? { variadic: true } : {}),
  };
  return { decl, body: qualifiedName };
}

/**
 * The body that holds a local type, written as a call: the function or constructor that owns the code, or, where the code has
 * no owner (a property initializer, an accessor, the class-level code of an object), the initializers of the enclosing type or
 * package. Every holder names its file by its relative path, because overloads of one function, and the classes and the package
 * functions of one name, may be declared in several files of the request (other modules or source sets).
 */
function localHolder(state: KotlinState, outer: TypeScope | undefined): string {
  const base = state.caller() ?? qualify(outer?.qualified ?? state.namespace, "$init");
  // The whole relative path: files of one base name in other modules or source sets declare the same holder (a JVM facade clash is no clash there).
  return `${base}(${state.file.path})`;
}

/** Enters a class, interface, object or companion: declares it, its supertypes and its constructor. */
export function enterType(state: KotlinState, node: TreeNodeLike, depth: number): void {
  const declared = nameOf(node.childForFieldName("name"));
  const name = declared ?? (node.type === "companion_object" ? "Companion" : undefined);
  if (name === undefined) {
    state.push({ depth, kind: "anonymous" });
    return;
  }
  const outer = state.currentType;
  if (outer !== undefined && outer.qualified.length > MAX_NESTED_NAME_CHARS) {
    // A chain of nested types this deep only makes names that are cut anyway.
    const warning = "types nested deeper than their qualified names can be kept were skipped";
    state.warn(warning);
    state.cut = true;
    // The type that was skipped declares members and types that the file hides: the rest of the file is unknown.
    scanLedger.unreadScans += 1;
    state.push({ depth, kind: "anonymous" });
    return;
  }
  // A local type is named by the body that declares it and by its place in the source, so that no lookup by name reaches it
  // from outside its block and two local types never share a name (see `localTypeName`).
  const local = state.top !== undefined && state.top.kind !== "type";
  const qualified = local ? localTypeName(state.localCounts, localHolder(state, outer), name) : outer === undefined ? qualify(state.namespace, name) : `${outer.qualified}.${name}`;
  const isInterface = node.type === "class_declaration" && hasToken(node, "interface");
  const keyword = node.type === "companion_object" ? "companion" : node.type === "object_declaration" ? "object" : isInterface ? "interface" : "class";
  const heritage = readHeritage(node, qualified, isInterface);
  state.heritage.push(...heritage.decls);

  const primary = kidOfType(node, ["primary_constructor"], 12);
  const parameters = readParameters(primary === undefined ? undefined : kidOfType(primary, ["class_parameters"], 4));
  const body = kidOfType(node, ["class_body", "enum_class_body"], 16);
  const bodyKids = body === undefined ? [] : kids(body, MAX_CHILDREN + 1);
  if (parameters.cut === true || typeParametersCut(node) || bodyKids.length > MAX_CHILDREN) state.cut = true;
  // A body with more children than the reader keeps may hold a constructor or a property past them: whether the class has a constructor symbol is unknown, so the class is open and its name is unread.
  if (bodyKids.length > MAX_CHILDREN) noteUnread(state, name, qualified);
  const members = bodyKids.slice(0, MAX_CHILDREN);
  const hasSecondary = members.some((member) => member.type === "secondary_constructor");
  const hasProperty = members.some((member) => member.type === "property_declaration");
  const hasConstructor = keyword === "class" && (primary !== undefined || (!hasSecondary && hasProperty));
  const span = spanOf(node);
  const { access, inner, enumClass, dataClass, annotationClass, abstract, valueClass, unread } = modifiersOf(node);
  const annotations = routeAnnotations(annotationsOf(node));
  // Modifiers that were not read completely may hold `data`, `inner`, `enum` or a visibility: the class is open, and a call of its name is not proven (see `noteUnread`).
  if (unread || parameters.unread === true) noteUnread(state, name, unread ? qualified : undefined);
  const singleton = keyword === "object" || keyword === "companion";
  const implicitMembers = enumClass ? ENUM_IMPLICIT_MEMBERS : dataClass ? dataImplicitMembers(parameters.entries.length, singleton) : undefined;
  const outerScope = local ? outerScopeOf(state) : state.contextual[state.contextual.length - 1] === depth ? ("receiver" as const) : undefined;
  recordConstructorProperties(state, qualified, primary === undefined ? undefined : kidOfType(primary, ["class_parameters"], 4));
  const scope: TypeScope = {
    qualified,
    name,
    keyword,
    span,
    fields: propertyFields(parameters),
    plainParameters: plainParameters(parameters),
    outer,
    topLevel: state.frames.length === 0,
    superNames: heritage.names,
    abstract,
    junitShape: junitShape(state, outer, { access, inner, unread, annotations: annotationsOf(node) }),
    otherEngines: otherEngines(outer, { access, inner }),
    outsideTestng: outer !== undefined && (access === "private" || access === "protected" || outer.outsideTestng || (outer.topLevel && (outer.abstract || outer.keyword === "interface"))),
    junitNested: inner || outer?.junitNested === true,
    secondaryOnly: hasSecondary && primary === undefined,
    typeParameters: typeParameterNames(node),
    ctorName: `${qualified}.${name}`,
    ctor: undefined,
  };
  state.symbols.push({
    decl: {
      kind: isInterface ? "Interface" : "Class",
      qualifiedName: qualified,
      name,
      ...(outer === undefined ? {} : { parent: outer.qualified }),
      span,
      ...(keyword === "companion" && outer !== undefined ? { companion: true as const } : {}),
      ...optionalAccess(access),
      ...(inner ? { inner: true as const } : {}),
      ...(valueClass ? { valueClass: true as const } : {}),
      ...(keyword === "class" && !enumClass && !annotationClass && constructorShape(primary, members, bodyKids.length > MAX_CHILDREN) !== undefined ? { constructorShape: "other" as const } : {}),
      ...(annotations.length === 0 ? {} : { annotations }),
      ...(abstract && !isInterface ? { abstractType: true as const } : {}),
      ...(annotationClass ? { annotationType: true as const } : {}),
      ...(annotationClass ? annotationElementFields(primary === undefined ? undefined : kidOfType(primary, ["class_parameters"], 4)) : {}),
      ...(implicitMembers === undefined ? {} : { implicitMembers }),
      ...(enumClass ? { libraryBases: ENUM_LIBRARY_BASES } : annotationClass ? { libraryBases: ANNOTATION_LIBRARY_BASES } : {}),
      ...(singleton ? { singleton: true as const } : {}),
      ...typeVariablesOf(node),
      // A class declared in a function or lambda body captures the enclosing instance (Kotlin specification,
      // Declarations, Classifier declaration), and what lies between it and that instance is in `outerScope`.
      ...(local ? { local: true as const, visible: [node.startIndex, state.ends[depth - 1] ?? node.endIndex] as const } : {}),
      ...(local ? enclosingVariablesOf(state) : {}),
      ...(outerScope === undefined ? {} : { outerScope }),
    },
    body: undefined,
  });
  if (hasConstructor) {
    scope.ctor = constructorSymbol(scope, parameters, primary === undefined ? span : spanOf(primary), scope.ctorName);
    state.symbols.push(scope.ctor);
  }
  if (keyword === "companion" && outer !== undefined) state.companions.set(outer.qualified, name);
  if (maySpec(state, scope)) registerSpecLambdas(state, node);
  state.push({ depth, kind: "type", vars: scope.fields, type: scope, ...(scope.ctor === undefined ? {} : { body: scope.ctorName }) });
}

/** The elements of an annotation class as symbol fields (see `SymbolDecl.annotationElements`). */
function annotationElementFields(list: TreeNodeLike | undefined): Pick<SymbolDecl, "annotationElements" | "annotationElementsCut"> {
  const { elements, cut } = annotationElementsOf(list);
  return { ...(elements.length === 0 ? {} : { annotationElements: elements }), ...(cut ? { annotationElementsCut: true as const } : {}) };
}

/** The nodes that write a type before the name of a function or property: any of them makes the declaration an extension. */
const RECEIVER_TYPES: ReadonlySet<string> = new Set(["user_type", "nullable_type", "parenthesized_type", "function_type", "non_nullable_type"]);

/**
 * The receiver type of an extension function: a type written before the function name. A receiver the
 * worker cannot read (a function type, a nullable or parenthesized function type) is still a receiver: the
 * declaration is an extension, never a plain top-level function.
 */
function receiverOf(node: TreeNodeLike, nameNode: TreeNodeLike): string | undefined {
  for (const part of kids(node, 24)) {
    if (part.startIndex >= nameNode.startIndex) return undefined;
    if (RECEIVER_TYPES.has(part.type)) return receiverNameOf(part);
  }
  return undefined;
}

/** The receiver type written before the name of an extension property (`val C.name`), or `undefined` for a plain property. */
function extensionReceiver(node: TreeNodeLike, variable: TreeNodeLike): string | undefined {
  for (const part of kids(node, 16)) {
    if (part.startIndex >= variable.startIndex) return undefined;
    if (RECEIVER_TYPES.has(part.type)) return receiverNameOf(part);
  }
  return undefined;
}

/** Enters a function: a top-level function, a member, or (inside another body) a local scope. */
export function enterFunction(state: KotlinState, node: TreeNodeLike, depth: number): void {
  const nameNode = node.childForFieldName("name");
  const name = nameOf(nameNode);
  const parameters = readParameters(kidOfType(node, ["function_value_parameters"], 64));
  if (parameters.cut === true || typeParametersCut(node)) state.cut = true;
  const vars = parametersAsVars(parameters);
  const top = state.top;
  const owner = top?.kind === "type" ? top.type : undefined;
  const topLevel = state.frames.length === 0;
  if (name === undefined || nameNode === null || (owner === undefined && !topLevel)) {
    // A local function: its name binds a later call of that name in the scope that declares it, and in its own body.
    // A local extension function has a receiver, which binds names in its body before the enclosing type; it is not read.
    const receives = nameNode !== null && receiverOf(node, nameNode) !== undefined;
    if (name !== undefined) state.declareLocal(name, receives);
    state.push({ depth, kind: "scope", vars, ...(receives ? { hidden: true } : {}), ...typeVariablesOf(node) });
    return;
  }
  const receiver = receiverOf(node, nameNode);
  const { access, final, suspend, inheritsAccess, unread } = modifiersOf(node);
  if (unread || parameters.unread === true) noteUnread(state, name);
  // A member extension is a symbol of its own: it has an extension receiver that comes before the dispatch receiver (Kotlin specification,
  // Overload resolution, Receivers), so it is not an overload of a member or of a member extension on another type that has the same name; its
  // qualified name has a separator that no member name can contain (`EXTENSION_SEPARATOR`).
  const written = receiver === undefined ? name : extensionSegment(receiver, name);
  const qualified = owner !== undefined ? `${owner.qualified}.${written}` : qualify(state.namespace, written);
  const span = spanOf(node);
  const bodyNode = kidOfType(node, ["function_body"], 64);
  const hasBody = bodyNode !== undefined;
  const annotationInfos = owner === undefined ? [] : annotationsOf(node);
  const annotations = routeAnnotations(annotationInfos);
  const returns = returnShape(node, bodyNode);
  const decl: SymbolDecl = {
    kind: owner !== undefined || receiver !== undefined ? "Method" : "Function",
    qualifiedName: qualified,
    name,
    ...(owner === undefined ? {} : { parent: owner.qualified }),
    span,
    arity: parameters.arity,
    minArity: parameters.minArity,
    parameters: parameters.entries.map((entry) => entry.text ?? "?"),
    parameterNames: parameters.entries.map((entry) => entry.name),
    typeParameters: typeParameterNames(node).size,
    ...typeVariablesOf(node),
    ...(parameters.variadic ? { variadic: true } : {}),
    ...(final ? { isFinal: true as const } : {}),
    ...optionalAccess(access),
    ...(owner !== undefined && inheritsAccess ? { inheritsAccess: true as const } : {}),
    ...(annotations.length === 0 ? {} : { annotations }),
    ...(owner !== undefined && parameters.annotations.length > 0 ? { parameterAnnotations: parameters.annotations } : {}),
    ...(owner !== undefined && !hasBody ? { bodiless: true as const } : {}),
    ...(owner !== undefined ? returns : {}),
    ...(owner !== undefined && suspend ? { suspend: true as const } : {}),
    ...(owner !== undefined ? jvmMethodOf(node, annotations.map((annotation) => annotation.name)) : {}),
    ...(receiver === undefined ? {} : { receiver, ...(universalReceiver(state, node, receiver) ? { receiverAny: true as const } : {}) }),
  };
  state.symbols.push({ decl, body: hasBody ? qualified : undefined });
  if (owner !== undefined && annotationInfos.length > 0) {
    const test = annotationTest(state, owner, annotationInfos, { qualified, name, span, symbol: decl, suspend });
    if (test !== undefined) state.tests.push(test);
  }
  const route = receiverRouteScope(state, receiver, name);
  state.push({
    depth,
    kind: "member",
    vars,
    caller: qualified,
    ...(receiver === undefined ? {} : { extension: true }),
    ...(route === undefined ? {} : { route }),
    ...(hasBody ? { body: qualified } : {}),
    ...typeVariablesOf(node),
  });
}

/**
 * Enters an anonymous function (`fun (x: T) { }`, `fun R.(x: T) { }`): a scope of the enclosing function whose parameters are locals.
 * One with a receiver is an extension function without a name, so its receiver binds names in its body before the enclosing type
 * (Kotlin specification, Overload resolution, Receivers); it is not read, so the frame is `hidden` like a local extension function.
 */
export function enterAnonymousFunction(state: KotlinState, node: TreeNodeLike, depth: number): void {
  const vars = parametersAsVars(readParameters(kidOfType(node, ["function_value_parameters"], 64)));
  let receives = false;
  for (const part of kids(node, 24)) {
    if (part.type === "function_value_parameters") break;
    if (RECEIVER_TYPES.has(part.type)) receives = true;
  }
  state.push({ depth, kind: "scope", vars, ...(receives ? { hidden: true } : {}) });
}

/** Enters a secondary constructor; it merges into the constructor symbol of its class. */
export function enterSecondaryConstructor(state: KotlinState, node: TreeNodeLike, depth: number): void {
  const parameters = readParameters(kidOfType(node, ["function_value_parameters"], 64));
  if (parameters.cut === true) state.cut = true;
  const vars = parametersAsVars(parameters);
  const owner = state.top?.kind === "type" ? state.top.type : undefined;
  if (owner === undefined) {
    state.push({ depth, kind: "scope", vars });
    return;
  }
  const draft = constructorSymbol(owner, parameters, spanOf(node), owner.ctorName);
  state.symbols.push(draft);
  owner.ctor ??= draft;
  state.push({ depth, kind: "member", vars, caller: owner.ctorName, body: owner.ctorName });
}

/** The class named by a constructor call `Type(...)` that initializes a property or local variable. */
function constructedType(declaration: TreeNodeLike): string | undefined {
  for (const part of kids(declaration, 12)) {
    if (part.type !== "call_expression") continue;
    const callee = nthChild(part, 0);
    if (callee?.type === "identifier" && looksLikeType(callee.text)) return nameOf(callee);
  }
  return undefined;
}

/**
 * Declares the variable of a `property_declaration` (explicit type, or the constructor that initializes it). Returns true for an
 * extension property: the receiver is an implicit receiver in its accessors, which the worker does not read.
 */
export function declareProperty(state: KotlinState, node: TreeNodeLike): boolean {
  const variable = kidOfType(node, ["variable_declaration"], 12);
  const owner = state.top?.kind === "type" ? state.top.type : undefined;
  const name = variable === undefined ? undefined : nameOf(kidOfType(variable, ["identifier"], 4));
  const receiver = variable === undefined ? undefined : extensionReceiver(node, variable);
  if (receiver !== undefined) {
    // An extension property is no member and no variable: a call `name()` on its receiver reaches it through `invoke`.
    // A member extension reads its receiver in the scope of its class (the nested types and type parameters of the class); one declared in a body has no scope the worker reads, so it applies to every receiver.
    const local = owner === undefined && state.frames.length > 0;
    if (name !== undefined) {
      state.extensionProperties.push({
        name,
        receiver,
        namespace: state.namespace,
        ...(owner === undefined ? {} : { owner: owner.qualified }),
        ...(local || universalReceiver(state, node, receiver) ? { receiverAny: true as const } : {}),
      });
    }
    return true;
  }
  if (owner !== undefined && name !== undefined) {
    const modifiers = modifiersOf(node);
    if (modifiers.unread) noteUnread(state, name);
    state.properties.push({ owner: owner.qualified, name, ...optionalAccess(modifiers.access) });
  }
  declareVariable(state, variable, node);
  return false;
}

/** Declares the parameter of a `catch` block: a value of its name binds in the block before a type of that name (Kotlin specification, Scopes and identifiers). */
export function declareCatchParameter(state: KotlinState, node: TreeNodeLike): void {
  if (state.frames.length === 0) return;
  const name = nameOf(kidOfType(node, ["identifier"], 8));
  if (name !== undefined) state.declare(name, typeNameOf(typeKid(node)));
}

/**
 * Records an entry of an enum class as a property of the class: it is a value in the static scope of the class (Kotlin specification, Declarations,
 * Enum class declaration), so a name written inside the class binds it before a classifier of the same name, and it may be called through `invoke`.
 */
export function declareEnumEntry(state: KotlinState, node: TreeNodeLike): void {
  const owner = state.top?.kind === "type" ? state.top.type : undefined;
  const name = nameOf(kidOfType(node, ["identifier"], 4));
  if (owner !== undefined && name !== undefined) state.properties.push({ owner: owner.qualified, name });
}

/** Declares a variable written alone (a lambda parameter, a loop variable): only its explicit type is known. */
export function declareVariable(state: KotlinState, variable: TreeNodeLike | undefined, owner: TreeNodeLike | undefined): void {
  if (variable === undefined || state.frames.length === 0) return;
  const name = nameOf(kidOfType(variable, ["identifier"], 4));
  if (name === undefined) return;
  const explicit = typeNameOf(typeKid(variable));
  state.declare(name, explicit ?? (owner === undefined ? undefined : constructedType(owner)));
}
