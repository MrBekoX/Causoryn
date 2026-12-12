/**
 * ESLint flat config (Sprint-1 görev 7).
 *
 * typescript-eslint recommended kuralları; derleme çıktıları (dist),
 * bağımlılıklar (node_modules) ve değişmez kaynaklar (raw/, wiki/) hariç
 * tutulur. Kural seti kasıtlı olarak küçük tutulur: kesin doğrulama
 * `npm run typecheck` (strict TS) ve testlerle yapılır.
 */
import { builtinModules } from "node:module";

import tseslint from "typescript-eslint";

const PRODUCTION_SRC_FILES = ["packages/*/src/**/*.ts", "adapters/*/src/**/*.ts"];

/** Ring 0 + Ring 1 pure core: the packages that must not load code at runtime by any other means. */
const RING_0_AND_PURE_CORE_FILES = [
  "packages/domain/src/**/*.ts",
  "packages/contracts/src/**/*.ts",
  "packages/preflight/src/**/*.ts",
  "packages/verification/src/**/*.ts",
  "packages/wiki/src/**/*.ts",
  "packages/graph/src/**/*.ts",
];

/**
 * The only Ring 1 pure-core files that may import Ring 2 `@causoryn/workspace` (its package root):
 * the graph export writer (OutputAccessPolicy, authorised export directories) and the contract spec
 * reader (WorkspaceAccessPolicy + readBoundedTextFile). ADR-014 lists them; nothing else in Ring 1
 * pure core imports workspace or sidecar-ipc.
 */
const RING_1_WORKSPACE_EXCEPTION_FILES = [
  "packages/graph/src/export.ts",
  "packages/contracts/src/discover.ts",
];

const RING_1_IO_MESSAGE =
  "Ring 1 pure core packages must not import filesystem or child_process I/O; use Ring 0 ports from @causoryn/domain/ports.";
const RING_1_RING_2_MESSAGE =
  "Ring 1 pure core may import Ring 2 only where ADR-014 lists it: @causoryn/workspace in graph/src/export.ts and contracts/src/discover.ts.";

/** no-restricted-imports options of the Ring 1 pure-core packages. */
function ring1PureCoreImportRule({ allowWorkspaceRoot }) {
  return [
    "error",
    {
      paths: [
        "@causoryn/mcp-server",
        "@causoryn/indexing",
        "@causoryn/storage-sqlite",
        "@causoryn/sidecar-ipc",
        "causoryn",
        ...(allowWorkspaceRoot ? [] : [{ name: "@causoryn/workspace", message: RING_1_RING_2_MESSAGE }]),
        ...["node:fs", "node:fs/promises", "node:child_process", "fs", "fs/promises", "child_process"].map(
          (name) => ({ name, message: RING_1_IO_MESSAGE }),
        ),
        ...["node:module", "module"].map((name) => ({
          name,
          message: "Ring 1 pure core must not load modules at runtime (createRequire).",
        })),
      ],
      patterns: [
        ...DEEP_IMPORT_PATTERNS,
        {
          group: ["@causoryn/adapter-*"],
          message:
            "Ring 1 pure core packages may not import adapters, storage-sqlite, indexing, or delivery packages.",
        },
        {
          group: ["@causoryn/workspace/*", "@causoryn/sidecar-ipc/*"],
          message: RING_1_RING_2_MESSAGE,
        },
        {
          group: ["fs/*", "child_process/*"],
          message: RING_1_IO_MESSAGE,
        },
      ],
    },
  ];
}

const TREE_SITTER_WORKER_BUILTIN_MESSAGE =
  "The tree-sitter worker must not use networking, process-spawning or worker-thread built-ins.";

/** Networking and process-spawning built-ins, by bare and by `node:` name. */
const TREE_SITTER_WORKER_BANNED_BUILTINS = [
  "net",
  "http",
  "https",
  "http2",
  "dns",
  "dns/promises",
  "tls",
  "dgram",
  "child_process",
  "worker_threads",
  "cluster",
  "inspector",
].flatMap((name) => [name, `node:${name}`]);

