/**
 * Call sites of a PHP file. A call is recorded only inside a declared function or method (the
 * resolver drops the rest), and only when its callee is known from the source text: variable
 * functions (`$f()`), variable methods (`$o->$n()`) and `new $class` are skipped, and so is the
 * first-class callable syntax `f(...)`, which creates a closure and calls nothing.
 *
 * Receivers: `$this`, `self::` and `static::` are `self`; `parent::` is `super`; `Name::m()` is a
 * `type` receiver; a variable whose parameter type is a single class is `typed`; a typed property
 * of this class (`$this->repo->m()`) is `typed` once the class is complete; everything else is
 * `unknown`. Inside an anonymous class `$this` is not the enclosing class, so those are `unknown`.
 */
import type { CallReceiver, CallSite, TreeCursorLike, TreeNodeLike } from "../types.js";
import { boundedName } from "../names.js";
import { MAX_REPEATED_CALLS, currentNamedClass, warn, type PhpState } from "./state.js";
import { NAME_TYPES, compact, eachChild, isRelativeScopeName, lastSegment, writtenName } from "./syntax.js";

/** Language constructs the grammar parses like function calls. */
const NOT_CALLS: ReadonlySet<string> = new Set(["isset", "empty", "unset", "list", "array", "exit", "die"]);
/** Longest receiver text copied into `CallSite.text`. */
const MAX_RECEIVER_TEXT = 80;

interface Arguments {
  count: number;
  spread: boolean;
  placeholder: boolean;
}

function readArguments(cursor: TreeCursorLike, byField: boolean): Arguments {
  const result: Arguments = { count: 0, spread: false, placeholder: false };
  eachChild(cursor, (child) => {
    if (byField ? child.currentFieldName !== "arguments" : child.nodeType !== "arguments") return;
    eachChild(child, (argument) => {
      if (argument.nodeType === "variadic_placeholder") {
        result.placeholder = true;
      } else if (argument.nodeType === "argument") {
        result.count += 1;
        eachChild(argument, (part) => {
          if (part.nodeType === "variadic_unpacking") result.spread = true;
        });
      }
    });
    return false;
  });
  return result;
}

/** Declared class type of a variable visible at this point, `undefined` when unknown. */
function variableType(state: PhpState, name: string): string | undefined {
  for (let index = state.scopes.length - 1; index >= 0; index -= 1) {
    const scope = state.scopes[index];
    if (scope === undefined) break;
    if (scope.vars.has(name)) return scope.vars.get(name) ?? undefined;
    if (scope.overflow || scope.barrier) break;
  }
  return undefined;
}

/** Most source characters of an expression that are read to find out whether its code is short: the comments and the white space inside it count, the code is what is measured. */
const MAX_RECEIVER_SOURCE = MAX_RECEIVER_TEXT * 8;

/** Text of a short expression for `CallSite.text`; long ones (call chains) are not read at all. The length is the one of the code: a comment inside the expression is an extra and does not make it long. */
function shortText(node: TreeNodeLike): string {
  if (node.endIndex - node.startIndex > MAX_RECEIVER_SOURCE) return "(expression)";
  const text = compact(node.text);
  return text.length > MAX_RECEIVER_TEXT ? "(expression)" : text;
}

interface Pending {
  receiver: CallReceiver;
  /** `$this->property` receivers, resolved after the class is complete. */
  property?: string;
  /** True for `new self` and `new static`: they name the class of the scope, which a closure may rebind. */
  relative?: true;
}

function receiverOfObject(state: PhpState, object: TreeNodeLike): Pending {
  if (object.type === "variable_name") {
    if (object.text === "$this") return { receiver: state.anonymous > 0 ? { kind: "unknown" } : { kind: "self" } };
    const type = variableType(state, object.text);
    return { receiver: type === undefined ? { kind: "unknown" } : { kind: "typed", typeName: type } };
  }
  if (object.type === "member_access_expression" || object.type === "nullsafe_member_access_expression") {
    const inner = object.childForFieldName("object");
    const property = object.childForFieldName("name");
    if (state.anonymous === 0 && inner?.type === "variable_name" && inner.text === "$this" && property?.type === "name") {
      return { receiver: { kind: "unknown" }, property: property.text };
    }
  }
  return { receiver: { kind: "unknown" } };
}

