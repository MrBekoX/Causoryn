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
  if (arg === undefined) return "";
  const value = literalString(arg.value);
  if (value === undefined) {
    warn(state, `line ${attribute.line}: route path is not a string literal; the route was skipped`);
    return null;
  }
  return value;
}

/**
 * HTTP verbs of `methods: ['GET', 'POST']` or of the single string form `methods: 'POST'` (the
 * attribute takes `array|string`); `ANY` when the argument is missing or not made of literals.
 */
function verbsOf(attribute: AttributeInfo): string[] {
  const arg = attribute.args.find((candidate) => candidate.label === "methods");
  if (arg === undefined) return ["ANY"];
  const single = literalString(arg.value);
  if (single !== undefined) return single === "" ? ["ANY"] : [single.toUpperCase()];
  if (arg.value.type !== "array_creation_expression") return ["ANY"];
  const verbs: string[] = [];
  for (let index = 0; index < MAX_VERBS; index += 1) {
    const element = codeChild(arg.value, index);
    if (element === null) break;
    const literal = codeChildCount(element) === 1 ? literalString(codeChild(element, 0)) : undefined;
    if (literal === undefined) return ["ANY"];
    verbs.push(literal.toUpperCase());
  }
  return verbs.length === 0 ? ["ANY"] : [...new Set(verbs)].sort();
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
    for (const verb of verbsOf(attribute)) {
      const route: RouteDecl = {
        verb,
        path: `${frame.routePrefix}${path}`,
        handler: { kind: "symbol", qualifiedName: methodName },
        framework: "symfony",
        classification,
        line: attribute.line,
        endLine: attribute.endLine,
      };
      state.routes.push(route);
    }
  }
}
