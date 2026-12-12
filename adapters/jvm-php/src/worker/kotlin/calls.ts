/**
 * Call sites. A `call_expression` has the callee first and then optional type arguments, value
 * arguments and trailing lambdas; a trailing lambda after arguments makes an outer `call_expression`
 * whose first child is the inner call. The receiver of a call is read as written and settled when the
 * whole file is known: a variable or field with a declared type gives a typed receiver, an upper-case
 * name a type, anything else an unknown receiver. No type is inferred.
 */
import { nthChild } from "../extras.js";
import { MAX_NAME_CHARS } from "../limits.js";
import { boundedName, compactCode } from "../names.js";
import type { CallReceiver, CallSite, TreeCursorLike, TreeNodeLike } from "../types.js";
import { builderFromInner, builderFromString, lambdaOf, recordBuilder, type Builder } from "./tests.js";
import { handleRouteCall, type RouteCallShape } from "./routes.js";
import type { Frame, KotlinState, PendingCall, RawReceiver, TypeScope } from "./state.js";
import { endLine, kidOfType, kids, kidsScan, looksLikeType, nameOf, startLine, unquote } from "./shapes.js";

/** Longest callee text that is read from the tree; longer callees are named by their last member. */
const MAX_CALLEE_SOURCE = 400;
/** Most identifiers of a dotted receiver chain that are read. */
const MAX_CHAIN = 8;
/** Most arguments that are counted; more make the count unknown. */
const MAX_COUNTED_ARGUMENTS = 512;

/** The parts of a call expression. */
interface CallShape {
  readonly node: TreeNodeLike;
  /** The callee: an identifier, a navigation expression, a string literal or something else. */
  readonly head: TreeNodeLike;
  readonly args: TreeNodeLike | undefined;
  readonly lambdas: TreeNodeLike[];
  /** The inner call when this node only attaches trailing lambdas to it. */
  readonly inner: TreeNodeLike | undefined;
  /** The number of explicit type arguments of the call, when it has any. */
  readonly typeArguments: number | undefined;
}

/** The number of type arguments in `parts` (`f<A, B>(x)`: 2), or `undefined` when the call has none. */
function typeArgumentCount(parts: readonly TreeNodeLike[]): number | undefined {
  const list = parts.find((part) => part.type === "type_arguments");
  if (list === undefined) return undefined;
  return Math.max(1, kids(list, 64).filter((part) => part.type === "type_projection").length);
}

function callShape(node: TreeNodeLike): CallShape | undefined {
  const parts = kids(node, 12);
  const first = parts[0];
  if (first === undefined) return undefined;
  const args = parts.find((part) => part.type === "value_arguments");
  const lambdas = parts.filter((part) => part.type === "annotated_lambda");
  if (first.type !== "call_expression") return { node, head: first, args, lambdas, inner: undefined, typeArguments: typeArgumentCount(parts) };
  // `f(1) { }` and `f(1)(2)`: only the first form is a trailing lambda of the inner call.
  if (args !== undefined || lambdas.length === 0) return undefined;
  const innerParts = kids(first, 6);
  const innerHead = innerParts[0];
  if (innerHead === undefined) return undefined;
  return { node, head: innerHead, args: innerParts.find((part) => part.type === "value_arguments"), lambdas, inner: first, typeArguments: typeArgumentCount(innerParts) };
}

function keyOf(node: TreeNodeLike): string {
  return `${node.startIndex}:${node.endIndex}`;
}

/** The identifiers of `a.b.c` (at most `MAX_CHAIN`), or `undefined` when the chain has other parts. */
function chainOf(node: TreeNodeLike): string[] | undefined {
  const parts: string[] = [];
  let current: TreeNodeLike | undefined = node;
  for (let hops = 0; current !== undefined && hops <= MAX_CHAIN; hops += 1) {
    if (current.type === "identifier") {
      parts.push(unquote(current.text));
      return parts.reverse();
    }
    if (current.type !== "navigation_expression") return undefined;
    const children = kids(current, 4);
    const last = children[children.length - 1];
    if (last?.type !== "identifier") return undefined;
    parts.push(unquote(last.text));
    current = children[0];
  }
  return undefined;
}

/** Most source characters of a `this` or `super` expression that are read (the label, the type argument of `super<T>` and the comments in it): a longer one is an untyped receiver. */
const MAX_KEYWORD_SOURCE = 256;

