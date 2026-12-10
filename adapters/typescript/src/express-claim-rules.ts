import type ts from "typescript";

import { hasPatternSyntax, mayMatchPath } from "./route-path-patterns.js";

/** The part of a registration the rules read (the Express model's registrations satisfy it). */
interface RegistrationLike {
  readonly entry: { readonly relativePath: string };
  readonly call: ts.CallExpression;
  readonly routePath: string;
  readonly method: string;
  readonly viaAll: boolean;
  readonly instance: unknown;
}

/** The part of a claim the rules read and write. */
export interface ClaimLike {
  readonly registration: RegistrationLike;
  readonly path: string;
  shadowedBy?: ClaimLike;
}

/**
 * `all(...)` is often the middleware of a path (`route("/p").all(auth).get(list)`, `all("/api/*", auth)`): it answers the
 * methods that nothing else registers only when it ends the response, which the worker cannot know. It keeps its claims only
 * when its full path is a literal that no other registration of the request matches; the others are dropped with a warning.
 */
export function withoutUnprovenAllClaims<C extends ClaimLike>(claims: readonly C[], warn: (message: string) => void): C[] {
  const callsAtPath = new Map<string, Set<unknown>>();
  for (const claim of claims) {
    const calls = callsAtPath.get(claim.path);
    if (calls === undefined) callsAtPath.set(claim.path, new Set([claim.registration.call]));
    else calls.add(claim.registration.call);
  }
  const patternClaims = claims.filter((claim) => hasPatternSyntax(claim.path));
  const warned = new Set<string>();
  const drop = (claim: C, why: string): false => {
    const { registration } = claim;
    const key = `${registration.entry.relativePath}:${registration.call.getStart()}:${claim.path}`;
    if (!warned.has(key)) {
      warned.add(key);
      warn(`Route not modeled: ${registration.entry.relativePath} 'all("${registration.routePath}", ...)' ${why} (it may be middleware that passes the request on); no Endpoint created for it`);
    }
    return false;
  };
  return claims.filter((claim) => {
    if (!claim.registration.viaAll) return true;
    if (hasPatternSyntax(claim.path)) return drop(claim, "has a path pattern");
    if ((callsAtPath.get(claim.path)?.size ?? 0) > 1) return drop(claim, "shares its path with other registrations");
    if (patternClaims.some((other) => other.registration.call !== claim.registration.call && mayMatchPath(other.path, claim.path))) return drop(claim, "has a path that a pattern registration also matches");
    return true;
  });
}

/**
 * Express runs the first route whose path matches (Express 4 `Router.handle`, Express 5 router package): a literal path that
 * an earlier route of the same router and verb also matches (`/:id` before `/me`) is reached only when that route calls next().
 * Across files the order of registration is not proven, so a pattern route of another file counts as earlier.
 */
export function markShadowedClaims<C extends ClaimLike>(kept: readonly C[]): void {
  const patternByMethod = new Map<string, C[]>();
  for (const claim of kept) {
    const { registration } = claim;
    if (registration.instance === undefined || registration.viaAll || !hasPatternSyntax(claim.path)) continue;
    const list = patternByMethod.get(registration.method);
    if (list === undefined) patternByMethod.set(registration.method, [claim]);
    else list.push(claim);
  }
  for (const claim of kept) {
    const { registration } = claim;
    if (registration.instance === undefined || hasPatternSyntax(claim.path)) continue;
    for (const earlier of patternByMethod.get(registration.method) ?? []) {
      const other = earlier.registration;
      if (other.instance !== registration.instance || other.call === registration.call) continue;
      const sameFile = other.entry === registration.entry;
      if (sameFile && other.call.getStart() > registration.call.getStart()) continue;
      if (mayMatchPath(earlier.path, claim.path)) {
        claim.shadowedBy = earlier;
        break;
      }
    }
  }
}
