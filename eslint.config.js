/**
 * ESLint flat config (Sprint-1 görev 7).
 *
 * typescript-eslint recommended kuralları; derleme çıktıları (dist),
 * bağımlılıklar (node_modules) ve değişmez kaynaklar (raw/, wiki/) hariç
 * tutulur. Kural seti kasıtlı olarak küçük tutulur: kesin doğrulama
 * `npm run typecheck` (strict TS) ve testlerle yapılır.
 */
import tseslint from "typescript-eslint";

const PRODUCTION_SRC_FILES = ["packages/*/src/**/*.ts", "adapters/*/src/**/*.ts"];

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

// Wave 2/4 will split these legacy files and delete this allowlist.
const WAVE_0_MAX_LINES_ALLOWLIST = [
  "adapters/csharp-roslyn/src/analyzer.ts",
  "adapters/csharp-roslyn/src/project-model.ts",
  "adapters/rust/src/analyzer.ts",
  "adapters/rust/src/cargo.ts",
  "adapters/typescript/src/analyzer.ts",
  "adapters/typescript/src/tsconfig-loader.ts",
  "packages/causoryn/src/doctor.ts",
  "packages/causoryn/src/setup.ts",
  "packages/causoryn/src/toml-patch.ts",
  "packages/contracts/src/compatibility.ts",
  "packages/contracts/src/parse-safety.ts",
  "packages/domain/src/snapshot.ts",
  "packages/graph/src/agent-context.ts",
  "packages/graph/src/architecture-annotations.ts",
  "packages/graph/src/architecture-export.ts",
  "packages/graph/src/architecture-layout.ts",
  "packages/graph/src/architecture-projection.ts",
  "packages/graph/src/business-flow.ts",
  "packages/graph/src/compare.ts",
  "packages/graph/src/impact.ts",
  "packages/graph/src/memory-repository.ts",
  "packages/graph/src/onboarding.ts",
  "packages/graph/src/timeline.ts",
  "packages/indexing/src/index-service.ts",
  "packages/indexing/src/job-manager.ts",
  "packages/mcp-server/src/context.ts",
  "packages/mcp-server/src/history-commit-analysis.ts",
  "packages/mcp-server/src/runtime-cli.ts",
  "packages/mcp-server/src/server.ts",
  "packages/mcp-server/src/services-architecture.ts",
  "packages/mcp-server/src/services-differentiation.ts",
  "packages/mcp-server/src/services-verification.ts",
  "packages/mcp-server/src/services-wiki.ts",
  "packages/mcp-server/src/services.ts",
  "packages/mcp-server/src/workspace-ignore-discovery.ts",
  "packages/preflight/src/manifest.ts",
  "packages/preflight/src/test-plan.ts",
  "packages/storage-sqlite/src/sqlite-repository.ts",
  "packages/storage-sqlite/src/wiki-store.ts",
  "packages/verification/src/verify-change.ts",
  "packages/wiki/src/incremental.ts",
  "packages/wiki/src/projection.ts",
  "packages/workspace/src/git/git-read.ts",
  "packages/workspace/src/git/git-repository-layout.ts",
  "packages/workspace/src/security/windows-acl.ts",
  "packages/workspace/src/workspace-access-policy.ts",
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
          paths: [
            "fs",
            "path",
            "child_process",
            "os",
            "crypto",
            "url",
            "worker_threads",
            "causoryn",
          ],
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
      "no-restricted-imports": [
        "error",
        {
          paths: [
            "@causoryn/mcp-server",
            "@causoryn/indexing",
            "@causoryn/storage-sqlite",
            "causoryn",
            {
              name: "node:fs",
              message:
                "Ring 1 pure core packages must not import filesystem or child_process I/O; use Ring 0 ports from @causoryn/domain/ports.",
            },
            {
              name: "node:fs/promises",
              message:
                "Ring 1 pure core packages must not import filesystem or child_process I/O; use Ring 0 ports from @causoryn/domain/ports.",
            },
            {
              name: "node:child_process",
              message:
                "Ring 1 pure core packages must not import filesystem or child_process I/O; use Ring 0 ports from @causoryn/domain/ports.",
            },
            {
              name: "fs",
              message:
                "Ring 1 pure core packages must not import filesystem or child_process I/O; use Ring 0 ports from @causoryn/domain/ports.",
            },
            {
              name: "fs/promises",
              message:
                "Ring 1 pure core packages must not import filesystem or child_process I/O; use Ring 0 ports from @causoryn/domain/ports.",
            },
            {
              name: "child_process",
              message:
                "Ring 1 pure core packages must not import filesystem or child_process I/O; use Ring 0 ports from @causoryn/domain/ports.",
            },
          ],
          patterns: [
            ...DEEP_IMPORT_PATTERNS,
            {
              group: ["@causoryn/adapter-*"],
              message:
                "Ring 1 pure core packages may not import adapters, storage-sqlite, indexing, or delivery packages.",
            },
            {
              group: ["fs/*", "child_process/*"],
              message:
                "Ring 1 pure core packages must not import filesystem or child_process I/O; use Ring 0 ports from @causoryn/domain/ports.",
            },
          ],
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
  // Production 500-line cap (tests exempt); Wave 2/4 will delete the allowlist.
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
  {
    files: WAVE_0_MAX_LINES_ALLOWLIST,
    rules: {
      "max-lines": "off",
    },
  },
);
