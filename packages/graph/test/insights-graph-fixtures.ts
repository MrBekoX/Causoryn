import {
  createSnapshot,
  type EdgeKind,
  type NodeKind,
  type NodeRef,
  type Resolution,
  type SnapshotEdgeInput,
  type SnapshotGraph,
  type SnapshotNodeInput,
} from "@causoryn/domain";

/**
 * Tiny snapshot builder shared by the WP9b insight tests. Nodes carry a location (so
 * `nodePath` works), edges carry one evidence record with a span at the *source* file.
 */

export interface FixtureNode {
  readonly ref: NodeRef;
  readonly input: SnapshotNodeInput;
}

export interface FixtureEdgeOptions {
  readonly resolution?: Resolution;
  readonly line?: number;
  /** Source file of the evidence span; defaults to the source node's path. */
  readonly path?: string;
  readonly ambiguityCandidates?: readonly string[];
  /** false: the evidence carries no source span (legacy / partial evidence). Default true. */
  readonly span?: boolean;
}

export class Fixture {
  private readonly nodes: FixtureNode[] = [];
  private readonly edges: SnapshotEdgeInput[] = [];

  node(
    kind: NodeKind,
    qualifiedName: string,
    relativePath?: string,
    options: { language?: string; line?: number } = {},
  ): FixtureNode {
    const ref: NodeRef = {
      kind,
      qualifiedName,
      ...(relativePath === undefined ? {} : { relativePath }),
    };
    const line = options.line ?? 1;
    const input: SnapshotNodeInput = {
      ...ref,
      ...(options.language === undefined ? {} : { language: options.language }),
      ...(relativePath === undefined || kind === "File"
        ? {}
        : {
            location: {
              relativePath,
              startLine: line,
              endLine: line + 2,
              sourceHash: `sha256:${relativePath}`,
            },
          }),
    };
    const created = { ref, input };
    this.nodes.push(created);
    return created;
  }

  file(relativePath: string, language?: string): FixtureNode {
    return this.node("File", relativePath, relativePath, language === undefined ? {} : { language });
  }

  external(specifier: string): FixtureNode {
    return this.node("UnknownExternal", specifier);
  }

  edge(
    kind: EdgeKind,
    from: FixtureNode,
    to: FixtureNode,
    options: FixtureEdgeOptions = {},
  ): void {
    const resolution = options.resolution ?? "verified";
    const path = options.path ?? from.ref.relativePath ?? "unknown";
    const line = options.line ?? 1;
    this.edges.push({
      kind,
      from: from.ref,
      to: to.ref,
      resolution,
      evidence: [
        {
          kind: "ast-span",
          ...(options.span === false
            ? {}
            : {
                span: {
                  relativePath: path,
                  startLine: line,
                  endLine: line,
                  sourceHash: `sha256:${path}:${String(line)}`,
                },
              }),
          analyzerId: "test",
          analyzerVersion: "0.0.0",
          rationale: `${kind} ${from.ref.qualifiedName} -> ${to.ref.qualifiedName}`,
        },
      ],
      ...(options.ambiguityCandidates === undefined
        ? {}
        : {
            ambiguity: {
              candidates: [...options.ambiguityCandidates],
              reason: "test ambiguity",
            },
          }),
    });
  }

  contains(file: FixtureNode, symbol: FixtureNode): void {
    this.edge("CONTAINS", file, symbol);
  }

  /** `reverse` rebuilds with permuted node/edge arrays for determinism tests. */
  build(reverse = false): SnapshotGraph {
    const nodes = this.nodes.map((entry) => entry.input);
    const edges = [...this.edges];
    return createSnapshot({
      workspaceId: "ws_insights",
      revision: { id: "rev-1", sequence: 1 },
      configHash: "cfg",
      analyzerFingerprint: "fp",
      state: "ready",
      createdAt: "2026-12-05T00:00:00.000Z",
      nodes: reverse ? nodes.reverse() : nodes,
      edges: reverse ? edges.reverse() : edges,
    });
  }
}

/**
 * The same snapshot content with the RAW `nodes`, `edges` and `evidence` arrays permuted
 * (reversed, or rotated). `Fixture.build()` goes through `createSnapshot`, which sorts by id,
 * so only this helper can prove an engine does not depend on array order.
 */
export function permuted(snapshot: SnapshotGraph, mode: "reverse" | "rotate" = "reverse"): SnapshotGraph {
  const shuffle = <T>(items: readonly T[]): T[] => {
    if (mode === "reverse") return [...items].reverse();
    const shift = Math.floor(items.length / 3);
    return [...items.slice(shift), ...items.slice(0, shift)];
  };
  return {
    ...snapshot,
    nodes: shuffle(snapshot.nodes),
    edges: shuffle(snapshot.edges),
    evidence: shuffle(snapshot.evidence),
  };
}

export function nodeIdByName(snapshot: SnapshotGraph, qualifiedName: string): string {
  const found = snapshot.nodes.find((node) => node.qualifiedName === qualifiedName);
  if (found === undefined) throw new Error(`fixture node not found: ${qualifiedName}`);
  return found.id;
}
