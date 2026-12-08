/**
 * The handler of a Laravel route: what the second argument of `Route::get` names. Read as `Router::convertToControllerAction` and `RouteAction::parse` read it:
 * - a closure or an arrow function is an inline handler (the route has no handler);
 * - `X::class` is the invokable class `X` (`X@__invoke`), `[X::class, 'm']` and `['App\X', 'm']` are `X@m`, and neither is changed by the group;
 * - a string `'X@m'` is the class `X` (absolute, whatever namespace the routes file has) and the method `m`; a string without `@` is a class name (invokable) or, in a
 *   `Route::controller(C::class)->group(...)`, the method of the controller of the group; the namespace of the group is put in front of a string class that does not start with it
 *   (`prependGroupNamespace`: a string that starts with a backslash, or with the namespace itself, is kept).
 * A handler written in any other form (a variable, a call, a constant, a name that is unqualified under a group namespace) is not read: the route is not emitted.
 */
import { boundedName } from "../names.js";
import { codeChild, codeChildCount } from "../extras.js";
import type { RouteHandler, TreeNodeLike } from "../types.js";
import { classConstant } from "./route-args.js";
import type { PhpState } from "./state.js";
import { literalString } from "./syntax.js";

export type HandlerResult =
  | { readonly kind: "none" }
  | {
      readonly kind: "handler";
      readonly handler: RouteHandler;
      /** For a string handler: the class as written (after the controller of a group was put in front), before the namespace of the groups is put in front of it. */
      readonly uses?: string;
    }
  | { readonly kind: "unsupported" };

/** What the groups around a route give its handler. */
export interface HandlerScope {
  readonly controller: string | undefined;
  readonly namespace: string | undefined;
  /** True when the controller or the namespace of an enclosing group is not a literal: a string handler cannot be placed. */
  readonly unknown: boolean;
}

const UNSUPPORTED: HandlerResult = { kind: "unsupported" };

/** An absolute class name for the router: the namespace of the routes file plays no part in the class of a string handler. */
function absolute(name: string): string {
  return name.startsWith("\\") ? name : `\\${name}`;
}

function member(typeName: string, method: string): HandlerResult {
  return { kind: "handler", handler: { kind: "member", typeName: absolute(typeName), member: boundedName(method) } };
}

/** `Router::prependGroupNamespace`: the group namespace goes in front of a class that is not absolute and does not start with it. */
function withNamespace(uses: string, namespace: string | undefined): string {
  return namespace === undefined || uses.startsWith("\\") || uses.startsWith(namespace) ? uses : `${namespace}\\${uses}`;
}

function stringHandler(text: string, scope: HandlerScope): HandlerResult {
  if (text === "" || text.includes(" ")) return UNSUPPORTED;
  if (scope.unknown) return UNSUPPORTED;
  let uses = text;
  if (scope.controller !== undefined && !text.includes("@")) {
    // `prependGroupController`: a name that is a class stays (it is an invokable controller), any other string is a method of the controller of the group; whether a name with a
    // backslash is a class that exists is not known here, so such a name is not read.
    if (text.includes("\\")) return UNSUPPORTED;
    uses = `${scope.controller}@${text}`;
  }
  const written = uses;
  uses = withNamespace(uses, scope.namespace);
  const at = uses.indexOf("@");
  const found = at < 0 ? member(uses, "__invoke") : at === 0 || at === uses.length - 1 || uses.indexOf("@", at + 1) >= 0 ? UNSUPPORTED : member(uses.slice(0, at), uses.slice(at + 1));
  return found.kind === "handler" ? { ...found, uses: written } : found;
}

/** The handler of a string class under the namespace a loader puts in front of the namespace of the groups of the file (`Router::prependGroupNamespace`). */
export function placeStringHandler(uses: string, namespace: string | undefined): HandlerResult {
  const full = withNamespace(uses, namespace);
  const at = full.indexOf("@");
  if (at < 0) return member(full, "__invoke");
  if (at === 0 || at === full.length - 1 || full.indexOf("@", at + 1) >= 0) return UNSUPPORTED;
  return member(full.slice(0, at), full.slice(at + 1));
}

function arrayHandler(state: PhpState, node: TreeNodeLike): HandlerResult {
  if (codeChildCount(node) !== 2) return UNSUPPORTED;
  const first = codeChild(node, 0);
  const second = codeChild(node, 1);
  const owner = first !== null && codeChildCount(first) === 1 ? codeChild(first, 0) : null;
  const method = second !== null && codeChildCount(second) === 1 ? literalString(codeChild(second, 0)) : undefined;
  if (owner === null || method === undefined || method === "") return UNSUPPORTED;
  const literalOwner = literalString(owner);
  const typeName = classConstant(state, owner) ?? (literalOwner === undefined || literalOwner === "" ? undefined : literalOwner);
  return typeName === undefined ? UNSUPPORTED : member(typeName, method);
}

/** Reads the handler argument of a route call; `scope` is what the enclosing groups and the registrar give it. */
export function readHandler(state: PhpState, node: TreeNodeLike | null, scope: HandlerScope): HandlerResult {
  if (node === null) return UNSUPPORTED;
  if (node.type === "anonymous_function" || node.type === "arrow_function") return { kind: "none" };
  const invokable = classConstant(state, node);
  if (invokable !== undefined) {
    // `X::class` is a string, so a group namespace is put in front of it unless it starts with it; that route action is a class that does not exist, which is not read.
    return scope.namespace !== undefined && !invokable.startsWith(scope.namespace) ? UNSUPPORTED : member(invokable, "__invoke");
  }
  if (node.type === "array_creation_expression") return arrayHandler(state, node);
  const text = literalString(node);
  return text === undefined ? UNSUPPORTED : stringHandler(text, scope);
}
