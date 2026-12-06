import type { GraphNode } from "@causoryn/domain";
import { isContractSpecPath } from "@causoryn/domain/ports";

import type { BuildPublisher } from "./build-publisher.js";
import { addAdapterGraph } from "./graph-assembly.js";
import type { AdapterOutput } from "./index-service-types.js";
import type { InventoryEntry } from "./inventory.js";
import { ModuleLayerCollector } from "./module-layer.js";

/**
 * The run of a workspace without any analyzable language source (shared by the synchronous and the
 * asynchronous full pipeline). It still publishes: the contracts of its spec files (WP7b) join the
 * single Workspace node, every other inventory file is reported as outside every adapter, and the
 * run stays partial because language coverage is zero.
 *
 * No Package/Module layer is derived here: without a language source there is no `File` node a
 * module could contain, so the assembly gets a disabled collector (the layer is derived from File
 * nodes) and `finishModuleLayer` is not called. Only the contract layer applies to this run.
 */

export const NO_ANALYZABLE_SOURCES_WARNING =
  "the workspace contains no analyzable TypeScript/TSX/C#/Python/Go/Rust/Java/Kotlin/PHP sources; coverage is zero (published as partial)";

export interface EmptyLanguageRunInput {
  readonly publisher: BuildPublisher;
  readonly opened: { readonly buildId: string; readonly workspaceNode: GraphNode };
  readonly entries: readonly InventoryEntry[];
  readonly contentHashByPath: ReadonlyMap<string, string>;
  /** The contract layer's contribution (undefined when it produced nothing). */
  readonly contractOutput: AdapterOutput | undefined;
  readonly warnings: string[];
}

export function publishEmptyLanguageRun(input: EmptyLanguageRunInput): void {
  const { publisher, opened, entries, contentHashByPath, contractOutput, warnings } = input;
  for (const entry of entries) {
    // A spec file whose contracts were published is covered; everything else is not.
    if (isContractSpecPath(entry.relativePath) && contractOutput !== undefined) continue;
    warnings.push(`file is in the inventory but outside every language adapter: ${entry.relativePath}`);
  }
  if (contractOutput === undefined) return;
  publisher.withTransaction(() => {
    addAdapterGraph(
      publisher.repository,
      publisher.workspaceId,
      opened.buildId,
      opened.workspaceNode,
      contractOutput,
      contentHashByPath,
      new Map<string, GraphNode>(),
      ModuleLayerCollector.forRun({ limits: undefined, enabled: false }),
    );
  });
}