/**
 * What may make the class scope of a call differ from the class that holds the code. A closure may be bound
 * to another object and class scope (`Closure::bind`, `bindTo`, `call`), so `$this`, `self`, `parent`, `new
 * self` and `new static` in it are not proven to be the enclosing class, and neither is the access to a
 * private or protected method that a `Name::` or `$object->` call depends on. Inside an anonymous class the
 * class scope is the anonymous class, which has no access to the private members of the enclosing class and
 * no `$this` of it. Inside a method of a trait the class scope is the class that uses the trait, so the access to
 * a private member that a named type gives is not proven either (manual, Traits). A call in a part of the file the parser
 * could not read is capped whatever its form and scope are: that is its own flag, see `CallSite.damaged`.
 */
function scopeOf(state: PhpState, form: "call" | "construct", pending: Pending): Pick<CallSite, "memberScope" | "damaged"> {
  const kind = pending.receiver.kind;
  const named = kind === "type" || kind === "typed" || form === "construct";
  const damaged = state.damaged.length > 0 ? { damaged: true as const } : {};
  if (state.closures > 0 && (named || kind === "self" || kind === "super" || pending.relative === true)) return { memberScope: "closure", ...damaged };
  if (state.anonymous > 0 && named) return { memberScope: "anonymous", ...damaged };
  // In a trait, `self::`, `static::` and `$this->` name the class that uses the trait, whose own members override those of the trait (manual, Traits, Precedence).
  if (state.anonymous === 0 && (named || kind === "self" || kind === "super" || pending.relative === true) && currentNamedClass(state)?.kind === "trait") return { memberScope: "trait", ...damaged };
  return damaged;
}

/** What `$this` is in the innermost body that holds the call, when the declaration of the caller does not tell (see `CallSite.thisKind`). */
function thisOf(state: PhpState): Pick<CallSite, "thisKind" | "anonymousBases"> {
  const frame = state.thisFrames[state.thisFrames.length - 1];
  if (frame === undefined || frame.kind === "object") return {};
  return frame.kind === "anonymous" ? { thisKind: "anonymous", anonymousBases: frame.bases ?? [] } : { thisKind: frame.kind };
}

function push(state: PhpState, caller: string, node: TreeNodeLike, form: "call" | "construct", name: string, pending: Pending, arity: number, text: string): void {
  // A function that calls one target thousands of times adds one edge, but every call site is evidence
  // the response has to carry; the repeats beyond a bound are dropped and the file says so once.
  const key = JSON.stringify([caller, form, text, arity]);
  const seen = state.callCounts.get(key) ?? 0;
  if (seen >= MAX_REPEATED_CALLS) {
    if (seen === MAX_REPEATED_CALLS) {
      state.callCounts.set(key, seen + 1);
      warn(state, `line ${node.startPosition.row + 1}: calls to ${boundedName(text)} repeat more than ${MAX_REPEATED_CALLS} times in one function; the later ones were not recorded`);
    }
    return;
  }
  state.callCounts.set(key, seen + 1);
  const site: CallSite = {
    caller,
    form,
    name: boundedName(name),
    receiver: pending.receiver,
    arity,
    text,
    line: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    at: node.startIndex,
    ...scopeOf(state, form, pending),
    ...(pending.relative === true ? { relative: true as const } : {}),
    ...thisOf(state),
  };
  const index = state.callSites.push(site) - 1;
  const owner = currentNamedClass(state);
  if (pending.property !== undefined && owner !== undefined) {
    state.propertyFixes.push({ index, classQualifiedName: owner.qualifiedName, property: pending.property });
  }
}

function enterFunctionCall(state: PhpState, caller: string, cursor: TreeCursorLike): void {
  const node = cursor.currentNode;
  const callee = node.childForFieldName("function");
  if (callee === null) return;
  const args = readArguments(cursor, true);
  if (args.placeholder) return;
  const arity = args.spread ? -1 : args.count;
  if (callee.type === "name") {
    if (NOT_CALLS.has(callee.text.toLowerCase())) return;
    push(state, caller, node, "call", callee.text, { receiver: { kind: "none" } }, arity, boundedName(callee.text));
  } else if (callee.type === "qualified_name" || callee.type === "relative_name") {
    // A namespaced function name cannot be resolved without the function table of the namespace: it stays unresolved.
    const written = writtenName(callee, state.namespace);
    push(state, caller, node, "call", lastSegment(written), { receiver: { kind: "unknown" } }, arity, written);
  }
}

