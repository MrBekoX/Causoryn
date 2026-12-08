/**
 * Call sites: method invocations, `new T(...)`, and `this(...)` / `super(...)`. A method reference is
 * not a call, and a lambda body belongs to the method that holds it. The receiver of a call is
 * classified while walking and settled when the whole file is known, because a field may be declared
 * after the method that uses it.
 *
 * A receiver counts as typed only when a parameter, local or field with an explicit class type is
 * named; `var` and every other expression give an untyped receiver (no type inference is claimed).
 */
import type { CallReceiver, CallSite, TreeCursorLike, TreeNodeLike } from "../types.js";
import { anonymousSupersOf, type BodyScope, type JavaState, type PendingCall, type RawReceiver } from "./state.js";
import { argumentCount, compactText, typeNameOf } from "./syntax.js";

const NONE: RawReceiver = { kind: "ready", receiver: { kind: "none" } };
const SELF: RawReceiver = { kind: "ready", receiver: { kind: "self" } };
const SUPER: RawReceiver = { kind: "ready", receiver: { kind: "super" } };
const UNKNOWN: RawReceiver = { kind: "ready", receiver: { kind: "unknown" } };
const UNKNOWN_RECEIVER: CallReceiver = { kind: "unknown" };

/** Most links of a receiver chain that are followed (`a.b.c.d`). */
const MAX_CHAIN = 32;

/** Most links of a chain that are written into the callee text. */
const MAX_TEXT_LINKS = 6;

/**
 * True when `node` (a `field_access`) is `TypeName.super.field`: the keyword `super` comes after its object (JLS 15.11.2). The object of `super.field` is the keyword itself.
 */
function readsSuperField(node: TreeNodeLike, object: TreeNodeLike | null): boolean {
  if (object === null || object.type === "super") return false;
  for (let at = 0; at < node.childCount && at < MAX_CHAIN; at += 1) {
    const part = node.child(at);
    if (part !== null && part.type === "super" && part.startIndex >= object.endIndex) return true;
  }
  return false;
}

/**
 * The names of a `field_access` chain, root first, and the node the chain starts at. `instance` is true when the chain goes through an instance rather than a
 * name: a `super` after a type name (`Outer.super.h`) or a qualified `this` that is not the last link (`Outer.this.h`), so the chain is a value and no
 * dotted name of a type (JLS 15.11.2, 6.5.2).
 */
function fieldChain(node: TreeNodeLike): { readonly root: TreeNodeLike | null; readonly fields: string[]; readonly instance: boolean } {
  const fields: string[] = [];
  let instance = false;
  let current: TreeNodeLike | null = node;
  for (let step = 0; current !== null && current.type === "field_access" && step < MAX_CHAIN; step += 1) {
    const field: TreeNodeLike | null = current.childForFieldName("field");
    const text = field === null ? undefined : compactText(field);
    if (text === undefined) return { root: null, fields, instance };
    const object: TreeNodeLike | null = current.childForFieldName("object");
    if (readsSuperField(current, object) || (text === "this" && step > 0)) instance = true;
    fields.push(text);
    current = object;
  }
  // A chain longer than the bound was not read to its root: it is no dotted name of a type either.
  if (current !== null && current.type === "field_access") instance = true;
  return { root: current, fields: fields.reverse(), instance };
}

function classifyReceiver(node: TreeNodeLike | null): RawReceiver {
  if (node === null) return NONE;
  switch (node.type) {
    case "this":
      return SELF;
    case "super":
      return SUPER;
    case "identifier": {
      const name = compactText(node);
      return name === undefined ? UNKNOWN : { kind: "variable", name };
    }
    case "field_access": {
      const { root, fields, instance } = fieldChain(node);
      if (root === null || fields.length === 0 || instance) return UNKNOWN;
      if (root.type === "this") {
        const [only] = fields;
        return fields.length === 1 && only !== undefined ? { kind: "thisField", name: only } : UNKNOWN;
      }
      const rootName = root.type === "identifier" ? compactText(root) : undefined;
      if (rootName === undefined) return UNKNOWN;
      // `TypeName.this` is the lexically enclosing instance of the class `TypeName` (JLS 15.8.4): a receiver of that type, which is never the name of a type.
      if (fields[fields.length - 1] === "this") return { kind: "ready", receiver: { kind: "typed", typeName: [rootName, ...fields.slice(0, -1)].join(".") } };
      return { kind: "qualified", root: rootName, text: [rootName, ...fields].join(".") };
    }
    default:
      return UNKNOWN;
  }
}

