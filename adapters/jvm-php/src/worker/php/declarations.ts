/**
 * Declarations of a PHP file: namespaces, classes, interfaces, traits, enums, methods, functions,
 * closures and anonymous classes. Each handler runs when the walk enters the node and registers the
 * work that must happen when the walk leaves it (see `PhpState.leaves`), so every stack the state
 * holds is balanced no matter how deep the tree is.
 *
 * Parity rules (language-analyzers): a class or enum is a Class, an interface or trait is an
 * Interface, members are Methods. Anonymous classes and closures have no node of their own: their
 * calls and decision points belong to the enclosing function or method. Properties, constants and
 * enum cases are not nodes.
 */
import { boundedQualifiedName } from "../names.js";
import { unnamedDamage } from "../common/damaged-headers.js";
import type { ImplicitMember, SymbolDecl, TreeCursorLike, TreeNodeLike } from "../types.js";
import { readAttributes } from "./attributes.js";
import { collectAnonymousTraitUse, collectClauses, collectTraitUse, type TypeKind } from "./heritage.js";
import { readParams, typeNameOf, type ParamInfo } from "./params.js";
import { forwardOf } from "./arg-exprs.js";
import { attributeFlagsOf } from "./attribute-flags.js";
import { symfonyBindClass, symfonyEnterClass, symfonyLeaveClass, symfonyMethod, symfonyNoteMethod, symfonyNoteTrait } from "./symfony.js";
import { HERITAGE_CUT } from "../limits.js";
import { currentClass, currentNamedClass, mayHaveLeft, mayHaveReturned, type ClassFrame, type PhpState, type ThisFrame } from "./state.js";
import { NAME_TYPES, eachChild, simpleName, spanOf, compact, writtenName } from "./syntax.js";
import { noteProviderClass, noteProviderMethod } from "./provider-facts.js";
import { finishClass, markerOf, noteMethod } from "./tests.js";

/** Most supertypes of one anonymous class that are recorded. */
const MAX_ANONYMOUS_BASES = 16;

const TYPE_KINDS: Readonly<Record<string, TypeKind>> = {
  class_declaration: "class",
  interface_declaration: "interface",
  trait_declaration: "trait",
  enum_declaration: "enum",
};

/** The static methods every enum has without declaring them (PHP manual, Enumerations: `cases`, and `from` and `tryFrom` of a backed enum). */
const ENUM_IMPLICIT_MEMBERS: readonly ImplicitMember[] = [
  { name: "cases", arity: 0, isStatic: true },
  { name: "from", arity: 1, isStatic: true },
  { name: "tryFrom", arity: 1, isStatic: true },
];

/** True for the node types that declare a class-like type. */
export function isTypeDeclaration(type: string): boolean {
  return Object.hasOwn(TYPE_KINDS, type);
}

function join(namespace: string, name: string): string {
  return namespace === "" ? name : `${namespace}\\${name}`;
}

/** The namespace a symbol must carry when it differs from the one of the file. */
function namespaceOverride(state: PhpState): { namespace?: string; block?: number } {
  return { ...(state.namespace === (state.fileNamespace ?? "") ? {} : { namespace: state.namespace }), ...(state.block > 0 ? { block: state.block } : {}) };
}

/** Records what `$this` is in the function-like body the walk enters; it is dropped when the walk leaves the node. */
function pushThisFrame(state: PhpState, depth: number, frame: ThisFrame): void {
  state.thisFrames.push(frame);
  state.exits.push(false);
  state.returns.push(false);
  state.leaves.push({
    depth,
    run: () => {
      state.thisFrames.pop();
      state.exits.pop();
      state.returns.pop();
    },
  });
}

/** Body bookkeeping shared by functions and methods; registers the work for when the walk leaves the node. */
function startBody(state: PhpState, depth: number, qualifiedName: string, symbolIndex: number, params: ParamInfo, frame: ThisFrame): void {
  pushThisFrame(state, depth, frame);
  state.bodyCount += 1;
  const counterName = `${qualifiedName}#${state.bodyCount}`;
  state.counter.enter(counterName);
  state.callers.push(qualifiedName);
  state.scopes.push({ vars: params.vars, overflow: params.overflow, barrier: true });
  state.leaves.push({
    depth,
    run: () => {
      state.counter.exit();
      state.callers.pop();
      state.scopes.pop();
      const value = state.counter.valueOf(counterName);
      const symbol = state.symbols[symbolIndex];
      if (symbol !== undefined && value !== undefined) state.symbols[symbolIndex] = { ...symbol, cyclomatic: value };
    },
  });
}

