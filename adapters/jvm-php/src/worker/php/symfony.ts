/**
 * Symfony routes declared with the `#[Route]` attribute, on a controller class (a path prefix) and on its methods, as the routing component's file loader reads them
 * (`AttributeFileLoader`, `AttributeClassLoader`; symfony/routing 6.4, 7.4 and 8.2). The attribute is verified when an import or the full name proves it is Symfony's `Route`
 * class, and heuristic when only the simple name `Route` is written under an import the reader could not read. A path that is not a string literal gives a warning and no route.
 *
 * What the loaders do, and what is read here:
 * - the file loader takes the first class declared in the file (`findClass`), and no other; an abstract first class is not loaded at all. A later class of the file has no routes;
 * - the first `Route` attribute of the class gives the globals: the path prefix and the `methods`; a method route has the union of the verbs of the class and of the method, and no
 *   verb at all means every verb. The verbs are upper-cased as PHP's `strtoupper` does (ASCII letters only);
 * - the path of a route is the prefix and the path written together, then `Route::setPath` takes the inline requirements, defaults and (7.1 and later) the object mapping out of
 *   every `{name...}` and writes the path with one leading slash. The mapping `{slug:post}` is kept by 6.4 and removed by 7.1 and later, so such a path is `heuristic`;
 * - a path may be an array of locale and path: one route per locale; a class prefix and a method path combine by locale when both are arrays (a locale on one side only is an error:
 *   no routes), and the prefix of a class applies to every locale of a method path;
 * - when the class has no route on any method and declares `__invoke`, each class-level `Route` is the route of `__invoke`, without the class prefix and verbs of the globals;
 * - the arguments of the attribute are the parameters of `Route::__construct` in this order: path, name, requirements, options, defaults, host, methods, schemes, ...; so the
 *   seventh positional argument is the list of verbs. A position that the worker does not model for another version of the class is not guessed: an attribute with seven positional
 *   arguments or more, or an unpacked argument (`...$args`), has verbs that are unknown. An `env:` argument limits the route to some kernel environments: the route is `heuristic`;
 * - `Annotation\Route` (6.4 and 7.x) is not a route in 8.x, so a route written with it is `heuristic`.
 * The routes of a method that a class inherits from a parent or a trait are the routes of the class that inherits it, which one file cannot show: not emitted, and listed in
 * `unsupportedConstructs`.
 */
import { codeChild, codeChildCount } from "../extras.js";
import type { RouteDecl, TreeCursorLike, TreeNodeLike } from "../types.js";
import { hasUnreadAttributes, identify, isOneOf, resolveWritten, type AttributeInfo } from "./attributes.js";
import { warn, type ClassFrame, type PhpState } from "./state.js";
import { asciiUpper, compact, eachChild, literalString } from "./syntax.js";

const ROUTE_ATTRIBUTE = "Symfony\\Component\\Routing\\Attribute\\Route";
const ANNOTATION_ROUTE = "Symfony\\Component\\Routing\\Annotation\\Route";
const ROUTE_CLASSES: readonly string[] = [ROUTE_ATTRIBUTE, ANNOTATION_ROUTE];
const MAX_VERBS = 16;
const MAX_LOCALES = 32;
const VERBS_UNREAD_REASON = "the methods of the route are a constant, an expression or a list that was not read completely, so the verb of the route is not known";
const ANNOTATION_REASON = "the route is written with Symfony\\Component\\Routing\\Annotation\\Route, which exists in Symfony 6.4 and 7 only";
const MAPPING_REASON = "the path has an object mapping ({name:property}), which Symfony 7.1 and later takes out of the path and 6.4 keeps";
const ENV_REASON = "the route has an env argument, so it exists only in some kernel environments";
const INHERITANCE_REASON = "the parent class or the traits of the class may add routes or an __invoke of their own, which is not read";

/** One Route attribute that was identified, with how sure the identification is. */
export interface RouteAttr {
  readonly attribute: AttributeInfo;
  readonly classification: "verified" | "heuristic";
  /** True for `Annotation\Route`, which Symfony 8 no longer has. */
  readonly old: boolean;
}