function enterMemberCall(state: PhpState, caller: string, cursor: TreeCursorLike): void {
  const node = cursor.currentNode;
  const name = node.childForFieldName("name");
  const object = node.childForFieldName("object");
  if (name === null || object === null || name.type !== "name") return;
  const args = readArguments(cursor, true);
  if (args.placeholder) return;
  const operator = node.type === "nullsafe_member_call_expression" ? "?->" : "->";
  push(state, caller, node, "call", name.text, receiverOfObject(state, object), args.spread ? -1 : args.count, `${shortText(object)}${operator}${boundedName(name.text)}`);
}

function enterScopedCall(state: PhpState, caller: string, cursor: TreeCursorLike): void {
  const node = cursor.currentNode;
  const scope = node.childForFieldName("scope");
  const name = node.childForFieldName("name");
  if (scope === null || name === null || name.type !== "name") return;
  const args = readArguments(cursor, true);
  if (args.placeholder) return;
  const arity = args.spread ? -1 : args.count;
  const method = boundedName(name.text);
  const text = `${shortText(scope)}::${method}`;
  let receiver: CallReceiver = { kind: "unknown" };
  if (scope.type === "relative_scope") {
    const word = scope.text.toLowerCase();
    if (state.anonymous === 0) {
      receiver = word === "parent" ? { kind: "super" } : word === "static" ? { kind: "self", lateBound: true } : { kind: "self", earlyBound: true };
    }
    // `parent::__construct(...)` runs the constructor of the nearest supertype: a constructor call, not a method call.
    if (word === "parent" && state.anonymous === 0 && method.toLowerCase() === "__construct") {
      push(state, caller, node, "construct", "parent", { receiver }, arity, text);
      return;
    }
  } else if (NAME_TYPES.has(scope.type)) {
    receiver = { kind: "type", typeName: writtenName(scope, state.namespace) };
  }
  push(state, caller, node, "call", name.text, { receiver }, arity, text);
}

function enterConstruct(state: PhpState, caller: string, cursor: TreeCursorLike): void {
  const node = cursor.currentNode;
  const args = readArguments(cursor, false);
  const target = { value: undefined as TreeNodeLike | undefined, other: false };
  eachChild(cursor, (child) => {
    if (!child.nodeIsNamed || child.nodeType === "arguments" || child.nodeType === "attribute_list" || child.nodeType === "comment") return;
    if (target.value === undefined && !target.other) {
      if (NAME_TYPES.has(child.nodeType)) target.value = child.currentNode;
      else target.other = true;
    }
  });
  const written = target.value;
  if (written === undefined || args.placeholder) return;
  const arity = args.spread ? -1 : args.count;
  const text = compact(written.text);
  if (isRelativeScopeName(text)) {
    const owner = currentNamedClass(state);
    // `new parent` has no class of its own to point at, and inside an anonymous class `self` is not the enclosing class.
    if (text === "parent" || owner === undefined || state.anonymous > 0) return;
    push(state, caller, node, "construct", `\\${owner.qualifiedName}`, { receiver: { kind: "none" }, relative: true }, arity, `new ${text}`);
    return;
  }
  push(state, caller, node, "construct", writtenName(written, state.namespace), { receiver: { kind: "none" } }, arity, `new ${boundedName(text)}`);
}

/** Records the call the cursor is on, when it is inside a declared function or method. */
export function enterCall(state: PhpState, cursor: TreeCursorLike): void {
  const caller = state.callers[state.callers.length - 1];
  if (caller === undefined) return;
  switch (cursor.nodeType) {
    case "function_call_expression":
      enterFunctionCall(state, caller, cursor);
      break;
    case "member_call_expression":
    case "nullsafe_member_call_expression":
      enterMemberCall(state, caller, cursor);
      break;
    case "scoped_call_expression":
      enterScopedCall(state, caller, cursor);
      break;
    case "object_creation_expression":
      enterConstruct(state, caller, cursor);
      break;
    default:
  }
}

/** Replaces the receivers of `$this->property->m()` calls whose property has a declared class type. */
export function applyPropertyTypes(state: PhpState): void {
  for (const fix of state.propertyFixes) {
    const type = state.propertyTypes.get(fix.classQualifiedName)?.get(fix.property);
    const site = state.callSites[fix.index];
    if (type !== undefined && site !== undefined) state.callSites[fix.index] = { ...site, receiver: { kind: "typed", typeName: type } };
  }
}