/**
 * `TypeName.super.m()` (JLS 15.12.1): the type name is the `object` of the invocation and the keyword `super` comes after it. Plain `super.m()` has the keyword as its
 * object. The name of the type is read like any qualified name (`Outer.Inner.super.m()` names `Outer.Inner`).
 */
function qualifiedSuperOf(node: TreeNodeLike, object: TreeNodeLike | null): RawReceiver | undefined {
  if (object === null || object.type === "super") return undefined;
  let hasKeyword = false;
  for (let at = 0; at < node.childCount && at < MAX_CHAIN; at += 1) {
    const part = node.child(at);
    if (part !== null && part.type === "super" && part.startIndex >= object.endIndex) hasKeyword = true;
  }
  if (!hasKeyword) return undefined;
  const raw = classifyReceiver(object);
  const typeName = raw.kind === "variable" ? raw.name : raw.kind === "qualified" ? raw.text : undefined;
  return { kind: "ready", receiver: typeName === undefined ? { kind: "unknown" } : { kind: "qualifiedSuper", typeName } };
}

/** The primary of a qualified class instance creation (`o.new Inner()`), which comes before the `new` keyword; `null` for a plain creation. */
export function qualifierOf(node: TreeNodeLike): TreeNodeLike | null {
  const first = node.child(0);
  return first === null || first.type === "new" ? null : first;
}

/** `this.new Inner()`: `Inner` is a member type of the class around the call, which stands for `this`; in an anonymous class `this` is a class that has no name. */
function thisCreation(state: JavaState, body: BodyScope): RawReceiver {
  const type = body.chain[0];
  return type === undefined || state.anonymousDepth > 0 ? UNKNOWN : { kind: "ready", receiver: { kind: "typed", typeName: type.qualifiedName } };
}

/** The receiver of a qualified creation: a plain name that no variable declares is no type (a type cannot be a primary), and `this` is not a call of a constructor of this class. */
function qualifiedCreation(raw: RawReceiver): RawReceiver {
  return raw.kind === "ready" ? UNKNOWN : raw;
}

/** The callee written out for names and rationales: `repo.save`, `this.repo.save`, `foo().bar`. */
function renderReceiver(node: TreeNodeLike | null): string {
  const parts: string[] = [];
  let current: TreeNodeLike | null = node;
  for (let step = 0; step < MAX_TEXT_LINKS; step += 1) {
    if (current === null) return parts.reverse().join(".");
    if (current.type === "identifier" || current.type === "this" || current.type === "super") {
      parts.push(compactText(current) ?? "...");
      return parts.reverse().join(".");
    }
    if (current.type === "field_access") {
      const field: TreeNodeLike | null = current.childForFieldName("field");
      parts.push(field === null ? "..." : (compactText(field) ?? "..."));
      current = current.childForFieldName("object");
    } else if (current.type === "method_invocation") {
      const name: TreeNodeLike | null = current.childForFieldName("name");
      parts.push(`${name === null ? "..." : (compactText(name) ?? "...")}()`);
      current = current.childForFieldName("object");
    } else {
      break;
    }
  }
  parts.push("...");
  return parts.reverse().join(".");
}

function pending(state: JavaState, body: BodyScope, site: Omit<CallSite, "receiver">, raw: RawReceiver, at: number): void {
  // Inside an anonymous class body the call belongs to the enclosing method, but the names (and `this`)
  // are first those of the anonymous object and its supertypes, which the request may not declare.
  // A call in a part the parser could not read may sit in a declaration that is missing or misplaced: the resolver caps it whatever else applies.
  const scope = state.anonymousDepth > 0 ? ("anonymous" as const) : undefined;
  state.calls.push({ site: { ...site, at, ...(scope === undefined ? {} : { memberScope: scope, anonymousSupers: anonymousSupersOf(state.anonymousSupers) }), ...(state.damaged.length > 0 ? { damaged: true as const } : {}) }, raw, body });
}