/** `namespace A\B;` (the rest of the file) and `namespace A\B { ... }` (the block). */
export function enterNamespace(state: PhpState, cursor: TreeCursorLike, depth: number): void {
  const node = cursor.currentNode;
  const name = boundedQualifiedName(compact(node.childForFieldName("name")?.text ?? ""));
  state.namespace = name;
  state.block += 1;
  state.uses.clear();
  if (name !== "") state.fileNamespace ??= name;
  if (node.childForFieldName("body") !== null) {
    state.leaves.push({
      depth,
      run: () => {
        state.namespace = "";
        state.uses.clear();
      },
    });
  }
}

interface Modifiers {
  visibility: string;
  isStatic: boolean;
  isAbstract: boolean;
  isFinal: boolean;
}

function readModifiers(cursor: TreeCursorLike): Modifiers {
  const found: Modifiers = { visibility: "public", isStatic: false, isAbstract: false, isFinal: false };
  eachChild(cursor, (child) => {
    switch (child.nodeType) {
      case "visibility_modifier":
        found.visibility = child.nodeText;
        break;
      case "static_modifier":
        found.isStatic = true;
        break;
      case "abstract_modifier":
        found.isAbstract = true;
        break;
      case "final_modifier":
        found.isFinal = true;
        break;
      default:
    }
  });
  return found;
}

/**
 * Records that the declaration under the walk (a class-like, a method or a function, just entered) has a header the parser could not read: its name is a damaged name, and the
 * class that holds it (the class itself, for a class-like) is open (see `common/damaged-headers.ts`).
 */
export function noteDamagedHeader(state: PhpState, node: TreeNodeLike): void {
  const nameNode = node.childForFieldName("name");
  const owner = currentNamedClass(state);
  if (nameNode === null) unnamedDamage();
  else {
    const name = simpleName(nameNode);
    state.damagedNames.add(name);
    // A constructor with a damaged header (`__construct(readonly int $x)`, which php 8.3 accepts and tree-sitter-php 0.24 does not) is called by the name of its class: `new C(1)` is a call
    // into it, so the name of the class is a damaged name as well.
    if (name.toLowerCase() === "__construct" && owner !== undefined) state.damagedNames.add(owner.qualifiedName.slice(owner.qualifiedName.lastIndexOf("\\") + 1));
  }
  if (owner !== undefined) state.openTypes.add(owner.qualifiedName);
}

