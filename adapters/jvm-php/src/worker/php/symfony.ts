/**
 * Symfony routes declared with the `#[Route]` attribute, on a controller class (a path prefix) and on
 * its methods. The attribute is verified when an import or the full name proves it is one of
 * Symfony's `Route` classes, and heuristic when only the simple name `Route` is written. A path that
 * is not a string literal gives a warning and no route.
 */
import type { RouteDecl } from "../types.js";
import { identify, type AttributeInfo } from "./attributes.js";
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

/**
 * HTTP verbs of `methods: ['GET', 'POST']` or of the single string form `methods: 'POST'` (the attribute takes `array|string`). A route without a `methods` argument takes any verb:
 * `ANY`, which is read (`read: true`). A list that was not read completely is unknown (`read: false`): a constant or an element that is not a literal, a spread element, more verbs
 * than are read, or a scan window that ended before the last element. Its endpoint is still named `ANY`, and the route is capped (see `RouteDecl.doubt`), never `ANY` as if
 * the verbs were absent.
 */
function verbsOf(attribute: AttributeInfo): { readonly verbs: string[]; readonly read: boolean } {
  const arg = attribute.args.find((candidate) => candidate.label === "methods");
  const unknown = { verbs: ["ANY"], read: false };
  if (arg === undefined) return attribute.argsCut === true ? unknown : { verbs: ["ANY"], read: true };
  const single = literalString(arg.value);
  if (single !== undefined) return single === "" ? { verbs: ["ANY"], read: true } : { verbs: [single.toUpperCase()], read: true };
  if (arg.value.type !== "array_creation_expression") return unknown;
  const count = codeChildCount(arg.value);
  if (count > MAX_VERBS) return unknown;
  const verbs: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const element = codeChild(arg.value, index);
    const literal = element !== null && codeChildCount(element) === 1 ? literalString(codeChild(element, 0)) : undefined;
    if (literal === undefined) return unknown;
    verbs.push(literal.toUpperCase());
  }
  // An empty list restricts nothing (Symfony: `methods: []` matches every verb), which is what no `methods` argument says.
  return verbs.length === 0 ? { verbs: ["ANY"], read: true } : { verbs: [...new Set(verbs)].sort(), read: true };
}

/** The `#[Route('/prefix')]` of a controller class: `""` without one, `null` when its path is not a literal. */
export function symfonyClassPrefix(state: PhpState, attributes: readonly AttributeInfo[]): string | null {
  const first = routeAttributes(state, attributes)[0];
  return first === undefined ? "" : pathOf(state, first.attribute);
}

/** Routes of one method. */
export function symfonyMethodRoutes(state: PhpState, frame: ClassFrame, attributes: readonly AttributeInfo[], methodName: string): void {
  if (attributes.length === 0 || frame.routePrefix === null) return;
  for (const { attribute, classification } of routeAttributes(state, attributes)) {
    const path = pathOf(state, attribute);
    if (path === null) continue;
    const { verbs, read } = verbsOf(attribute);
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
