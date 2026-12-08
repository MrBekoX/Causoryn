/**
 * What one PHP file says about the loading of routes files, kept for `loader-finish.ts`. A routes file does not know its own prefix: `Route::prefix('admin')->group(base_path('routes/admin.php'))`,
 * `withRouting(api: ...)` of `bootstrap/app.php`, the `routes()` closure of a service provider and `require __DIR__.'/auth.php'` all give it one, and the file that does so is another file
 * of the request. The outline of one file cannot see the others, so the reader keeps its routes in the form that can be placed again (`RouteExtras`) and the loads it finds (`LoadSite`), by
 * the path and the hash of the file; the step that runs after every file is read (`finishRoutes`) joins them.
 */
import path from "node:path";
import { codeChild } from "../extras.js";
import type { RouteDecl, TreeNodeLike } from "../types.js";
import { ROOT_MARK } from "./syntax.js";

/** Why a route under a condition is not sure: it exists when the condition holds. */
export const CONDITIONAL_REASON = "the route is registered under a condition or in a loop, so it may not exist";

/** A file of a `routes` directory (`routes/web.php`, `routes/api.php`, `routes/auth.php`): the files that Laravel gives their prefix from the code that loads them. */
export function isRoutesDirFile(filePath: string): boolean {
  return /(?:^|\/)routes\/[^/]+\.php$/u.test(filePath);
}

/** The stock web routes file. */
export function isWebRoutesFile(filePath: string): boolean {
  return /(?:^|\/)routes\/web\.php$/u.test(filePath);
}

/** A route of the file in the form that a loader can place under its own prefix and namespace. */
export interface RouteExtras {
  readonly route: RouteDecl;
  /** The class of a string handler as the route call wrote it (`'UserController@index'` after the controller of a group was put in front); absent for any other handler. */
  readonly uses?: string;
  /** The namespace the groups of the file give a string handler, and whether it was written absolute (a loader's namespace does not go in front of it). */
  readonly namespace?: string;
  readonly namespaceAbsolute: boolean;
  /** True when the route is registered under a domain: a later route of the same verb and path may be another route. */
  readonly domain: boolean;
}

/** Where a loaded file is: relative to the project root (`base_path`), to the workspace (`__DIR__`), or a path written without a base (tried against both). */
export interface LoadTarget {
  readonly base: "root" | "workspace" | "literal";
  readonly path: string;
}

/** One place that loads a routes file, with what the code around it gives the routes of that file. */
export interface LoadSite {
  /** `undefined` when the path is an expression that is not read. */
  readonly target: LoadTarget | undefined;
  readonly line: number;
  /** True when the place runs on its own (`bootstrap/app.php`, a provider, the `routes()` closure): the loaded file then has this context alone. */
  readonly root: boolean;
  /** The prefix of the groups around the place and of the call itself, as `joinPath` gives it. */
  readonly prefix: string;
  readonly namespace?: string;
  readonly namespaceAbsolute: boolean;
  /** True when a controller or a namespace around the place was not read: a string handler of the loaded file cannot be placed. */
  readonly handlerUnknown: boolean;
  /** Why the load may not happen (a condition around it). */
  readonly doubt?: string;
  /** False when the facade or the router of the call was not proven, or the place is under a condition. */
  readonly verified: boolean;
}

/** The facts of one file for the step that joins the files. */
export interface FileFacts {
  readonly hash: string;
  readonly extras: readonly RouteExtras[];
  readonly loads: readonly LoadSite[];
  /** True when the file holds code that loads routes files. */
  readonly loader: boolean;
  /** True when a part of the file was not read (a read was cut, or the walk skipped a subtree): the analyzer keeps no route of it that rests on the loader. */
  readonly unreadable: boolean;
}

/** Most files that are kept between the outline of a file and the end of its request (a request holds at most a few thousand files). */
const MAX_KEPT = 20_000;

const KEPT = new Map<string, FileFacts>();

/** Keeps the facts of a file until `takeFacts` reads them; the entry of an earlier request for the same path is replaced. */
export function keepFacts(filePath: string, facts: FileFacts): void {
  if (KEPT.size >= MAX_KEPT) KEPT.clear();
  KEPT.set(filePath, facts);
}

/** The facts kept for a file when its content is the one that was read; they are removed. */
export function takeFacts(filePath: string, hash: string): FileFacts | undefined {
  const facts = KEPT.get(filePath);
  KEPT.delete(filePath);
  return facts?.hash === hash ? facts : undefined;
}

/** A workspace-relative POSIX path without `.` and `..` segments, or `undefined` for an absolute path or one that leaves the base. */
export function cleanPath(value: string): string | undefined {
  if (value === "" || value.startsWith("/") || /^[A-Za-z]:/u.test(value) || value.includes("\\")) return undefined;
  const normalized = path.posix.normalize(value);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) return undefined;
  return normalized.replace(/\/$/u, "");
}

/** True when the leftmost operand of a concatenation is a string: the path is then written without a base. */
function startsWithString(node: TreeNodeLike): boolean {
  let current: TreeNodeLike | null = node;
  for (let hops = 0; current !== null && hops < 40; hops += 1) {
    if (current.type === "binary_expression") current = current.childForFieldName("left");
    else if (current.type === "parenthesized_expression") current = codeChild(current, 0);
    else return current.type === "string" || current.type === "encapsed_string";
  }
  return false;
}

/** True for the forms of a path that `pathValue` reads: a string, `__DIR__`, `base_path(...)`, `dirname(...)` and the concatenations of them. */
export function isPathExpression(node: TreeNodeLike): boolean {
  switch (node.type) {
    case "string":
    case "encapsed_string":
    case "binary_expression":
    case "parenthesized_expression":
      return true;
    case "name":
      return node.text === "__DIR__" || node.text === "__FILE__";
    case "function_call_expression": {
      const callee = node.childForFieldName("function")?.text.replace(/^\\/u, "");
      return callee === "base_path" || callee === "dirname";
    }
    default:
      return false;
  }
}

/** The target a path value stands for (`pathValue` of the expression), or `undefined` when the value leaves its base or is absolute. */
export function targetOf(value: string, node: TreeNodeLike): LoadTarget | undefined {
  if (value.startsWith(ROOT_MARK)) {
    const cleaned = cleanPath(value.slice(ROOT_MARK.length));
    return cleaned === undefined ? undefined : { base: "root", path: cleaned };
  }
  const cleaned = cleanPath(value);
  if (cleaned === undefined) return undefined;
  return { base: startsWithString(node) ? "literal" : "workspace", path: cleaned };
}
