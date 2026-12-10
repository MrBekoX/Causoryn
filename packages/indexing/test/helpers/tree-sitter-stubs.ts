import { sha256Hex, utf8Encode, type SnapshotEdgeInput, type SnapshotNodeInput } from "@causoryn/domain";
import type {
  AnalyzeTreeSitterWorkspacePortInput,
  IndexingAdaptersPort,
  TreeSitterAdapterPort,
  TreeSitterAdapterPortResult,
  TreeSitterLanguage,
} from "@causoryn/domain/ports";

import { createTestIndexingAdapters } from "./default-adapters.js";

/**
 * Test doubles of the tree-sitter language ports (Java, Kotlin, PHP). A double answers, for the
 * files it is handed, with the node shapes of a real adapter (a `File` node and one `Class` node
 * per file, both carrying the content hash) and records every call, so a pipeline test can say
 * which language was asked about which files. No parser runs.
 */

export interface TreeSitterStub {
  readonly language: TreeSitterLanguage;
  /** The paths handed over by each call, in call order. */
  readonly calls: string[][];
  /** The `options` object of each call, as the pipeline passed it. */
  readonly options: Array<AnalyzeTreeSitterWorkspacePortInput["options"]>;
  readonly port: TreeSitterAdapterPort;
}

export interface TreeSitterStubSettings {
  /** false: the worker is reported as unavailable and no node is produced. */
  readonly workerAvailable?: boolean;
}

const CAPABILITIES = {
  astParse: true,
  symbolResolution: true,
  containsEdges: true,
  callEdges: true,
  importEdges: true,
  routeDetection: "annotation-routing",
  frameworkLinkers: false,
} as const;

function stemOf(relativePath: string): string {
  const base = relativePath.slice(relativePath.lastIndexOf("/") + 1);
  const dot = base.indexOf(".");
  return dot < 0 ? base : base.slice(0, dot);
}

export function createTreeSitterStub(
  language: TreeSitterLanguage,
  settings: TreeSitterStubSettings = {},
): TreeSitterStub {
  const available = settings.workerAvailable ?? true;
  const analyzerId = `${language}-worker`;
  const calls: string[][] = [];
  const options: TreeSitterStub["options"] = [];
  const port: TreeSitterAdapterPort = {
    language,
    analyzerId,
    version: "0.1.0",
    defaultRequestTimeoutMs: 30_000,
    defaultResponseMaxChars: 64 * 1024 * 1024,
    async analyzeWorkspace(input): Promise<TreeSitterAdapterPortResult> {
      calls.push(input.files.map((file) => file.path));
      options.push(input.options);
      const nodes: SnapshotNodeInput[] = [];
      const edges: SnapshotEdgeInput[] = [];
      if (available) {
        for (const file of input.files) {
          const hash = sha256Hex(utf8Encode(file.content));
          nodes.push(
            { kind: "File", qualifiedName: file.path, language, relativePath: file.path, attributes: { sourceHash: hash } },
            {
              kind: "Class",
              qualifiedName: `${language}.${stemOf(file.path)}`,
              language,
              relativePath: file.path,
              attributes: {},
              location: { relativePath: file.path, startLine: 1, endLine: 2, sourceHash: hash },
            },
          );
        }
      }
      return {
        analyzerId,
        analyzerVersion: "0.1.0",
        workerAvailable: available,
        state: available ? "ready" : "partial",
        coverageRatio: available ? 1 : 0,
        capabilities: CAPABILITIES,
        unsupportedConstructs: [],
        warnings: available ? [] : [`${language} worker unavailable (test double)`],
        diagnostics: [],
        nodes,
        edges,
        evidence: [],
      };
    },
  };
  return { language, calls, options, port };
}

export interface TreeSitterStubs {
  readonly java: TreeSitterStub;
  readonly kotlin: TreeSitterStub;
  readonly php: TreeSitterStub;
}

export function createTreeSitterStubs(settings: TreeSitterStubSettings = {}): TreeSitterStubs {
  return {
    java: createTreeSitterStub("java", settings),
    kotlin: createTreeSitterStub("kotlin", settings),
    php: createTreeSitterStub("php", settings),
  };
}

/** The test adapter set with the three tree-sitter ports replaced by the given doubles. */
export function adaptersWithTreeSitter(stubs: TreeSitterStubs): IndexingAdaptersPort {
  return {
    ...createTestIndexingAdapters(),
    java: stubs.java.port,
    kotlin: stubs.kotlin.port,
    php: stubs.php.port,
  };
}
