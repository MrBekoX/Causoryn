/**
 * Routes of the methods of a file: JAX-RS annotations on a method of a concrete class that carries the class-level `@Path` itself (the Spring routes and the JAX-RS routes that rest on
 * an inherited annotation are derived from the whole request, `common/spring-handlers.ts`, `common/jaxrs-handlers.ts`). The annotation sits on the handler, so the route points to the
 * method that carries it.
 */
import { jaxrsClass, jaxrsRoutes, type JaxrsClass } from "../common/jaxrs-routes.js";
import type { ImportDecl, RouteDecl } from "../types.js";
import type { MemberRecord, TypeScope } from "./state.js";

/** An interface and an abstract class are not resources (Jersey instantiates classes): their annotations are inherited by the classes below them. */
function isResourceType(owner: TypeScope): boolean {
  return !owner.isInterface && owner.symbol?.abstractType !== true && owner.symbol?.annotationType !== true;
}

/** The routes and the warnings of the methods of a file. */
export function buildRoutes(
  members: readonly MemberRecord[],
  imports: readonly ImportDecl[],
): { readonly routes: RouteDecl[]; readonly warnings: string[] } {
  const routes: RouteDecl[] = [];
  const warnings: string[] = [];
  const resources = new Map<TypeScope, JaxrsClass | undefined>();
  for (const member of members) {
    if (!member.isMethod || member.annotations.length === 0 || !isResourceType(member.owner)) continue;
    // Jakarta REST §3.3.1: only public, non-static methods may be exposed as resource methods.
    if (member.symbol.access !== undefined || member.symbol.isStatic === true) continue;
    if (!resources.has(member.owner)) resources.set(member.owner, jaxrsClass(imports, member.owner.annotations));
    const resource = resources.get(member.owner);
    if (resource !== undefined) {
      const handler = member.symbol.qualifiedName;
      const found = jaxrsRoutes(imports, resource, member.annotations, handler, { kind: "symbol", qualifiedName: handler });
      routes.push(...found.routes);
      warnings.push(...found.warnings);
    }
  }
  return { routes, warnings };
}
