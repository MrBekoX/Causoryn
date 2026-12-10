import ts from "typescript";

import type { SnapshotEvidenceInput } from "@causoryn/domain";

import { declarationSpan, evidenceFor, type AnalysisContext, type NodeRecord, type SourceEntry } from "./analyzer-graph.js";
import { expressModelOf, unwrap } from "./express-routes.js";
import { resolveSymbolRecord } from "./symbol-resolution.js";
import { keepUnprovenRoute } from "./unproven-routes.js";

/** The Endpoint and ROUTES_TO facts of the request-wide Express model (see `express-routes.ts`), one file at a time. */

const HEURISTIC_REASON_UNMOUNTED =
  "The router is not mounted through readable `use(prefix, router)` calls up to an Express application in the analysis set (it may be mounted elsewhere, under a prefix, or never); the path is the path of the registration.";
const HEURISTIC_REASON_SHADOWED =
  "An earlier route of the same router and verb has a path pattern that also matches this path; Express runs the first route that matches, so this handler runs only when the earlier one calls next().";
const HEURISTIC_REASON_DUPLICATE =
  "The same verb and path is registered more than once; the first handler that answers wins and the later ones run only when it calls next().";

/** The node a registration's handler stands for: the last handler argument, resolved by the TypeChecker (an external one becomes an explicit UnknownExternal node), or undefined with the reason. */
function handlerOf(
  context: AnalysisContext,
  entry: SourceEntry,
  call: ts.CallExpression,
): { readonly record: NodeRecord } | { readonly warning: string } {
  const argument = call.arguments[call.arguments.length - 1];
  const handler = argument === undefined ? undefined : unwrap(argument);
  if (handler === undefined || (!ts.isIdentifier(handler) && !ts.isPropertyAccessExpression(handler))) {
    return { warning: "inline, wrapped or spread handlers are listed in unsupportedConstructs" };
  }
  const symbol = context.checker.getSymbolAtLocation(handler);
  const declaration = symbol?.getDeclarations()?.[0];
  const record = resolveSymbolRecord(context, entry, symbol, declaration);
  if (record !== undefined) return { record };
  if (symbol !== undefined && declaration !== undefined) {
    return { record: context.assembler.ensureNode({ kind: "UnknownExternal", qualifiedName: symbol.getName() }) };
  }
  return { warning: "handler symbol not found" };
}

/** Emits the Endpoint and ROUTES_TO facts of the Express registrations of one file. */
export function emitExpressRoutes(context: AnalysisContext, entry: SourceEntry, sourceFile: ts.SourceFile): void {
  const model = expressModelOf(context);
  const { assembler } = context;
  for (const registration of model.unreadableMounts) {
    if (registration.entry !== entry) continue;
    // The router is Express's, but its full path is a guess: no Endpoint; the contract layer still reads the site, unproven.
    const last = registration.call.arguments[registration.call.arguments.length - 1];
    const kept = keepUnprovenRoute(context, entry, sourceFile, registration.call, registration.method, registration.routePath, last === undefined ? undefined : unwrap(last));
    assembler.addWarning(
      `Route not modeled: ${entry.relativePath} '${registration.method} ${registration.routePath}' is on a router that is mounted under a prefix the worker cannot read, only under a condition, or through a mount that cannot tell which of several classes built it (no Endpoint created${kept ? "; kept as an unproven registration site on the File node" : ""})`,
    );
  }
  for (const group of model.claims.values()) {
    for (const claim of group) {
      const { registration } = claim;
      if (registration.entry !== entry || claim.implicit === true) continue;
      const call = registration.call;
      if (claim.conditional === true) {
        // The call runs only under a condition (`if`, `?:`, `&&`, `switch`, `catch`, or after an early `return`): the request does not decide that the route is registered, so no Endpoint.
        const last = call.arguments[call.arguments.length - 1];
        const kept = keepUnprovenRoute(context, entry, sourceFile, call, registration.method, claim.path, last === undefined ? undefined : unwrap(last));
        assembler.addWarning(
          `Route not modeled: ${entry.relativePath} '${registration.method} ${claim.path}' is registered under a condition (no Endpoint created${kept ? "; kept as an unproven registration site on the File node" : ""})`,
        );
        continue;
      }
      const endpoint = assembler.ensureNode({
        kind: "Endpoint",
        qualifiedName: `${registration.method} ${claim.path}`,
        relativePath: entry.relativePath,
        language: entry.language,
        attributes: { method: registration.method, path: claim.path, framework: "express" },
        location: declarationSpan(entry, sourceFile, call),
      });
      context.framework.nodeKeys.add(endpoint.key);

      const handler = handlerOf(context, entry, call);
      if ("warning" in handler) {
        assembler.addWarning(`Route handler not modeled: ${entry.relativePath} '${endpoint.node.qualifiedName}' (${handler.warning}; Endpoint node kept, no edge created)`);
        continue;
      }
      const target = handler.record;
      const duplicate = group.length > 1;
      const shadowedBy = claim.shadowedBy;
      const proven = claim.proven && !duplicate && shadowedBy === undefined;
      const evidence: SnapshotEvidenceInput = evidenceFor(
        entry,
        sourceFile,
        call,
        "route-attribute",
        proven
          ? `ROUTES_TO: route registration '${endpoint.node.qualifiedName}' was resolved by the TypeChecker to handler ${target.node.qualifiedName} (the last handler of the registration; mount prefixes read).`
          : `ROUTES_TO: route registration '${endpoint.node.qualifiedName}' resolves to handler ${target.node.qualifiedName}, but the route is not proven (heuristic).`,
      );
      const candidates = new Set<string>([target.node.qualifiedName]);
      if (duplicate) {
        for (const other of group) {
          const otherHandler = handlerOf(context, other.registration.entry, other.registration.call);
          if ("record" in otherHandler) candidates.add(otherHandler.record.node.qualifiedName);
        }
      }
      if (shadowedBy !== undefined) {
        const otherHandler = handlerOf(context, shadowedBy.registration.entry, shadowedBy.registration.call);
        if ("record" in otherHandler) candidates.add(otherHandler.record.node.qualifiedName);
      }
      const edge = assembler.addEdge({
        kind: "ROUTES_TO",
        from: endpoint,
        to: target,
        resolution: proven ? "verified" : "heuristic",
        evidence,
        ...(proven ? {} : { ambiguity: { candidates: [...candidates], reason: duplicate ? HEURISTIC_REASON_DUPLICATE : shadowedBy !== undefined ? HEURISTIC_REASON_SHADOWED : HEURISTIC_REASON_UNMOUNTED } }),
      });
      context.framework.edges.push(edge);
    }
  }
}
