/**
 * What one PHP file says about the loading of routes files, read for `loader-finish.ts`. A routes file does not know its own prefix: `Route::prefix('admin')->group(base_path('routes/admin.php'))`,
 * `withRouting(api: ...)` of `bootstrap/app.php`, the `routes()` closure of a service provider and `require __DIR__.'/auth.php'` all give it one, and the file that does so is another file
 * of the request. The outline of one file cannot see the others, so the reader keeps its routes in the form that can be placed again (`RouteExtras`) and the loads it finds (`LoadSite`) on
 * the outline of the file (`OutlineFile.routeLoads`); the step that runs after every file is read (`finishRoutes`) joins them.
 */
import path from "node:path";
import { codeChild } from "../extras.js";
import type { LoadTarget, TreeNodeLike } from "../types.js";
import { ROOT_MARK } from "./syntax.js";

/** Why a route under a condition is not sure: it exists when the condition holds. */
export const CONDITIONAL_REASON = "the route is registered under a condition, in a loop, or after code that may return or throw, so it may not exist";

/** A file of a `routes` directory (`routes/web.php`, `routes/api.php`, `routes/auth.php`): the files that Laravel gives their prefix from the code that loads them. */
export function isRoutesDirFile(filePath: string): boolean {
  return /(?:^|\/)routes\/[^/]+\.php$/u.test(filePath);
}

/** The stock web routes file. */
export function isWebRoutesFile(filePath: string): boolean {
  return /(?:^|\/)routes\/web\.php$/u.test(filePath);
}

export type { LoadSite, LoadTarget, RouteExtras, RouteLoadFacts } from "../types.js";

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