function routeAttributes(state: PhpState, attributes: readonly AttributeInfo[]): RouteAttr[] {
  const found: RouteAttr[] = [];
  for (const attribute of attributes) {
    const classification = identify(state, attribute.written, ROUTE_CLASSES);
    if (classification === undefined) continue;
    const resolved = resolveWritten(state, attribute.written);
    found.push({ attribute, classification, old: classification === "verified" && isOneOf(resolved.qualified, [ANNOTATION_ROUTE]) });
  }
  return found;
}

/** What a path argument holds: one string, a map of locale to path, or nothing that is read. */
type PathValue = { readonly kind: "text"; readonly text: string } | { readonly kind: "map"; readonly entries: ReadonlyArray<readonly [string, string]> } | null;

function mapOf(node: TreeNodeLike): PathValue {
  const count = codeChildCount(node);
  if (count === 0 || count > MAX_LOCALES) return null;
  const entries: Array<readonly [string, string]> = [];
  for (let at = 0; at < count; at += 1) {
    const element = codeChild(node, at);
    if (element === null || element.type !== "array_element_initializer" || codeChildCount(element) !== 2) return null;
    const keyNode = codeChild(element, 0);
    const key = literalString(keyNode) ?? (keyNode !== null && keyNode.type === "integer" ? keyNode.text : undefined);
    const value = literalString(codeChild(element, 1));
    if (key === undefined || value === undefined) return null;
    entries.push([key, value]);
  }
  // A key written twice keeps its last value, as an array does.
  return { kind: "map", entries: [...new Map(entries)] };
}

/** The path of a `Route` attribute: `path:` or the first argument without a label. `""` when it has none, `null` when it is not read. */
function pathOf(state: PhpState, attribute: AttributeInfo): PathValue {
  const arg = attribute.args.find((candidate) => candidate.label === "path") ?? attribute.args.find((candidate) => candidate.label === undefined);
  // An argument that is not among those read may be the path.
  if (arg === undefined && attribute.argsCut === true) {
    warn(state, `line ${attribute.line}: the route has more arguments than are read, so its path is not known; the route was skipped`);
    return null;
  }
  if (arg === undefined) return { kind: "text", text: "" };
  const value = literalString(arg.value);
  if (value !== undefined) return { kind: "text", text: value };
  const map = arg.value.type === "array_creation_expression" ? mapOf(arg.value) : null;
  if (map === null) warn(state, `line ${attribute.line}: route path is not a string literal or a list of them; the route was skipped`);
  return map;
}

/** The verbs that an attribute lists, and whether they were read: an attribute that lists none restricts nothing. */
interface VerbList {
  readonly verbs: readonly string[];
  readonly read: boolean;
}

const NO_VERBS: VerbList = { verbs: [], read: true };
const UNKNOWN_VERBS: VerbList = { verbs: [], read: false };

/** Positional arguments of `Route::__construct` before `methods`: path, name, requirements, options, defaults, host. */
const POSITIONAL_BEFORE_METHODS = 6;

/**
 * HTTP verbs of `methods: ['GET', 'POST']` or of the single string form `methods: 'POST'` (the attribute takes `array|string`). A route without a `methods` argument lists none, and
 * takes any verb (with the verbs of its class, if it has some). A list that was not read completely is unknown (`read: false`): a constant or an element that is not a literal, a
 * spread element, more verbs than are read, or a scan window that ended before the last element; so is an attribute whose `methods` may stand in a position that is not read (seven
 * positional arguments or more, an unpacked argument, more arguments than are read). Its endpoint is still named `ANY`, and the route is capped (see `RouteDecl.doubt`), never `ANY` as
 * if the verbs were absent.
 */