const DEEP_IMPORT_PATTERNS = [
  {
    group: [
      "@causoryn/*/src",
      "@causoryn/*/src/**",
      "@causoryn/*/dist",
      "@causoryn/*/dist/**",
    ],
    message:
      "Deep imports into package src/ or dist/ are forbidden; import from the package public entrypoint.",
  },
];

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "integrations/antigravity/causoryn/scripts/**",
      "packages/causoryn/native/**",
      "packages/causoryn/skills/**",
      "out/**",
      "raw/**",
      "wiki/**",
      "docs/**",
      ".zcode/**",
      ".causoryn/**",
      ".causoryn-runtime/**",
      // causoryn-export:local-only begin
      ".audit-scratch/**",
      // causoryn-export:local-only end
    ],
  },
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts", "**/*.tsx", "**/*.js"],
    rules: {
      // `_` öneki "kasıtlı olarak kullanılmayan" konvansiyonudur: rest
      // destructuring ile alan strip etmede kullanılır (örn.
      // `const { span: _omit, ...withoutSpan } = evidence`). Kural kapalı
      // DEĞİLDİR — gerçek kullanılmayan değişkenler hâlâ hatadır.
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
    },
  },
  // Wave 0 TS-Native Onion Architecture guardrails (ADR-014):
  // Deep-import ban across all workspace production sources.
  {
    files: PRODUCTION_SRC_FILES,
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: DEEP_IMPORT_PATTERNS,
        },
      ],
    },
  },
  // Wave 1 TS-Native Onion Architecture guardrails (ADR-014):
  // All Ring 0/1/2/3 boundaries are hard errors (zero Wave-1 ratchets).
  {
    files: ["packages/domain/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          // Every Node.js built-in by its bare name (net, http, dns/promises, ...), not a
          // hand-picked list; `node:*` is covered by the pattern below.
          paths: [...builtinModules.filter((name) => !name.startsWith("node:")), "causoryn"],
          patterns: [
            ...DEEP_IMPORT_PATTERNS,
            {
              group: [
                "@causoryn/*",
                "node:*",
                "fs/*",
                "path/*",
                "child_process/*",
                "os/*",
                "crypto/*",
                "url/*",
                "worker_threads/*",
              ],
              message:
                "Ring 0 (domain) must stay pure: no @causoryn/* packages or Node.js built-ins.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["packages/sidecar-ipc/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: ["causoryn"],
          patterns: [
            ...DEEP_IMPORT_PATTERNS,
            {
              regex: "^@causoryn/(?!workspace/exec$).+",
              message:
                "sidecar-ipc is a Ring 2 transport leaf and may only import @causoryn/workspace/exec among @causoryn/* packages.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["packages/workspace/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            "@causoryn/graph",
            "@causoryn/indexing",
            "@causoryn/mcp-server",
            "@causoryn/storage-sqlite",
            "@causoryn/preflight",
            "@causoryn/verification",
            "@causoryn/wiki",
            "@causoryn/contracts",
            "causoryn",
          ],
          patterns: [
            ...DEEP_IMPORT_PATTERNS,
            {
              group: ["@causoryn/adapter-*"],
              message:
                "Ring 2 (workspace) may only depend inward on domain/sidecar-ipc, not Ring 1/3 or adapters.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["packages/storage-sqlite/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@causoryn/graph",
              message:
                "Ring 2 (storage-sqlite) must not import Ring 1 (graph); import contracts and pure helpers from @causoryn/domain or @causoryn/domain/ports.",
            },
            "@causoryn/indexing",
            "@causoryn/mcp-server",
            "@causoryn/contracts",
            "@causoryn/preflight",
            "@causoryn/verification",
            "@causoryn/wiki",
            "causoryn",
          ],
          patterns: [
            ...DEEP_IMPORT_PATTERNS,
            {
              group: ["@causoryn/adapter-*"],
              message:
                "Ring 2 (storage-sqlite) may not import language adapters or Ring 1/3 packages.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["packages/indexing/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            "@causoryn/mcp-server",
            "@causoryn/storage-sqlite",
            "causoryn",
          ],
          patterns: [
            ...DEEP_IMPORT_PATTERNS,
            {
              group: ["@causoryn/adapter-*"],
              message:
                "Ring 1 (indexing) must not import concrete language adapters; inject via IndexingAdaptersPort from @causoryn/domain/ports.",
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      "packages/contracts/src/**/*.ts",
      "packages/preflight/src/**/*.ts",
      "packages/verification/src/**/*.ts",
      "packages/wiki/src/**/*.ts",
      "packages/graph/src/**/*.ts",
    ],
    rules: {
      "no-restricted-imports": ring1PureCoreImportRule({ allowWorkspaceRoot: false }),
    },
  },
  // ADR-014 Ring 1 -> Ring 2 exceptions (later block wins for these files).
  {
    files: RING_1_WORKSPACE_EXCEPTION_FILES,
    rules: {
      "no-restricted-imports": ring1PureCoreImportRule({ allowWorkspaceRoot: true }),
    },
  },
  // Ring 0 + Ring 1 pure core: no runtime module loading that no-restricted-imports cannot see.
  {
    files: RING_0_AND_PURE_CORE_FILES,
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "ImportExpression",
          message: "Ring 0 / Ring 1 pure core must not use dynamic import(); import statically so the ring rules apply.",
        },
        {
          selector: "CallExpression[callee.type='Identifier'][callee.name='require']",
          message: "Ring 0 / Ring 1 pure core must not use require(); import statically so the ring rules apply.",
        },
      ],
    },
  },
  {
    files: ["adapters/*/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            "@causoryn/indexing",
            "@causoryn/graph",
            "@causoryn/mcp-server",
            "@causoryn/storage-sqlite",
            "@causoryn/preflight",
            "@causoryn/verification",
            "@causoryn/wiki",
            "@causoryn/contracts",
            "causoryn",
          ],
          patterns: DEEP_IMPORT_PATTERNS,
        },
      ],
    },
  },
  // The tree-sitter worker parses untrusted source: it talks to the host through a JSON protocol only,
  // so it may not import any workspace package, networking or process-spawning built-in, or load
  // modules dynamically (a later block replaces the adapter rule above for these files, so the
  // adapter bans are repeated).
  {
    files: ["adapters/jvm-php/src/worker/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            ...TREE_SITTER_WORKER_BANNED_BUILTINS.map((name) => ({
              name,
              message: TREE_SITTER_WORKER_BUILTIN_MESSAGE,
            })),
            "causoryn",
          ],
          patterns: [
            ...DEEP_IMPORT_PATTERNS,
            {
              group: ["@causoryn/*"],
              message:
                "The tree-sitter worker must not import @causoryn/* packages; the host and the worker share a JSON protocol only.",
            },
            {
              group: TREE_SITTER_WORKER_BANNED_BUILTINS.map((name) => `${name}/*`),
              message: TREE_SITTER_WORKER_BUILTIN_MESSAGE,
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: "ImportExpression",
          message: "The tree-sitter worker must import statically so the import rules apply.",
        },
        {
          selector: "CallExpression[callee.type='Identifier'][callee.name='require']",
          message: "The tree-sitter worker must import statically so the import rules apply.",
        },
      ],
    },
  },
  {
    files: ["packages/mcp-server/src/**/*.ts"],
    ignores: [
      "packages/mcp-server/src/composition/**",
      "packages/mcp-server/src/index-worker-entry.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            ...DEEP_IMPORT_PATTERNS,
            {
              group: ["@causoryn/adapter-*"],
              message:
                "Ring 3 (mcp-server) may only import language adapters inside src/composition/** or src/index-worker-entry.ts (ADR-014 Composition Root).",
            },
          ],
        },
      ],
    },
  },
  // Production 500-line cap (tests exempt); zero TS exemptions enforced since Wave 2.
  {
    files: PRODUCTION_SRC_FILES,
    ignores: ["**/*.test.ts", "**/*.spec.ts"],
    rules: {
      "max-lines": [
        "error",
        {
          max: 500,
          skipBlankLines: true,
          skipComments: true,
        },
      ],
    },
  },
);
