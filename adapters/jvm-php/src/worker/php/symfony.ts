/**
 * Symfony routes declared with the `#[Route]` attribute, on a controller class (a path prefix) and on
 * its methods. The attribute is verified when an import or the full name proves it is one of
 * Symfony's `Route` classes, and heuristic when only the simple name `Route` is written. A path that
 * is not a string literal gives a warning and no route.
 *
 * What Symfony's `AttributeClassLoader` does with the attributes (7.1), and what is read here:
 * - the first `Route` attribute of the class gives the globals: the path prefix and the `methods`; a method route has the union of the verbs of the class and of the method
 *   (`array_unique(array_merge($globals['methods'], $annot->getMethods()))`), and no verb at all means every verb;
 * - the arguments of the attribute are the parameters of `Route::__construct` in this order: path, name, requirements, options, defaults, host, methods, schemes, ...; so the
 *   seventh positional argument is the list of verbs. A position that the worker does not model for another version of the class (`Annotation\Route` has a `$data` before the path) is
 *   not guessed: an attribute with seven positional arguments or more, or an unpacked argument (`...$args`), has verbs that are unknown;
 * - an abstract class is not registered (`AttributeClassLoader::load` throws for it, `AttributeFileLoader` skips it): the routes of its methods are registered for each concrete
 *   subclass, with the prefix and the verbs of that subclass. The worker does not model the subclasses, so a method of an abstract class gives no route (with a warning).
 */
import type { RouteDecl } from "../types.js";
import { hasUnreadAttributes, identify, type AttributeInfo } from "./attributes.js";
import { warn, type ClassFrame, type PhpState } from "./state.js";
import { literalString } from "./syntax.js";
import { codeChild, codeChildCount } from "../extras.js";

const ROUTE_CLASSES: readonly string[] = [
  "Symfony\\Component\\Routing\\Attribute\\Route",
  "Symfony\\Component\\Routing\\Annotation\\Route",
];
const MAX_VERBS = 16;
const VERBS_UNREAD_REASON = "the methods of the route are a constant, an expression or a list that was not read completely, so the verb of the route is not known";

function routeAttributes(state: PhpState, attributes: readonly AttributeInfo[]): Array<{ attribute: AttributeInfo; classification: "verified" | "heuristic" }> {
  const found: Array<{ attribute: AttributeInfo; classification: "verified" | "heuristic" }> = [];
  for (const attribute of attributes) {
    const classification = identify(state, attribute.written, ROUTE_CLASSES);
    if (classification !== undefined) found.push({ attribute, classification });
  }
  return found;
}

/** The path of a `Route` attribute: `path:` or the first argument without a label. `""` when it has none, `null` when it is not a literal. */
function pathOf(state: PhpState, attribute: AttributeInfo): string | null {
  const arg = attribute.args.find((candidate) => candidate.label === "path") ?? attribute.args.find((candidate) => candidate.label === undefined);
  // An argument that is not among those read may be the path.
  if (arg === undefined && attribute.argsCut === true) {
    warn(state, `line ${attribute.line}: the route has more arguments than are read, so its path is not known; the route was skipped`);
    return null;
  }
  if (arg === undefined) return "";
  const value = literalString(arg.value);
  if (value === undefined) {
    warn(state, `line ${attribute.line}: route path is not a string literal; the route was skipped`);
    return null;
  }
  return value;
}

/** The verbs that an attribute lists, and whether they were read: an attribute that lists none restricts nothing. */
export interface VerbList {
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
  if (single !== undefined) return single === "" ? NO_VERBS : { verbs: [single.toUpperCase()], read: true };
  if (arg.value.type !== "array_creation_expression") return UNKNOWN_VERBS;
  const count = codeChildCount(arg.value);
  if (count > MAX_VERBS) return UNKNOWN_VERBS;
  const verbs: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const element = codeChild(arg.value, index);
    const literal = element !== null && codeChildCount(element) === 1 ? literalString(codeChild(element, 0)) : undefined;
    if (literal === undefined) return UNKNOWN_VERBS;
    verbs.push(literal.toUpperCase());
  }
  // An empty list restricts nothing (Symfony: `methods: []` matches every verb), which is what no `methods` argument says.
  return { verbs: [...new Set(verbs)].sort(), read: true };
}

/** The verbs of a method route: the union of the ones of its class and its own; none at all is `ANY`. */
function mergedVerbs(own: VerbList, global: VerbList): { readonly verbs: readonly string[]; readonly read: boolean } {
  const read = own.read && global.read;
  const union = [...new Set([...global.verbs, ...own.verbs])].sort();
  return { verbs: read && union.length > 0 ? union : ["ANY"], read };
}

/** What the first `Route` attribute of a controller class gives its methods: the path prefix (`""` without one, `null` when its path is not a literal) and the verbs. */
export interface ClassRoute {
  readonly prefix: string | null;
  readonly verbs: VerbList;
}

/** The `#[Route('/prefix', methods: [...])]` of a controller class. */
export function symfonyClassRoute(state: PhpState, attributes: readonly AttributeInfo[]): ClassRoute {
  const first = routeAttributes(state, attributes)[0];
  // Symfony takes the first `Route` attribute of the class: one that was read is the first, but a class whose attribute list was cut may have its `Route` past the cap.
  if (first === undefined && hasUnreadAttributes(attributes)) {
    warn(state, "the attributes of a class were not read completely, so its Symfony routes were not emitted");
    return { prefix: null, verbs: UNKNOWN_VERBS };
  }
  return first === undefined ? { prefix: "", verbs: NO_VERBS } : { prefix: pathOf(state, first.attribute), verbs: verbsOf(first.attribute) };
}

/** Routes of one method. */
export function symfonyMethodRoutes(state: PhpState, frame: ClassFrame, attributes: readonly AttributeInfo[], methodName: string): void {
  if (attributes.length === 0 || frame.routePrefix === null) return;
  const found = routeAttributes(state, attributes);
  if (found.length === 0) return;
  // Symfony registers no route for an abstract class: each concrete subclass registers the routes of the methods it inherits, with its own prefix and verbs.
  if (frame.isAbstract === true) {
    warn(state, `the method ${methodName} of an abstract class has a Route attribute; Symfony registers its routes for the concrete subclasses, so no route was emitted`);
    return;
  }
  for (const { attribute, classification } of found) {
    const path = pathOf(state, attribute);
    if (path === null) continue;
    const { verbs, read } = mergedVerbs(verbsOf(attribute), frame.routeVerbs ?? NO_VERBS);
    for (const verb of verbs) {
      const route: RouteDecl = {
        verb,
        path: `${frame.routePrefix}${path}`,
        handler: { kind: "symbol", qualifiedName: methodName },
        framework: "symfony",
        classification: read ? classification : "heuristic",
        ...(read ? {} : { doubt: VERBS_UNREAD_REASON }),
        line: attribute.line,
        endLine: attribute.endLine,
      };
      state.routes.push(route);
    }
  }
}