/** True when `label` names `type` or one of its enclosing types. */
function hasEnclosingType(type: TypeScope | undefined, label: string): boolean {
  let current = type;
  for (let hops = 0; current !== undefined && hops < MAX_TYPE_HOPS; hops += 1) {
    if (current.name === label) return true;
    current = current.outer;
  }
  return false;
}

function rawReceiver(expression: TreeNodeLike | undefined, currentType: TypeScope | undefined): RawReceiver {
  const unknown: RawReceiver = { kind: "ready", receiver: { kind: "unknown" } };
  if (expression === undefined) return unknown;
  switch (expression.type) {
    case "this_expression": {
      if (expression.endIndex - expression.startIndex > MAX_KEYWORD_SOURCE) return unknown;
      // `this@Label` is the receiver of an enclosing type, an extension function, or a labeled lambda;
      // bind as a typed receiver only when `Label` matches an enclosing named type (never an unrelated class of the same name).
      const written = compactCode(expression.text, "kotlin");
      const label = /^this@(\w+)$/.exec(written)?.[1];
      if (written.includes("@")) {
        return label !== undefined && hasEnclosingType(currentType, label) ? { kind: "ready", receiver: { kind: "typed", typeName: label } } : unknown;
      }
      return { kind: "ready", receiver: { kind: "self" } };
    }
    case "super_expression": {
      if (expression.endIndex - expression.startIndex > MAX_KEYWORD_SOURCE) return unknown;
      const written = compactCode(expression.text, "kotlin");
      const qualified = /^super<([A-Za-z_][\w.]*)>$/.exec(written)?.[1];
      if (qualified !== undefined) return { kind: "ready", receiver: { kind: "qualifiedSuper", typeName: qualified } };
      return written.includes("@") || written.includes("<") ? unknown : { kind: "ready", receiver: { kind: "super" } };
    }
    case "identifier":
      return { kind: "variable", name: unquote(expression.text) };
    case "call_expression": {
      // `Type(...).member()` and `Outer.Type(...).member()`: the receiver is an instance of the constructed type.
      const callee = nthChild(expression, 0);
      const chain = callee === null ? undefined : chainOf(callee);
      const last = chain?.[chain.length - 1];
      return chain !== undefined && last !== undefined && looksLikeType(last)
        ? { kind: "ready", receiver: { kind: "typed", typeName: boundedName(chain.join(".")) } }
        : unknown;
    }
    case "unary_expression": {
      const argument = expression.childForFieldName("argument");
      return argument?.type === "identifier" && expression.childForFieldName("operator")?.type === "!!"
        ? { kind: "variable", name: unquote(argument.text) }
        : unknown;
    }
    case "navigation_expression": {
      const children = kids(expression, 4);
      const last = children[children.length - 1];
      // `this.x` reads a property of the class around the call; `this@Outer.x` reads one of `Outer`, so it is no property of the nearest class (Kotlin specification, This-expressions): its receiver is untyped.
      if (children[0]?.type === "this_expression" && last?.type === "identifier") return children[0].endIndex - children[0].startIndex <= MAX_KEYWORD_SOURCE && compactCode(children[0].text, "kotlin") === "this" ? { kind: "thisField", name: unquote(last.text) } : unknown;
      const chain = chainOf(expression);
      return chain === undefined || chain[0] === undefined ? unknown : { kind: "qualified", root: chain[0], text: chain.join(".") };
    }
    default:
      return unknown;
  }
}

function countArguments(args: TreeNodeLike | undefined, lambdas: number): number {
  if (args === undefined) return lambdas;
  // An argument list that was not read to its end (more arguments than are counted, or a flood of comments that ended the scan) has an unknown count.
  const scan = kidsScan(args, MAX_COUNTED_ARGUMENTS + 1);
  if (!scan.complete || scan.kids.length > MAX_COUNTED_ARGUMENTS) return -1;
  let count = 0;
  for (const part of scan.kids) {
    if (part.type !== "value_argument") continue;
    if (kidOfType(part, ["spread_expression"], 4) !== undefined) return -1;
    count += 1;
  }
  return count + lambdas;
}

/** Most named arguments that are recorded; more are cut (a name list is only compared, so the cut keeps the call "named"). */
const MAX_NAMED_ARGUMENTS = 64;

