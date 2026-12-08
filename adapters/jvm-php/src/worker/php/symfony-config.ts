/**
 * The routing config of a Symfony project decides which classes the attribute loaders read, and the request holds PHP files only: `config/routes.yaml` is never visible. A PHP routing
 * config (`config/routes.php`, a PHP file of `config/routes/`) may be in the request, and its imports are not read here, so when one is present no class of the request is sure to be
 * loaded: the routes that the outlines of the request have for a Symfony class are `heuristic`, with the reason. The routes that classes inherit are capped by the step that gives
 * them (`common/php-inherited.ts`), with the same reason.
 */
import { PHP_CONFIG_REASON, isPhpRoutingConfig } from "../common/symfony-paths.js";
import type { OutlineFile, RouteDecl } from "../types.js";

function capped(route: RouteDecl): RouteDecl {
  return route.framework === "symfony" && route.classification === "verified" ? { ...route, classification: "heuristic", doubt: PHP_CONFIG_REASON } : route;
}

/** The outlines with every verified Symfony route made `heuristic` when the request holds a PHP routing config; the same array when it holds none. */
export function capForPhpRoutingConfig(outlines: OutlineFile[]): OutlineFile[] {
  if (!outlines.some((outline) => isPhpRoutingConfig(outline.path))) return outlines;
  return outlines.map((outline) => (outline.routes.some((route) => capped(route) !== route) ? { ...outline, routes: outline.routes.map(capped) } : outline));
}
