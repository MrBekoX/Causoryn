/**
 * The paths and the verbs of Symfony routes, as the routing component puts them together (symfony/routing 6.4, 7.4 and 8.2): the pure part of the attribute loader, shared by the reader
 * of one file (`php/symfony.ts`, the routes a class declares) and by the step that gives a class the routes of its parents and traits (`common/php-inherited.ts`).
 * - a route has the verbs of its class and its own together, and none at all means every verb;
 * - the path is the prefix of the class and the path of the method written together, then `Route::setPath` takes the inline requirements, defaults and (7.1 and later) the object
 *   mapping out of every `{name...}` and writes the path with one leading slash. The mapping `{slug:post}` is kept by 6.4 and removed by 7.1 and later, so such a path is `heuristic`;
 * - a path may be an array of locale and path: one route per locale; a class prefix and a method path combine by locale when both are arrays (a locale on one side only is an error:
 *   no routes), and the prefix of a class applies to every locale of a method path.
 */
import type { PathValue, VerbList } from "../types.js";

export type { PathValue, VerbList };

export const NO_VERBS: VerbList = { verbs: [], read: true };
export const UNKNOWN_VERBS: VerbList = { verbs: [], read: false };

/** The verbs of a method route: the union of the ones of its class and its own; none at all is `ANY`. */
export function mergedVerbs(own: VerbList, global: VerbList): VerbList {
  const read = own.read && global.read;
  const union = [...new Set([...global.verbs, ...own.verbs])].sort();
  return { verbs: read && union.length > 0 ? union : ["ANY"], read };
}

/** The characters PHP's `trim` removes by default. */
const PHP_TRIM = /^[ \t\n\r\0\u000b]+|[ \t\n\r\0\u000b]+$/gu;
/** `Route::extractInlineDefaultsAndRequirements` of symfony/routing 6.4: `{name<requirement>?default}` becomes `{name}`. */
const INLINE_64 = /\{(!?)([\w\u0080-￿]+)(<.*?>)?(\?[^}]*)?\}/gu;
/** The same of 7.1 and later, which also takes `:property` out. */
const INLINE_71 = /\{(!?)([\w\u0080-￿]+)(?::([\w\u0080-￿]+))?(<.*?>)?(\?[^}]*)?\}/gu;

function setPath(pattern: string, expression: RegExp): string {
  const inline = pattern.includes("{") ? pattern.replace(expression, (_whole, bang: string, name: string) => `{${bang}${name}}`) : pattern;
  return `/${inline.replace(PHP_TRIM, "").replace(/^\/+/u, "")}`;
}

/** The path `Route::setPath` stores, in symfony/routing 7.1 and later, and whether 6.4 stores another one. */
export function normalizePath(pattern: string): { readonly path: string; readonly mapping: boolean } {
  const path = setPath(pattern, INLINE_71);
  return { path, mapping: setPath(pattern, INLINE_64) !== path };
}

/** The paths of a route: the prefix of the class and the path of the method put together (by locale when either is a list); `undefined` when a locale is on one side only. */
export function combine(prefix: PathValue, path: PathValue): string[] | undefined {
  if (prefix === null || path === null) return undefined;
  if (prefix.kind === "text" && path.kind === "text") return [prefix.text + path.text];
  if (prefix.kind === "text" && path.kind === "map") return path.entries.map(([, text]) => prefix.text + text);
  if (prefix.kind === "map" && path.kind === "text") return prefix.entries.map(([, text]) => text + path.text);
  if (prefix.kind !== "map" || path.kind !== "map") return undefined;
  const own = new Map(path.entries);
  const outer = new Map(prefix.entries);
  if ([...outer.keys()].some((locale) => !own.has(locale)) || [...own.keys()].some((locale) => !outer.has(locale))) return undefined;
  return path.entries.map(([locale, text]) => `${outer.get(locale) as string}${text}`);
}

/** Why a route is `heuristic` (one fixed reason each); the reader of a file and the step that inherits use the same texts. */
export const VERBS_UNREAD_REASON = "the methods of the route are a constant, an expression or a list that was not read completely, so the verb of the route is not known";
export const ANNOTATION_REASON = "the route is written with Symfony\\Component\\Routing\\Annotation\\Route, which exists in Symfony 6.4 and 7 only";
export const MAPPING_REASON = "the path has an object mapping ({name:property}), which Symfony 7.1 and later takes out of the path and 6.4 keeps";
export const ENV_REASON = "the route has an env argument, so it exists only in some kernel environments";
export const SRC_ELSEWHERE_REASON =
  "the class is under src/ but not under src/Controller, which is the one directory that the stock routing config (config/routes.yaml) of every supported Symfony version loads; the routing config of the project decides whether this class is loaded";
export const OUTSIDE_SRC_REASON =
  "the class is not under src/Controller of the workspace root, which is the one directory that the stock routing config (config/routes.yaml) loads; the routing config of the project decides whether this class is loaded";
export const PHP_CONFIG_REASON = "the request holds a PHP routing config (config/routes.php), whose imports are not read, so the project's routing config may not load this class";

/** A PHP routing config of a Symfony project: `config/routes.php` or a PHP file of `config/routes/`. Its imports decide which classes are loaded, and they are not read. */
export function isPhpRoutingConfig(path: string): boolean {
  return /(?:^|\/)config\/routes(?:\.php|\/.*\.php)$/u.test(path);
}

/**
 * Why the routes of a class in the file at `path` are not sure, from where the file is: the stock routing config of Symfony 6.4, 7.4 and 8 (`config/routes.yaml`, which the request does
 * not show: it holds PHP files only) loads `src/Controller/` and nothing else that is certain (7.4 and later also load the tagged services of the project, 6.4 does not). `undefined` for a
 * file under `src/Controller/` of the workspace root.
 */
export function locationDoubt(path: string): string | undefined {
  if (path.startsWith("src/Controller/")) return undefined;
  return path.startsWith("src/") ? SRC_ELSEWHERE_REASON : OUTSIDE_SRC_REASON;
}

/** The reason that makes a route `heuristic`, or `undefined` when nothing does (the first that applies; the reasons are those of the reader of a file). */
export function routeDoubt(args: { readonly verbs: VerbList; readonly old: boolean; readonly mapping: boolean; readonly env: boolean; readonly location?: string | undefined }): string | undefined {
  if (!args.verbs.read) return VERBS_UNREAD_REASON;
  if (args.old) return ANNOTATION_REASON;
  if (args.mapping) return MAPPING_REASON;
  if (args.env) return ENV_REASON;
  return args.location;
}