/** The names of the named arguments of a call (`f(a = 1, b = 2)`: `a`, `b`), or `undefined` when it has none. */
function namedArguments(args: TreeNodeLike | undefined): readonly string[] | undefined {
  if (args === undefined) return undefined;
  const names: string[] = [];
  for (const part of kids(args, MAX_COUNTED_ARGUMENTS)) {
    if (part.type !== "value_argument") continue;
    const [first, second] = kids(part, 3);
    if (first?.type === "identifier" && second?.type === "=" && names.length < MAX_NAMED_ARGUMENTS) names.push(unquote(first.text));
  }
  return names.length === 0 ? undefined : names;
}

/** Receivers that are literals: a call on one never resolves to a declaration of the request. */
const LITERAL_RECEIVERS: ReadonlySet<string> = new Set([
  "string_literal",
  "multiline_string_literal",
  "number_literal",
  "boolean_literal",
  "character_literal",
  "collection_literal",
]);

/** The callee as written: the dotted chain when it is one, otherwise only the member name. */
function calleeText(head: TreeNodeLike, name: string): string {
  const chain = head.endIndex - head.startIndex <= MAX_CALLEE_SOURCE ? chainOf(head) : undefined;
  return boundedName(chain === undefined ? `...${name}` : chain.join("."));
}

function builderOf(state: KotlinState, shape: CallShape): { readonly builder: Builder; readonly lambda: TreeNodeLike } | undefined {
  if (state.suite === undefined) return undefined;
  const last = shape.lambdas[shape.lambdas.length - 1];
  const lambda = last === undefined ? undefined : lambdaOf(last);
  if (lambda === undefined) return undefined;
  const builder = shape.inner !== undefined ? builderFromInner(shape.inner) : shape.head.type === "string_literal" ? builderFromString(shape.head) : undefined;
  return builder === undefined ? undefined : { builder, lambda };
}

/** Handles a `call_expression` node: builders and routes are consumed, every other call becomes a call site. */
export function handleCall(state: KotlinState, cursor: TreeCursorLike): void {
  const node = cursor.currentNode;
  const nodeKey = keyOf(node);
  const extraLambdas = state.trailing.get(nodeKey) ?? 0;
  state.trailing.delete(nodeKey);
  const shape = callShape(node);
  if (shape === undefined) return;
  const innerKey = shape.inner === undefined ? undefined : keyOf(shape.inner);
  if (innerKey !== undefined) {
    const found = builderOf(state, shape);
    if (found !== undefined && recordBuilder(state, found.builder, found.lambda, node)) {
      state.consumed.add(innerKey);
      return;
    }
    const last = shape.lambdas[shape.lambdas.length - 1];
    const routeShape: RouteCallShape = {
      node,
      head: shape.head,
      args: shape.args,
      lambda: last === undefined ? undefined : lambdaOf(last),
      lambdaCount: shape.lambdas.length,
      ...(shape.typeArguments === undefined ? {} : { typeArguments: shape.typeArguments }),
    };
    if (handleRouteCall(state, routeShape)) {
      state.consumed.add(innerKey);
      return;
    }
    state.trailing.set(innerKey, shape.lambdas.length);
    return;
  }
  if (state.consumed.delete(nodeKey)) return;
  const found = builderOf(state, shape);
  if (found !== undefined && recordBuilder(state, found.builder, found.lambda, node)) return;
  const last = shape.lambdas[shape.lambdas.length - 1];
  if (handleRouteCall(state, { node, head: shape.head, args: shape.args, lambda: last === undefined ? undefined : lambdaOf(last), lambdaCount: shape.lambdas.length, ...(shape.typeArguments === undefined ? {} : { typeArguments: shape.typeArguments }) })) return;
  emitSite(state, shape, extraLambdas);
}

type MemberScope = NonNullable<CallSite["memberScope"]>;

/** The scope classification of a frame, remembered so that a call costs the same at any nesting depth. */
const SCOPE_OF_FRAME = new WeakMap<Frame, MemberScope | undefined>();

/** Frame kinds that a lambda opens (`kinds[frame.depth]` tells the lambda from a local function). */
const LAMBDA_FRAMES: ReadonlySet<string> = new Set(["scope", "suite", "test"]);

/**
 * Where the names of the enclosing type may be bound by something the syntax does not show. An object
 * expression is `anonymous`; any lambda is `lambda` (a trailing lambda such as `with(x) { }`, `apply`
 * or `buildString` may have a receiver, and the syntax cannot tell); the body of a local extension
 * function has a `receiver` that is not read. A member or a named type ends the search: its own names
 * are the ones in force.
 */
