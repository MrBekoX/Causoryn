import { NODE_KINDS, isDerivedLayerNode, type GraphNode } from "@causoryn/domain";
import { z } from "zod";

import { decodeCursor, encodeCursor } from "../../cursor.js";
import { buildEnvelope, type Envelope } from "../../envelope.js";
import { CausorynToolError } from "../../errors.js";
import { coverageOf, envelopeStatusOf, staleWarningOf } from "../shared/coverage.js";
import {
  nodeIdentityRelativePath,
  requireAuthorizedWorkspace,
  requireSnapshot,
  type ServiceDeps,
} from "../shared/service-deps.js";

export const MapSystemInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  level: z.enum(["L0", "L1", "L2", "L3", "L4"]).optional(),
  filters: z
    .strictObject({
      kinds: z.array(z.enum(NODE_KINDS)).optional(),
      pathPrefix: z.string().min(1).optional(),
    })
    .optional(),
  maxNodes: z.number().int().positive().optional(),
  cursor: z.string().min(1).optional(),
});

/**
 * L0 is the system level: the workspace and its packages (manifest roots). L1 is the module
 * level: modules and packages (the derived Package/Module layer), files, namespaces and configs;
 * the CONTAINS edges between the returned nodes give the Package -> Module -> File hierarchy and
 * the Module -> Module DEPENDS_ON edges the module dependency graph.
 */
const MAP_LEVEL_KINDS: Readonly<Record<"L0" | "L1" | "L2" | "L3", readonly string[]>> = {
  L0: ["Workspace", "Repository", "Project", "Package"],
  L1: ["Module", "Package", "File", "Namespace", "Config"],
  L2: ["Class", "Interface", "Type"],
  L3: ["Function", "Method", "Handler", "Endpoint", "Test"],
};

/** Listing rank of a node: Package, then Module, then every other kind (ties break by name, id). */
function kindRank(node: GraphNode): number {
  return node.kind === "Package" ? 0 : node.kind === "Module" ? 1 : 2;
}

/** Module and Package nodes have no file anchor; their identity path is their directory. */
function mapRelativePath(node: GraphNode): string | undefined {
  const fromIdentity = nodeIdentityRelativePath(node);
  if (fromIdentity !== undefined) return fromIdentity;
  if (!isDerivedLayerNode(node)) return undefined;
  const directory = node.attributes["directory"];
  return typeof directory === "string" ? directory : undefined;
}

export const MapDataSchema = z.strictObject({
  workspaceId: z.string(),
  level: z.string(),
  filters: z.strictObject({
    kinds: z.array(z.string()).nullable(),
    pathPrefix: z.string().nullable(),
  }),
  totalNodes: z.number().int().nonnegative(),
  returned: z.number().int().nonnegative(),
  truncated: z.boolean(),
  nodes: z.array(
    z.strictObject({
      id: z.string(),
      kind: z.string(),
      qualifiedName: z.string(),
      language: z.string().optional(),
      location: z
        .strictObject({
          relativePath: z.string(),
          startLine: z.number().int(),
          endLine: z.number().int(),
        })
        .optional(),
      relativePath: z.string().optional(),
    }),
  ),
  edges: z.array(
    z.strictObject({
      id: z.string(),
      from: z.string(),
      to: z.string(),
      kind: z.string(),
      resolution: z.string(),
    }),
  ),
});

export function mapSystem(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof MapSystemInputSchema>,
): Envelope {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  requireAuthorizedWorkspace(deps, workspaceId);
  const read = requireSnapshot(deps, workspaceId);
  const snapshot = read.snapshot;

  const level = input.level ?? "L2";
  if (level === "L4") {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      "the L4 flow map is not supported yet (use L0–L3)",
    );
  }
  const maxNodes = input.maxNodes ?? deps.config.results.maxNodes;
  if (maxNodes > deps.config.results.maxNodes) {
    throw new CausorynToolError(
      "LIMIT_EXCEEDED",
      `maxNodes=${String(maxNodes)} exceeds the results.maxNodes ceiling (${String(deps.config.results.maxNodes)})`,
    );
  }
  let offset = 0;
  if (input.cursor !== undefined) {
    const decoded = decodeCursor(input.cursor);
    if (decoded === null) {
      throw new CausorynToolError(
        "INVALID_ARGUMENT",
        "cursor could not be decoded (corrupt or outdated format)",
      );
    }
    offset = decoded;
  }

  const levelKinds = new Set(MAP_LEVEL_KINDS[level]);
  const filterKinds =
    input.filters?.kinds === undefined ? undefined : new Set<string>(input.filters.kinds);
  const pathPrefix = input.filters?.pathPrefix;
  const matched = snapshot.nodes
    .filter((node) => {
      if (!levelKinds.has(node.kind)) return false;
      if (filterKinds !== undefined && !filterKinds.has(node.kind)) return false;
      if (pathPrefix !== undefined) {
        const relativePath = mapRelativePath(node);
        if (relativePath === undefined || !relativePath.startsWith(pathPrefix)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      // Packages first, then modules, then the rest: with a small maxNodes the page holds the
      // structure before any file, whatever the directory names sort like.
      const rankGap = kindRank(a) - kindRank(b);
      if (rankGap !== 0) return rankGap;
      if (a.qualifiedName !== b.qualifiedName) return a.qualifiedName < b.qualifiedName ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

  const page = matched.slice(offset, offset + maxNodes);
  const nextCursor = offset + maxNodes < matched.length ? encodeCursor(offset + maxNodes) : null;
  const pageIds = new Set(page.map((node) => node.id));
  const pageEdges = snapshot.edges.filter((edge) => pageIds.has(edge.from) && pageIds.has(edge.to));

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: snapshot.meta.id,
    status: envelopeStatusOf(read),
    coverage: coverageOf(snapshot),
    warnings: staleWarningOf(read),
    nextCursor,
    data: {
      workspaceId,
      level,
      filters: {
        kinds: input.filters?.kinds === undefined ? null : [...input.filters.kinds].sort(),
        pathPrefix: pathPrefix ?? null,
      },
      totalNodes: matched.length,
      returned: page.length,
      truncated: nextCursor !== null,
      nodes: page.map((node) => ({
        id: node.id,
        kind: node.kind,
        qualifiedName: node.qualifiedName,
        ...(node.language === undefined ? {} : { language: node.language }),
        ...(node.location === undefined
          ? {}
          : {
              location: {
                relativePath: node.location.relativePath,
                startLine: node.location.startLine,
                endLine: node.location.endLine,
              },
            }),
        ...(mapRelativePath(node) === undefined
          ? {}
          : { relativePath: mapRelativePath(node) as string }),
      })),
      edges: pageEdges.map((edge) => ({
        id: edge.id,
        from: edge.from,
        to: edge.to,
        kind: edge.kind,
        resolution: edge.resolution,
      })),
    },
  });
}