/** A class, interface, trait or enum declaration. */
export function enterType(state: PhpState, cursor: TreeCursorLike, depth: number): void {
  const node = cursor.currentNode;
  const kind = TYPE_KINDS[node.type];
  const nameNode = node.childForFieldName("name");
  if (kind === undefined || nameNode === null) return;
  const name = simpleName(nameNode);
  const qualifiedName = join(state.namespace, name);
  const modifiers = readModifiers(cursor);
  // PHP declares a class, interface, trait or enum that follows a `return`, `throw` or `goto` of its file that may be taken only when that one was not (a type with a free name and no parent,
  // interface or trait is bound when the file is compiled, any other by an opcode at its place, and a name already in use gets that opcode too): the includer goes on, and another declaration
  // of the name may take the call (`class_exists` guards, a second copy of a plugin). `exit` and `die` end the process, so they do not count. A top-level function is not affected: it is added when
  // the file is compiled, and a name in use is a fatal error then.
  const symbolIndex = state.symbols.push({
    kind: kind === "interface" || kind === "trait" ? "Interface" : "Class",
    qualifiedName,
    name,
    span: spanOf(node),
    ...(kind === "enum" ? { implicitMembers: ENUM_IMPLICIT_MEMBERS } : {}),
    ...(kind === "trait" ? { trait: true as const } : {}),
    ...(kind === "enum" ? { isEnum: true as const } : {}),
    ...((kind === "class" && modifiers.isFinal) || kind === "enum" ? { isFinal: true as const } : {}),
    ...(kind === "class" && modifiers.isAbstract ? { isAbstract: true as const } : {}),
    ...(isConditional(state, depth) || mayHaveReturned(state) ? { conditional: true as const } : {}),
    ...namespaceOverride(state),
  }) - 1;
  collectClauses(state, cursor, qualifiedName, kind);
  const clauses: { base: boolean; parent: string | undefined } = { base: false, parent: undefined };
  eachChild(cursor, (child) => {
    if (child.nodeType !== "base_clause") return;
    clauses.base = true;
    eachChild(child, (name) => {
      if (!NAME_TYPES.has(name.nodeType)) return;
      clauses.parent = writtenName(name.currentNode, state.namespace);
      return false;
    });
  });
  const attributes = kind === "class" ? readAttributes(cursor) : [];
  const symfony = kind === "class" ? symfonyEnterClass(state, cursor, attributes, modifiers.isAbstract) : undefined;
  if (symfony !== undefined) {
    const flags = attributeFlagsOf(state, attributes);
    state.symbols[state.symbols.length - 1] = { ...(state.symbols[state.symbols.length - 1] as SymbolDecl), routing: symfony.routing, ...(flags === undefined ? {} : { attributeFlags: flags }) };
  }
  const hasBase = kind === "class" && clauses.base && !modifiers.isAbstract;
  // A class that may be a test class and is declared inside a condition, or after a `return`, `throw` or `exit` of the file that may be taken, exists only when that code runs (PHP defines a
  // top-level class at compile time only when it can, and PHPUnit 11 and 12 differ on one that follows a `return`): its tests are not sure.
  const undeclared = hasBase && (isConditional(state, depth) || mayHaveLeft(state));
  if (undeclared) state.testClassUndeclared = true;
  const frame: ClassFrame = {
    qualifiedName,
    kind,
    hasBase,
    extendsParent: kind === "class" && clauses.base,
    candidates: [],
    ...(undeclared ? { undeclared: true as const } : {}),
    // A class that extends another or a trait, holds a test and follows a point where the file may end: a class that extends it, in another file, may not find it (`finishClass`). A class
    // without a parent cannot be a test class or the parent of one (it never reaches a `TestCase`), so it is not marked: a WordPress file that ends in `exit` keeps its call graph.
    ...((kind === "trait" || (kind === "class" && clauses.base)) && mayHaveLeft(state) ? { afterExitAt: symbolIndex } : {}),
    ...(kind === "class" && clauses.parent !== undefined ? { parentWritten: clauses.parent } : {}),
  };
  if (symfony !== undefined) symfonyBindClass(frame, symfony);
  state.classes.push(frame);
  if (kind === "class") noteProviderClass(state, frame);
  // A named type declared where an anonymous class is open (a function in one of its methods) is a type of its own: its clauses and members are read as those of any named type.
  const outer = state.anonymous;
  state.anonymous = 0;
  state.leaves.push({
    depth,
    run: () => {
      state.anonymous = outer;
      state.classes.pop();
      symfonyLeaveClass(state, frame);
      finishClass(state, frame);
    },
  });
}

/** `use T1, T2;` inside a class-like body. */
export function enterTraitUse(state: PhpState, cursor: TreeCursorLike): void {
  const frame = currentNamedClass(state);
  // A `use` that no named type owns is the use of a class that has no declaration: the trait is capped whole (see `TraitUsers`).
  if (frame !== undefined && state.anonymous === 0) {
    symfonyNoteTrait(frame);
    collectTraitUse(state, cursor, frame.qualifiedName);
  }
  else collectAnonymousTraitUse(state, cursor);
}