function memberScopeOf(state: KotlinState, frame: Frame | undefined): MemberScope | undefined {
  const open: Frame[] = [];
  let inherited: MemberScope | undefined;
  for (let current = frame; current !== undefined; current = current.parent) {
    if (SCOPE_OF_FRAME.has(current)) {
      inherited = SCOPE_OF_FRAME.get(current);
      break;
    }
    if (current.kind === "member" || current.kind === "type") {
      SCOPE_OF_FRAME.set(current, undefined);
      break;
    }
    open.push(current);
  }
  for (let index = open.length - 1; index >= 0; index -= 1) {
    const current = open[index];
    if (current === undefined) continue;
    if (current.kind === "anonymous") inherited = "anonymous";
    else if (inherited !== "anonymous" && LAMBDA_FRAMES.has(current.kind) && state.kinds[current.depth] === "lambda_literal") inherited = "lambda";
    else if (current.hidden && inherited === undefined) inherited = "receiver";
    SCOPE_OF_FRAME.set(current, inherited);
  }
  return inherited;
}

/**
 * What lies between a type declared here and the type that holds it: the scope that may bind a name before the holder (see
 * `SymbolDecl.outerScope`). The frames of the code that declares it say which, and so does the extension function that holds it.
 */
export function outerScopeOf(state: KotlinState): "anonymous" | "lambda" | "receiver" | undefined {
  const scope = memberScopeOf(state, state.top);
  if (scope === "anonymous" || scope === "lambda" || scope === "receiver") return scope;
  return state.top?.extension === true ? "receiver" : undefined;
}

/**
 * True when a local function, a parameter or a local variable named `name` was declared before the
 * current point in an enclosing scope: such a callable binds first (Kotlin spec, Overload resolution,
 * Call without an explicit receiver, step 1). The fields of a type are members, not locals. Scoping
 * by block is not modelled: a variable of an earlier sibling block counts, which only makes the
 * result less certain.
 */
function isLocalName(frame: Frame | undefined, name: string, valuesOnly = false): boolean {
  let current = frame;
  // A plain primary-constructor parameter is in scope in the initializers of its class only, not in a member
  // function or a nested type (Kotlin specification, Declarations, Classifier initialization). A local class declared
  // in an initializer captures that scope, so leaving a local type goes back to the body that declares it, where the
  // question starts again.
  let initializer = true;
  for (let hops = 0; current !== undefined && hops < MAX_SCOPE_HOPS; hops += 1) {
    if (!valuesOnly && current.locals?.has(name) === true) return true;
    if (current.kind !== "type" && current.vars?.has(name) === true) return true;
    if (current.kind === "type") {
      if (initializer && current.type?.plainParameters.has(name) === true) return true;
      initializer = current.parent !== undefined && current.parent.kind !== "type";
    } else if (current.kind === "member") initializer = false;
    current = current.parent;
  }
  // Scopes beyond the search are not read: a declaration of the name there may bind first, so the name counts as declared.
  return current !== undefined;
}

/**
 * True when a local extension function named `name` was declared before the current point in an enclosing scope: a call with an explicit
 * receiver reaches it after the members of the receiver (Kotlin spec, Overload resolution, Call with an explicit receiver, local extension
 * callables). Scoping by block is not modelled, as in `isLocalName`.
 */
function isLocalExtension(frame: Frame | undefined, name: string): boolean {
  let current = frame;
  for (let hops = 0; current !== undefined && hops < MAX_SCOPE_HOPS; hops += 1) {
    if (current.extensionLocals?.has(name) === true) return true;
    current = current.parent;
  }
  return current !== undefined;
}

/**
 * True when `name` is a plain primary-constructor parameter of a class whose initializer holds the code at `frame` (a local class declared
 * there included): a value binds before a type of the same name (Kotlin specification, Scopes and identifiers).
 */
function initializerParameter(frame: Frame | undefined, name: string): boolean {
  let current = frame;
  let initializer = true;
  for (let hops = 0; current !== undefined && hops < MAX_SCOPE_HOPS; hops += 1) {
    if (current.kind === "type") {
      if (initializer && current.type?.plainParameters.has(name) === true) return true;
      initializer = current.parent !== undefined && current.parent.kind !== "type";
    } else if (current.kind === "member") initializer = false;
    current = current.parent;
  }
  return current !== undefined;
}