function verbsOf(attribute: AttributeInfo): VerbList {
  if (attribute.args.some((candidate) => candidate.value.type === "variadic_unpacking")) return UNKNOWN_VERBS;
  const arg = attribute.args.find((candidate) => candidate.label === "methods");
  if (arg === undefined) {
    const positional = attribute.args.filter((candidate) => candidate.label === undefined).length;
    return attribute.argsCut === true || positional > POSITIONAL_BEFORE_METHODS ? UNKNOWN_VERBS : NO_VERBS;
  }
  const single = literalString(arg.value);
  if (single !== undefined) return single === "" ? NO_VERBS : { verbs: [asciiUpper(single)], read: true };
  if (arg.value.type !== "array_creation_expression") return UNKNOWN_VERBS;
  const count = codeChildCount(arg.value);
  if (count > MAX_VERBS) return UNKNOWN_VERBS;
  const verbs: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const element = codeChild(arg.value, index);
    const literal = element !== null && codeChildCount(element) === 1 ? literalString(codeChild(element, 0)) : undefined;
    if (literal === undefined) return UNKNOWN_VERBS;
    verbs.push(asciiUpper(literal));
  }
  // An empty list restricts nothing (Symfony: `methods: []` matches every verb), which is what no `methods` argument says.
  return { verbs: [...new Set(verbs)].sort(), read: true };
}

