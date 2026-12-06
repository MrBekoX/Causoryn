import { nodeId } from "@causoryn/domain";
import type { GraphRepository } from "@causoryn/domain/ports";

/**
 * A published snapshot that was written before the contract layer existed: its analyzer fingerprint
 * carries no `contractsN` token in the `derive=` segment, and it holds only the Workspace node.
 * One fixture for every test that needs "a base snapshot without a contract index", so the literal that
 * defines "no contract layer" lives in one place.
 */

/** Fingerprints without a `contractsN` derive token (a real old layout and a derive-only one). */
export const LAYERLESS_FINGERPRINT = "fp3|derive=modules1";

export interface LayerlessSnapshotOptions {
  readonly workspaceId?: string;
  readonly rootPath: string;
  readonly sequence?: number;
  readonly createdAt: string;
  readonly analyzerFingerprint?: string;
}

/** Publishes the snapshot into `repository` and returns its id. */
export function publishLayerlessSnapshot(
  repository: GraphRepository,
  options: LayerlessSnapshotOptions,
): string {
  const workspaceId = options.workspaceId ?? "default";
  const build = repository.beginBuild({
    workspaceId,
    revision: { id: "layerless", sequence: options.sequence ?? 99 },
    configHash: "cfg-layerless",
    analyzerFingerprint: options.analyzerFingerprint ?? LAYERLESS_FINGERPRINT,
    createdAt: options.createdAt,
  });
  repository.addNode(build.buildId, {
    id: nodeId({ workspaceId, kind: "Workspace", qualifiedName: workspaceId }),
    kind: "Workspace",
    qualifiedName: workspaceId,
    attributes: { rootPath: options.rootPath },
  });
  return repository.publish(build.buildId, "ready", options.createdAt).meta.id;
}