function pendingCall(state: KotlinState, site: Omit<CallSite, "receiver">, raw: RawReceiver, at: number): PendingCall {
  // A call in a part the parser could not read may sit in a declaration whose type or receiver is missing or misplaced: the resolver caps it whatever else applies.
  // A declaration that a `context(...)` call precedes has implicit receivers that are not read.
  const memberScope = memberScopeOf(state, state.top) ?? (state.contextual.length > 0 ? ("receiver" as const) : undefined);
  const local = raw.kind === "ready" && raw.receiver.kind === "none" && isLocalName(state.top, site.name);
  // A local value of an extension function type (`val d: Log.(Throwable) -> Unit`, a parameter, a lambda parameter) is called on a receiver like a local extension function (spec, Overload resolution, Call with an explicit receiver); a call with no argument
  // binds the member of no parameter in Kotlin 1.9 and the local value in Kotlin 2.5, so the call is capped too (the answer depends on the compiler version).
  const explicit = !(raw.kind === "ready" && raw.receiver.kind === "none") && (isLocalExtension(state.top, site.name) || isLocalName(state.top, site.name, true));
  const marked = {
    ...site,
    at,
    ...(memberScope === undefined ? {} : { memberScope }),
    ...(state.damaged.length > 0 ? { damaged: true as const } : {}),
    ...(local ? { local: true as const } : {}),
    ...(explicit ? { localExtension: true as const } : {}),
  };
  return { site: marked, raw, frame: state.top, type: state.currentType };
}

function emitSite(state: KotlinState, shape: CallShape, extraLambdas: number): void {
  const caller = state.caller();
  if (caller === undefined) return;
  const { head, node } = shape;
  const arity = countArguments(shape.args, shape.lambdas.length + extraLambdas);
  const named = namedArguments(shape.args);
  const span = {
    line: startLine(node),
    endLine: Math.max(startLine(node), endLine(shape.args ?? head)),
    ...(named === undefined ? {} : { named }),
    ...(shape.typeArguments === undefined ? {} : { typeArguments: shape.typeArguments }),
  };
  if (head.type === "identifier") {
    const name = nameOf(head) ?? head.text;
    const form = looksLikeType(name) ? "construct" : "call";
    state.calls.push(pendingCall(state, { caller, form, name, arity, text: name, ...span }, { kind: "ready", receiver: { kind: "none" } }, node.startIndex));
    return;
  }
  if (head.type !== "navigation_expression") return;
  const parts = kids(head, 4);
  const member = parts[parts.length - 1];
  if (member?.type !== "identifier") return;
  const name = nameOf(member) ?? member.text;
  if (parts[0] !== undefined && LITERAL_RECEIVERS.has(parts[0].type)) return;
  const text = calleeText(head, name);
  if (looksLikeType(name)) {
    const chain = chainOf(head);
    if (chain !== undefined) {
      state.calls.push(pendingCall(state, { caller, form: "construct", name: chain.join("."), arity, text, ...span }, { kind: "ready", receiver: { kind: "none" } }, node.startIndex));
      return;
    }
  }
  state.calls.push(pendingCall(state, { caller, form: "call", name, arity, text, ...span }, rawReceiver(parts[0], state.currentType), node.startIndex));
}

/** `this(...)` and `super(...)` of a secondary constructor. */
export function handleDelegationCall(state: KotlinState, node: TreeNodeLike): void {
  const caller = state.caller();
  const keyword = kids(node, 4).find((part) => !part.isNamed && (part.type === "this" || part.type === "super"));
  if (caller === undefined || keyword === undefined) return;
  const args = kidOfType(node, ["value_arguments"], 4);
  const receiver: CallReceiver = { kind: keyword.type === "this" ? "self" : "super" };
  state.calls.push(
    pendingCall(
      state,
      {
        caller,
        form: "construct",
        name: keyword.type,
        arity: countArguments(args, 0),
        text: `${keyword.type}(...)`,
        line: startLine(node),
        endLine: Math.max(startLine(node), endLine(node)),
        ...(namedArguments(args) === undefined ? {} : { named: namedArguments(args) as readonly string[] }),
      },
      { kind: "ready", receiver },
      node.startIndex,
    ),
  );
}

/** Most enclosing scopes and types searched for a variable; deeper declarations are not found. */
const MAX_SCOPE_HOPS = 256;
const MAX_TYPE_HOPS = 32;

interface Found {
  readonly found: boolean;
  readonly type: string | undefined;
}

