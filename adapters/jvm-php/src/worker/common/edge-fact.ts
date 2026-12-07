/**
 * Small builders the resolvers share: an `ast-span` edge fact for a source position, and the
 * rationale text of an edge. Names that come from source text pass through `boundedName`.
 */
import type { Ambiguity, EdgeFact, EdgeKind, NodeRef, Resolution } from "../facts.js";
import { boundedName } from "../names.js";
import type { OutlineFile } from "../types.js";

/** Why a resolution is capped when the request is known to miss files. */
export const INCOMPLETE_REASON = "the request is incomplete; a closer declaration may be in a file that was not analyzed";

/** Why a resolution is capped when a supertype of the type that holds the call is not proven to be the nearest declaration. */
export const OPEN_CHAIN_REASON =
  "a supertype outside the request, or one bound through a wildcard import in an incomplete request, may declare the name nearer";

/** Why a member that is not declared by the receiver type itself is capped when another declaration of the name is visible. */
export const SEVERAL_REASON = "several declarations of this name are visible; overriding and visibility are not modelled";

/** Why a PHP member is capped when a trait adaptation (`insteadof`, `as`) applies in the supertype graph of the receiver. */
export const ADAPTATION_REASON = "a trait adaptation (insteadof/as) applies";

/** Why a Kotlin member that a farther receiver provides is capped when an extension of the name may apply to a nearer receiver. */
export const EXTENSION_REASON =
  "an extension function of this name may bind the call on a nearer receiver; extension resolution is not modelled";

/** Why a member that a farther receiver provides is capped when every nearer receiver inherits a member of the name from Object or Any. */
export const IMPLICIT_MEMBER_REASON = "every nearer receiver inherits a member of this name from Object or Any, which binds first";

/** Why a Kotlin call is capped when a local function, parameter or variable of its name is in scope. */
export const LOCAL_REASON = "a local function, parameter or variable of this name is in scope and binds the call first; local declarations are not graph nodes";

/** Why a Kotlin call is capped when a property of its name may bind it through `invoke`. */
export const PROPERTY_REASON = "a property of this name may bind the call through invoke; properties are not graph nodes";

/** Why a PHP call that no accessible method matches goes to a magic method. */
export const MAGIC_REASON = "a magic __call/__callStatic may receive the call";

/** Where an edge is justified in the source. */
export interface SourcePosition {
  readonly file: OutlineFile;
  readonly startLine: number;
  readonly endLine: number;
}

/** `KIND: from -> to (resolution; detail).` with both names bounded. */
export function rationaleOf(kind: EdgeKind, from: NodeRef, to: NodeRef, resolution: Resolution, detail: string): string {
  return `${kind}: ${boundedName(from.qualifiedName)} -> ${boundedName(to.qualifiedName)} (${resolution}; ${detail}).`;
}

/** An edge fact whose evidence is the source span `position`. */
export function edgeFact(
  kind: EdgeKind,
  from: NodeRef,
  to: NodeRef,
  resolution: Resolution,
  position: SourcePosition,
  detail: string,
  options: { readonly ambiguity?: Ambiguity; readonly evidenceKind?: "ast-span" | "route-attribute" } = {},
): EdgeFact {
  return {
    kind,
    from,
    to,
    resolution,
    evidenceKind: options.evidenceKind ?? "ast-span",
    path: position.file.path,
    sourceHash: position.file.hash,
    startLine: position.startLine,
    endLine: Math.max(position.startLine, position.endLine),
    rationale: rationaleOf(kind, from, to, resolution, detail),
    ...(options.ambiguity === undefined ? {} : { ambiguity: options.ambiguity }),
  };
}

/** The UnknownExternal node a name outside the request is given. */
export function externalRef(name: string): NodeRef {
  return { kind: "UnknownExternal", qualifiedName: boundedName(name) };
}