/** Records the call under `cursor` when it is inside a method or constructor body. */
export function enterCall(state: JavaState, cursor: TreeCursorLike): void {
  const body = state.currentBody;
  if (body === undefined) return;
  const node = cursor.currentNode;
  const line = node.startPosition.row + 1;
  const endLine = node.endPosition.row + 1;
  switch (cursor.nodeType) {
    case "method_invocation": {
      const nameNode = node.childForFieldName("name");
      const name = nameNode === null ? undefined : compactText(nameNode);
      if (name === undefined) return;
      const object = node.childForFieldName("object");
      const qualified = qualifiedSuperOf(node, object);
      const text = object === null ? name : `${renderReceiver(object)}${qualified === undefined ? "" : ".super"}.${name}`;
      pending(state, body, { caller: body.caller, form: "call", name, arity: argumentCount(cursor), text, line, endLine }, qualified ?? classifyReceiver(object), node.startIndex);
      return;
    }
    case "object_creation_expression": {
      const name = typeNameOf(node.childForFieldName("type"));
      if (name === undefined) return;
      // `primary.new Inner()`: the name is a member type of the type of the primary (JLS 15.9.1), never read in the scope around the expression. The qualifier is kept
      // as the receiver of the construct, so the resolver reads the type from it; a qualifier that is not a variable of a declared type stands for no type.
      const qualifier = qualifierOf(node);
      const raw = qualifier === null ? NONE : qualifier.type === "this" ? thisCreation(state, body) : qualifiedCreation(classifyReceiver(qualifier));
      const text = qualifier === null ? name : `${renderReceiver(qualifier)}.new ${name}`;
      pending(state, body, { caller: body.caller, form: "construct", name, arity: argumentCount(cursor), text, line, endLine }, raw, node.startIndex);
      return;
    }
    default: {
      // explicit_constructor_invocation: `this(...)` or `super(...)`.
      const keyword = node.childForFieldName("constructor")?.type;
      if (keyword !== "this" && keyword !== "super") return;
      const raw = keyword === "this" ? SELF : SUPER;
      pending(state, body, { caller: body.caller, form: "construct", name: keyword, arity: argumentCount(cursor), text: keyword, line, endLine }, raw, node.startIndex);
    }
  }
}

/** What a variable name stands for in a body: its class type, no type, or nothing declared. */
function lookupVariable(body: BodyScope, name: string): { readonly declared: boolean; readonly typeName?: string } {
  if (body.variables.has(name)) {
    const typeName = body.variables.get(name);
    return typeName === undefined ? { declared: true } : { declared: true, typeName };
  }
  for (const scope of body.chain) {
    if (!scope.fields.has(name)) continue;
    const typeName = scope.fields.get(name);
    return typeName === undefined ? { declared: true } : { declared: true, typeName };
  }
  // A local or anonymous class reads the variables of the bodies around it (JLS 6.3, 8.1.3); a variable is chosen over a type of the same name (JLS 6.4.2, 6.5.2).
  for (const variables of body.captured) {
    if (!variables.has(name)) continue;
    const typeName = variables.get(name);
    return typeName === undefined ? { declared: true } : { declared: true, typeName };
  }
  return { declared: false };
}

function typedOrUnknown(typeName: string | undefined): CallReceiver {
  return typeName === undefined ? { kind: "unknown" } : { kind: "typed", typeName };
}

function settle(raw: RawReceiver, body: BodyScope, anonymous: boolean): CallReceiver {
  switch (raw.kind) {
    case "ready":
      return raw.receiver;
    case "variable": {
      const found = lookupVariable(body, raw.name);
      return found.declared ? typedOrUnknown(found.typeName) : { kind: "type", typeName: raw.name };
    }
    case "thisField": {
      // `this` is the innermost type; its inherited fields are not looked up. In an anonymous body it is the anonymous object.
      if (anonymous) return { kind: "unknown" };
      const own = body.chain[0];
      return own?.fields.has(raw.name) === true ? typedOrUnknown(own.fields.get(raw.name)) : { kind: "unknown" };
    }
    case "qualified":
      return lookupVariable(body, raw.root).declared ? { kind: "unknown" } : { kind: "type", typeName: raw.text };
  }
}

/** The call sites of the file with their receivers settled. */
export function settleCalls(calls: readonly PendingCall[]): CallSite[] {
  return calls.map((call) => {
    const receiver = settle(call.raw, call.body, call.site.memberScope === "anonymous");
    // The qualifier of a creation is an expression: a name that no variable declares stands for no type.
    return { ...call.site, receiver: call.site.form === "construct" && call.raw.kind !== "ready" && receiver.kind === "type" ? UNKNOWN_RECEIVER : receiver };
  });
}