const NOT_FOUND: Found = { found: false, type: undefined };

/** A variable or parameter, looked up from the innermost scope outward. */
function lookup(frame: Frame | undefined, name: string): Found {
  let current = frame;
  for (let hops = 0; current !== undefined && hops < MAX_SCOPE_HOPS; hops += 1) {
    const vars = current.vars;
    if (vars?.has(name) === true) return { found: true, type: vars.get(name) };
    current = current.parent;
  }
  // Scopes beyond the search are not read: a variable of the name there may be the receiver, of a type that is not known.
  return current === undefined ? NOT_FOUND : { found: true, type: undefined };
}

/** A field of the enclosing type or of the types around it (`innermostOnly` for `this.name`). */
function lookupField(type: TypeScope | undefined, name: string, innermostOnly = false): Found {
  let current = type;
  for (let hops = 0; current !== undefined && hops < MAX_TYPE_HOPS; hops += 1) {
    if (current.fields.has(name)) return { found: true, type: current.fields.get(name) };
    if (innermostOnly) return NOT_FOUND;
    current = current.outer;
  }
  return current === undefined ? NOT_FOUND : { found: true, type: undefined };
}

/** Settles a pending receiver now that every variable and field of the file is known. */
export function settleReceiver(pending: PendingCall): CallReceiver {
  const raw = pending.raw;
  const typed = (type: string | undefined): CallReceiver => (type === undefined ? { kind: "unknown" } : { kind: "typed", typeName: type });
  switch (raw.kind) {
    case "ready":
      return raw.receiver;
    case "variable": {
      const local = lookup(pending.frame, raw.name);
      if (local.found) return typed(local.type);
      const field = lookupField(pending.type, raw.name);
      if (field.found) return typed(field.type);
      // A constructor parameter in an initializer is a value of a type the outline did not keep.
      if (initializerParameter(pending.frame, raw.name)) return { kind: "unknown" };
      return looksLikeType(raw.name) ? { kind: "type", typeName: raw.name } : { kind: "unknown" };
    }
    case "thisField": {
      // Inside an object expression `this` is the object, not the enclosing type.
      if (pending.site.memberScope === "anonymous") return { kind: "unknown" };
      const field = lookupField(pending.type, raw.name, true);
      return field.found ? typed(field.type) : { kind: "unknown" };
    }
    case "qualified": {
      if (lookup(pending.frame, raw.root).found || lookupField(pending.type, raw.root).found || initializerParameter(pending.frame, raw.root)) return { kind: "unknown" };
      const last = raw.text.slice(raw.text.lastIndexOf(".") + 1);
      return looksLikeType(last) ? { kind: "type", typeName: raw.text } : { kind: "unknown" };
    }
  }
}

/** The classifiers a file declares, which tell whether a name that a call writes stands for one of them (see `throughCompanion`). */
interface Classifiers {
  /** The qualified names of the classes, interfaces and objects the file declares (local ones excluded). */
  readonly declared: ReadonlySet<string>;
  /**
   * The source ranges in which a local class or object of the name is in scope, by simple name: sorted, apart from each other (ranges that touch or overlap are one),
   * as the question is only whether any of them holds an offset.
   */
  readonly locals: ReadonlyMap<string, readonly (readonly [number, number])[]>;
}

/** The ranges of `ranges`, sorted by start, with the ones that overlap or touch joined. */
function joinRanges(ranges: readonly (readonly [number, number])[]): (readonly [number, number])[] {
  const sorted = [...ranges].sort((left, right) => left[0] - right[0]);
  const joined: [number, number][] = [];
  for (const [start, end] of sorted) {
    const last = joined[joined.length - 1];
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
    else joined.push([start, end]);
  }
  return joined;
}

/** True when one of the sorted, disjoint `ranges` holds the offset `at` (a binary search). */
function rangesHold(ranges: readonly (readonly [number, number])[], at: number): boolean {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const [start, end] = ranges[middle] as readonly [number, number];
    if (at < start) high = middle - 1;
    else if (at >= end) low = middle + 1;
    else return true;
  }
  return false;
}

/**
 * The classifiers of the file, in one pass over its symbols: each local range is pushed once (a copy of the list for every local class of a name made the work grow with the
 * square of their number), and a question about an offset is a binary search.
 */