/** The verbs of a method route: the union of the ones of its class and its own; none at all is `ANY`. */
function mergedVerbs(own: VerbList, global: VerbList): VerbList {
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
function combine(prefix: PathValue, path: PathValue): string[] | undefined {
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

/** What the Symfony route loaders see of one class: the routes of its methods and, for an invokable class, of the class itself. */
export interface SymfonyClass {
  /** True when the file loader loads the class: the first class declared in its file, and not abstract. */
  readonly loaded: boolean;
  readonly abstract: boolean;
  /** The prefix and verbs of the first `Route` attribute of the class; `null` when they were not read (no route of the class is emitted). */
  readonly globals: ClassGlobals | null;
  /** The class-level Route attributes. */
  readonly routes: readonly RouteAttr[];
  /** True when a parent class (not Symfony's) or a trait may add routes and methods that the file does not show. */
  open: boolean;
  /** The qualified name of the `__invoke` method of the class, when it declares one. */
  invoke: string | undefined;
  /** The Route attributes found on methods of the class. */
  attributed: number;
}

/** The Symfony view of each class frame of the walk. */
const CLASSES = new WeakMap<ClassFrame, SymfonyClass>();

/** What the first `Route` attribute of a controller class gives its methods. */
export interface ClassGlobals {
  readonly prefix: PathValue;
  readonly verbs: VerbList;
  readonly env: boolean;
}

const NO_GLOBALS: ClassGlobals = { prefix: { kind: "text", text: "" }, verbs: NO_VERBS, env: false };

function hasEnv(attribute: AttributeInfo): boolean {
  return attribute.args.some((candidate) => candidate.label === "env");
}

/** The base class of a class declaration may add methods with routes, unless it is a class of Symfony itself. */
function baseIsOpen(state: PhpState, cursor: TreeCursorLike): boolean {
  let open = false;
  eachChild(cursor, (clause) => {
    if (clause.nodeType !== "base_clause") return;
    const name = clause.currentNode.namedChild(0);
    open = name === null || !resolveWritten(state, compact(name.text)).qualified.startsWith("Symfony\\");
    return false;
  });
  return open;
}

/**
 * The Symfony view of a class declaration the walk has just entered: whether the file loader loads it, its globals, and its class-level routes. `undefined` for anything but a class.
 * A file has one loaded class, the first `class` declared in it, and only when it is not abstract.
 */
export function symfonyEnterClass(state: PhpState, cursor: TreeCursorLike, attributes: readonly AttributeInfo[], isAbstract: boolean): SymfonyClass {
  const first = !state.classSeen;
  state.classSeen = true;
  const loaded = first && !isAbstract;
  const routes = routeAttributes(state, attributes);
  // Symfony takes the first `Route` attribute of the class: one that was read is the first, but a class whose attribute list was cut may have its `Route` past the cap.
  const cut = routes.length === 0 && hasUnreadAttributes(attributes);
  if (cut && loaded) warn(state, "the attributes of a class were not read completely, so its Symfony routes were not emitted");
  const head = routes[0];
  let globals: ClassGlobals | null = NO_GLOBALS;
  if (cut) globals = null;
  else if (head !== undefined) {
    const prefix = pathOf(state, head.attribute);
    globals = prefix === null ? null : { prefix, verbs: verbsOf(head.attribute), env: hasEnv(head.attribute) };
  }
  return { loaded, abstract: isAbstract, globals, routes, open: baseIsOpen(state, cursor), invoke: undefined, attributed: 0 };
}

function pushRoutes(state: PhpState, args: { readonly attr: RouteAttr; readonly paths: readonly string[]; readonly verbs: VerbList; readonly env: boolean; readonly handler: string; readonly inherited: boolean }): number {
  const { attr, paths, verbs, env, handler, inherited } = args;
  let count = 0;
  for (const written of paths) {
    const normalized = normalizePath(written);
    const doubt = !verbs.read ? VERBS_UNREAD_REASON : attr.old ? ANNOTATION_REASON : normalized.mapping ? MAPPING_REASON : env || hasEnv(attr.attribute) ? ENV_REASON : inherited ? INHERITANCE_REASON : undefined;
    for (const verb of verbs.verbs) {
      const route: RouteDecl = {
        verb,
        path: normalized.path,
        handler: { kind: "symbol", qualifiedName: handler },
        framework: "symfony",
        classification: doubt === undefined ? attr.classification : "heuristic",
        ...(doubt === undefined ? {} : { doubt }),
        line: attr.attribute.line,
        endLine: attr.attribute.endLine,
      };
      state.routes.push(route);
      count += 1;
    }
  }
  return count;
}

/** Remembers the Symfony view of the class frame. */
export function symfonyBindClass(frame: ClassFrame, symfony: SymfonyClass): void {
  CLASSES.set(frame, symfony);
}

/** A trait used in the class may bring methods with routes: the class is open. */
export function symfonyNoteTrait(frame: ClassFrame): void {
  const symfony = CLASSES.get(frame);
  if (symfony !== undefined) symfony.open = true;
}

/** A method of the class: `__invoke` makes the class invokable. */
export function symfonyNoteMethod(frame: ClassFrame, name: string, qualifiedName: string): void {
  const symfony = CLASSES.get(frame);
  if (symfony !== undefined && name.toLowerCase() === "__invoke") symfony.invoke = qualifiedName;
}

/** Routes of one method. */
export function symfonyMethodRoutes(state: PhpState, frame: ClassFrame, attributes: readonly AttributeInfo[], methodName: string): void {
  const symfony = CLASSES.get(frame);
  if (symfony === undefined) return;
  const found = routeAttributes(state, attributes);
  if (found.length === 0) return;
  symfony.attributed += found.length;
  if (!symfony.loaded) {
    warn(
      state,
      symfony.abstract
        ? `the method ${methodName} of an abstract class has a Route attribute; Symfony registers its routes for the concrete subclasses, so no route was emitted`
        : `the method ${methodName} is in a class that is not the first of its file; Symfony's attribute file loader reads the first class of a file only, so no route was emitted`,
    );
    return;
  }
  if (symfony.globals === null) return;
  const globals = symfony.globals;
  for (const attr of found) {
    const path = pathOf(state, attr.attribute);
    const paths = combine(globals.prefix, path);
    if (paths === undefined) {
      if (path !== null) warn(state, `line ${attr.attribute.line}: the locales of the class prefix and of the route path differ, which Symfony rejects; the route was skipped`);
      continue;
    }
    const verbs = mergedVerbs(verbsOf(attr.attribute), globals.verbs);
    pushRoutes(state, { attr, paths, verbs, env: globals.env, handler: methodName, inherited: false });
  }
}

/**
 * Called when the walk leaves a class: a class that has no route on any method and declares `__invoke` takes its class-level routes as the routes of `__invoke`, without the globals.
 * A class with a parent or traits may have routes the file does not show, so its routes are `heuristic`.
 */
export function symfonyLeaveClass(state: PhpState, frame: ClassFrame): void {
  const symfony = CLASSES.get(frame);
  if (symfony === undefined || !symfony.loaded || symfony.globals === null || symfony.invoke === undefined || symfony.attributed > 0 || symfony.routes.length === 0) return;
  for (const attr of symfony.routes) {
    const path = pathOf(state, attr.attribute);
    const paths = combine({ kind: "text", text: "" }, path);
    if (paths === undefined) continue;
    pushRoutes(state, { attr, paths, verbs: mergedVerbs(verbsOf(attr.attribute), NO_VERBS), env: false, handler: symfony.invoke, inherited: symfony.open });
  }
}