/** Remembers the declared class type of a property (`private Repo $repo;`) for `$this->repo->m()` calls. */
export function enterProperty(state: PhpState, cursor: TreeCursorLike): void {
  const frame = currentNamedClass(state);
  if (frame === undefined || state.anonymous > 0) return;
  const node = cursor.currentNode;
  const type = typeNameOf(node.childForFieldName("type"), frame.qualifiedName, state.namespace);
  if (type === null) return;
  eachChild(cursor, (child) => {
    if (child.nodeType !== "property_element") return;
    const name = child.currentNode.childForFieldName("name")?.text;
    if (name !== undefined) rememberProperty(state, frame.qualifiedName, name, type);
  });
}

function rememberProperty(state: PhpState, owner: string, variable: string, type: string): void {
  let properties = state.propertyTypes.get(owner);
  if (properties === undefined) {
    properties = new Map();
    state.propertyTypes.set(owner, properties);
  }
  properties.set(variable.replace(/^\$/u, ""), type);
}

/** The access a visibility keyword gives (keywords are case-insensitive); public is the absent access. */
function accessOf(visibility: string): { access?: "private" | "protected" } {
  const word = visibility.toLowerCase();
  return word === "private" || word === "protected" ? { access: word } : {};
}

/** A method of a named class-like type (methods of anonymous classes are not declarations). */
export function enterMethod(state: PhpState, cursor: TreeCursorLike, depth: number, doc: string | undefined): void {
  const frame = currentClass(state);
  if (frame === undefined) return;
  if (frame.kind === "anonymous" || state.anonymous > 0) {
    // A method of an anonymous class is not a declaration; its `$this` is the anonymous object, and a static method has none.
    const anonymous = [...state.classes].reverse().find((one) => one.kind === "anonymous");
    pushThisFrame(state, depth, readModifiers(cursor).isStatic ? { kind: "none" } : { kind: "anonymous", bases: anonymous?.bases ?? [] });
    return;
  }
  const node = cursor.currentNode;
  const nameNode = node.childForFieldName("name");
  if (nameNode === null) return;
  const name = simpleName(nameNode);
  const qualifiedName = `${frame.qualifiedName}.${name}`;
  const params = readParams(cursor, frame.qualifiedName, state.namespace);
  const modifiers = readModifiers(cursor);
  const attributes = readAttributes(cursor);
  const hasBody = node.childForFieldName("body") !== null;
  const symbol: SymbolDecl = {
    kind: "Method",
    qualifiedName,
    name,
    parent: frame.qualifiedName,
    span: spanOf(node),
    arity: params.arity,
    minArity: params.minArity,
    ...(params.variadic ? { variadic: true } : {}),
    ...(name.toLowerCase() === "__construct" ? { isConstructor: true } : {}),
    ...(modifiers.isStatic ? { isStatic: true as const } : {}),
    ...(modifiers.isFinal ? { isFinal: true as const } : {}),
    ...(modifiers.isAbstract || !hasBody ? { isAbstract: true as const } : {}),
    // PHP manual, Classes and Objects, Visibility: a method without a modifier is public.
    ...accessOf(modifiers.visibility),
    ...namespaceOverride(state),
  };
  const index = state.symbols.push(symbol) - 1;
  for (const promoted of params.promoted) rememberProperty(state, frame.qualifiedName, promoted.name, promoted.type);
  const facts = {
    name,
    qualifiedName,
    span: spanOf(node),
    isPublic: modifiers.visibility.toLowerCase() === "public",
    isStatic: modifiers.isStatic,
    hasBody,
    attributes,
    doc,
  };
  const carriesFacts = frame.kind === "class" || frame.kind === "trait";
  const marker = carriesFacts ? markerOf(state, facts) : undefined;
  noteMethod(state, frame, facts, marker);
  // Symfony AttributeClassLoader::load() iterates $class->getMethods() with no visibility, static, or constructor filter (v6.4.51/v7.4.24/v8.2.0).
  const routing = carriesFacts && !modifiers.isAbstract && hasBody ? symfonyMethod(state, frame, attributes, qualifiedName) : undefined;
  if (frame.kind === "class") {
    symfonyNoteMethod(frame, name, qualifiedName);
    noteProviderMethod(state, frame, name, node);
  }
  const forward = frame.extendsParent && name.toLowerCase() === "__construct" ? forwardOf(cursor) : undefined;
  const extra: Partial<Pick<SymbolDecl, "testMarker" | "routeTemplates" | "attributeUsages" | "forward">> = {
    ...(marker === undefined ? {} : { testMarker: marker }),
    ...(routing === undefined || routing.templates.length === 0 ? {} : { routeTemplates: routing.templates }),
    ...(routing === undefined || routing.usages.length === 0 ? {} : { attributeUsages: routing.usages }),
    ...(forward === undefined ? {} : { forward }),
  };
  if (Object.keys(extra).length > 0) state.symbols[index] = { ...symbol, ...extra };
  if (hasBody) startBody(state, depth, qualifiedName, index, params, { kind: modifiers.isStatic ? "none" : "object" });
}