function classifiersOf(state: KotlinState): Classifiers {
  const declared = new Set<string>();
  const found = new Map<string, (readonly [number, number])[]>();
  for (const { decl } of state.symbols) {
    if (decl.kind !== "Class" && decl.kind !== "Interface") continue;
    if (decl.visible === undefined) declared.add(decl.qualifiedName);
    else {
      const list = found.get(decl.name);
      if (list === undefined) found.set(decl.name, [decl.visible]);
      else list.push(decl.visible);
    }
  }
  const locals = new Map<string, readonly (readonly [number, number])[]>();
  for (const [name, ranges] of found) locals.set(name, joinRanges(ranges));
  return { declared, locals };
}

/** A segment of a written name the way the reader keeps a declared simple name: one longer than `MAX_NAME_CHARS` is cut and has a digest after it. */
function declaredSegment(segment: string): string {
  return segment.length > MAX_NAME_CHARS ? boundedName(segment, MAX_NAME_CHARS) : segment;
}

/**
 * The companion of the type a receiver names, when the file declares both: `Holder.make()` calls `Holder.Companion.make`. The name is bound as Kotlin binds it: the head
 * is the classifier of the nearest scope that declares one of that name, a local class, then the nested classifiers of each enclosing class and of its companion object
 * from the innermost out, then the package (Kotlin specification, Scopes and identifiers: Linked scopes; Declarations: Companion objects). The companion object that the call goes
 * through is the one of the classifier that scope declares; a nearer classifier that has no companion object keeps the written name, which the resolver binds to it. The
 * class of the package is never taken for a name that a nearer scope declares. A segment longer than a declared name is looked up the way the reader keeps it.
 */
function throughCompanion(state: KotlinState, pending: PendingCall, typeName: string, classifiers: Classifiers): string | undefined {
  const segments = typeName.split(".").map(declaredSegment);
  const head = segments[0] ?? typeName;
  const kept = segments.join(".");
  const companionOf = (qualified: string): string | undefined => {
    const companion = state.companions.get(qualified);
    return companion === undefined ? undefined : `${typeName}.${companion}`;
  };
  // A local class (or object) is the nearest classifier of its name wherever its block is read; it has no companion object.
  const at = pending.site.at;
  const locals = classifiers.locals.get(head);
  if (at !== undefined && locals !== undefined && rangesHold(locals, at)) return typeName;
  let type = pending.type;
  for (let hops = 0; type !== undefined && hops < MAX_TYPE_HOPS; hops += 1) {
    const holder = type.qualified;
    const companion = state.companions.get(holder);
    const inCompanion = companion === undefined ? undefined : `${holder}.${companion}`;
    if (classifiers.declared.has(`${holder}.${head}`) || state.nestedTypeAliases.has(`${holder}\u0000${head}`)) return companionOf(`${holder}.${kept}`) ?? typeName;
    if (inCompanion !== undefined && (classifiers.declared.has(`${inCompanion}.${head}`) || state.nestedTypeAliases.has(`${inCompanion}\u0000${head}`))) return companionOf(`${inCompanion}.${kept}`) ?? typeName;
    type = type.outer;
  }
  // Types nested deeper than the search goes are not read: a companion of the name may be there, so the receiver is not known.
  if (type !== undefined) return undefined;
  return companionOf(state.namespace === "" ? kept : `${state.namespace}.${kept}`) ?? typeName;
}

/**
 * Settles every pending call once the whole file is known: receivers get their declared types, a
 * type receiver goes through the companion declared in the same file, and an upper-case call that
 * names a function of this file (and no type of this file) is a call, not a constructor.
 */
export function settleCalls(state: KotlinState): CallSite[] {
  const functions = new Set<string>();
  const types = new Set<string>();
  for (const { decl } of state.symbols) {
    if (decl.kind === "Function") functions.add(decl.name);
    else if (decl.kind === "Class" || decl.kind === "Interface") types.add(decl.name);
  }
  const classifiers = classifiersOf(state);
  return state.calls.map((pending) => {
    let receiver = settleReceiver(pending);
    if (receiver.kind === "type") {
      const through = throughCompanion(state, pending, receiver.typeName, classifiers);
      receiver = through === undefined ? { kind: "unknown" } : { kind: "type", typeName: through };
    }
    const site = pending.site;
    const isFunction = site.form === "construct" && receiver.kind === "none" && functions.has(site.name) && !types.has(site.name);
    return { ...site, ...(isFunction ? { form: "call" as const } : {}), receiver };
  });
}