/**
 * True when the declaration at `depth` is not a statement of the file or of a braced namespace: it is inside an `if`, a function body, a `try`, a block, and so on, so it exists
 * only if that code runs (and not at all when another declaration of the name exists: `function_exists` and `class_exists` guards, polyfills).
 */
function isConditional(state: PhpState, depth: number): boolean {
  const parent = state.kinds[depth - 1];
  return !(parent === "program" || (parent === "compound_statement" && state.kinds[depth - 2] === "namespace_definition"));
}

/** A named function; nested and conditional declarations count too. */
export function enterFunction(state: PhpState, cursor: TreeCursorLike, depth: number): void {
  const node = cursor.currentNode;
  const nameNode = node.childForFieldName("name");
  if (nameNode === null) return;
  const name = simpleName(nameNode);
  const qualifiedName = join(state.namespace, name);
  const params = readParams(cursor, currentNamedClass(state)?.qualifiedName, state.namespace);
  const symbol: SymbolDecl = {
    kind: "Function",
    qualifiedName,
    name,
    span: spanOf(node),
    arity: params.arity,
    minArity: params.minArity,
    ...(params.variadic ? { variadic: true } : {}),
    ...(isConditional(state, depth) ? { conditional: true as const } : {}),
    ...namespaceOverride(state),
  };
  const index = state.symbols.push(symbol) - 1;
  if (node.childForFieldName("body") !== null) startBody(state, depth, qualifiedName, index, params, { kind: "none" });
}

/** A closure or arrow function: its parameters shadow outer variables, everything else stays with the enclosing body. */
export function enterClosure(state: PhpState, cursor: TreeCursorLike, depth: number): void {
  const params = readParams(cursor, currentNamedClass(state)?.qualifiedName, state.namespace);
  state.scopes.push({ vars: params.vars, overflow: params.overflow, barrier: false });
  state.closures += 1;
  state.closureStarts.push(cursor.startIndex);
  // A `static` closure has no `$this` and cannot be bound to one; any other closure may be rebound (`Closure::bind`).
  let isStatic = false;
  eachChild(cursor, (child) => void (isStatic ||= child.nodeType === "static_modifier"));
  pushThisFrame(state, depth, { kind: isStatic ? "none" : "bindable" });
  state.leaves.push({
    depth,
    run: () => {
      state.scopes.pop();
      state.closures -= 1;
      state.closureStarts.pop();
    },
  });
}

/** `new class { ... }`: members belong to the enclosing symbol. */
export function enterAnonymousClass(state: PhpState, cursor: TreeCursorLike, depth: number): void {
  state.anonymous += 1;
  const bases: string[] = [];
  eachChild(cursor, (clause) => {
    if (clause.nodeType !== "base_clause" && clause.nodeType !== "class_interface_clause") return;
    // The base past the cap stands for the rest: an `instanceof` of the class is then not decided (see `runtime-validity`).
    eachChild(clause, (name) => void (NAME_TYPES.has(name.nodeType) && bases.length <= MAX_ANONYMOUS_BASES && bases.push(bases.length < MAX_ANONYMOUS_BASES ? writtenName(name.currentNode, state.namespace) : HERITAGE_CUT)));
  });
  state.classes.push({
    qualifiedName: "",
    kind: "anonymous",
    hasBase: false,
    extendsParent: false,
    candidates: [],
    bases,
  });
  state.leaves.push({
    depth,
    run: () => {
      state.anonymous -= 1;
      state.classes.pop();
    },
  });
}
