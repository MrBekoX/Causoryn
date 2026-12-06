/**
 * Built-in language health for `causoryn doctor`: Java, Kotlin and PHP are
 * analyzed by a worker that ships inside the package (the tree-sitter worker
 * bundle, the runtime wasm and one grammar file per language), so they need no
 * toolchain on the machine. This check is read-only. It looks at the files
 * below `dist/` of the package root (and of the staged runtime copy when one
 * exists) and reports a missing or changed file by its file name, never by a
 * path.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  BUILT_IN_LANGUAGE_IDS,
  type BuiltInLanguageId,
  type DoctorBuiltInLanguageStatus,
} from "./types.js";

export interface TreeSitterAssetPin {
  readonly bytes: number;
  readonly sha256: string;
}

/**
 * Size and SHA-256 of the files the worker loads from `dist/tree-sitter/`.
 * These values are the pins of `native/tree-sitter-worker/grammars.lock.json`;
 * a test keeps the two in step.
 */
export const TREE_SITTER_ASSET_PINS = {
  "web-tree-sitter.wasm": {
    bytes: 210688,
    sha256: "488beeff7adb7fd7e21e97cc29a43dc6d031977755eda892d6d96c7f456cfdec",
  },
  "tree-sitter-java.wasm": {
    bytes: 414641,
    sha256: "4fdeac4ca6ca089f06c6f7e562abcac1733cd465728cc7031ebb73c2019122c4",
  },
  "tree-sitter-kotlin.wasm": {
    bytes: 3441042,
    sha256: "7009d69453bc8735e438b2818a633efb21c88f99782769abba60dffedfab73f7",
  },
  "tree-sitter-php.wasm": {
    bytes: 1059543,
    sha256: "481279390e8643a5072d86662c393961102ee97f69feaedf34082a3a88f223ec",
  },
} as const satisfies Readonly<Record<string, TreeSitterAssetPin>>;

type TreeSitterAssetName = keyof typeof TREE_SITTER_ASSET_PINS;

const WORKER_BUNDLE_NAME = "tree-sitter-worker.mjs";

const GRAMMAR_FILE: Readonly<Record<BuiltInLanguageId, TreeSitterAssetName>> = {
  java: "tree-sitter-java.wasm",
  kotlin: "tree-sitter-kotlin.wasm",
  php: "tree-sitter-php.wasm",
};

type FileProblem = "missing" | "not-regular" | "size" | "hash";

const PROBLEM_TEXT: Readonly<Record<FileProblem, string>> = {
  missing: "is missing",
  "not-regular": "is not a regular file",
  size: "was changed (its size differs from the pinned value)",
  hash: "was changed (its SHA-256 differs from the pinned value)",
};

/** A pinned file is read only when its size already matches the pin, so no oversized file is loaded. */
function checkPinnedFile(filePath: string, pin: TreeSitterAssetPin): FileProblem | null {
  let size: number;
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile()) return "not-regular";
    size = stat.size;
  } catch {
    return "missing";
  }
  if (size !== pin.bytes) return "size";
  try {
    const digest = createHash("sha256").update(readFileSync(filePath)).digest("hex");
    return digest === pin.sha256 ? null : "hash";
  } catch {
    return "missing";
  }
}

function checkPresentFile(filePath: string): FileProblem | null {
  try {
    return lstatSync(filePath).isFile() ? null : "not-regular";
  } catch {
    return "missing";
  }
}

interface RootProblems {
  readonly shared: readonly string[];
  readonly grammar: Readonly<Record<BuiltInLanguageId, string | null>>;
}

function describeProblem(name: string, problem: FileProblem, suffix: string): string {
  return `${name} ${PROBLEM_TEXT[problem]}${suffix}`;
}

function inspectRoot(rootDir: string, suffix: string): RootProblems {
  const distDir = path.join(rootDir, "dist");
  const assetsDir = path.join(distDir, "tree-sitter");
  const shared: string[] = [];
  const bundleProblem = checkPresentFile(path.join(distDir, WORKER_BUNDLE_NAME));
  if (bundleProblem !== null) shared.push(describeProblem(WORKER_BUNDLE_NAME, bundleProblem, suffix));
  const runtimeProblem = checkPinnedFile(
    path.join(assetsDir, "web-tree-sitter.wasm"),
    TREE_SITTER_ASSET_PINS["web-tree-sitter.wasm"],
  );
  if (runtimeProblem !== null) shared.push(describeProblem("web-tree-sitter.wasm", runtimeProblem, suffix));
  const grammar = {} as Record<BuiltInLanguageId, string | null>;
  for (const id of BUILT_IN_LANGUAGE_IDS) {
    const name = GRAMMAR_FILE[id];
    const problem = checkPinnedFile(path.join(assetsDir, name), TREE_SITTER_ASSET_PINS[name]);
    grammar[id] = problem === null ? null : describeProblem(name, problem, suffix);
  }
  return { shared, grammar };
}

/**
 * Inspects the shipped tree-sitter files of `packageRoot` and, when given, of the
 * staged runtime copy. Every language gets the shared problems (worker bundle,
 * runtime wasm) plus the problem of its own grammar file.
 */
export function inspectBuiltInLanguages(
  packageRoot: string,
  stagedRuntimeDir: string | null,
): Record<BuiltInLanguageId, DoctorBuiltInLanguageStatus> {
  const roots = [inspectRoot(packageRoot, "")];
  if (stagedRuntimeDir !== null) roots.push(inspectRoot(stagedRuntimeDir, " (staged runtime copy)"));
  const out = {} as Record<BuiltInLanguageId, DoctorBuiltInLanguageStatus>;
  for (const id of BUILT_IN_LANGUAGE_IDS) {
    const problems: string[] = [];
    for (const root of roots) {
      problems.push(...root.shared);
      const own = root.grammar[id];
      if (own !== null) problems.push(own);
    }
    out[id] =
      problems.length === 0
        ? {
            id,
            toolchainRequired: false,
            status: "ok",
            mode: "built-in",
            problems,
            detail: `${GRAMMAR_FILE[id]} and the worker files are present and unchanged`,
          }
        : {
            id,
            toolchainRequired: false,
            status: "warn",
            mode: "l0-l1-fallback",
            problems,
            detail: `${problems.join("; ")} — this language falls back to L0/L1 file-level analysis until the package is reinstalled`,
          };
  }
  return out;
}

export function hasBuiltInLanguageWarn(
  languages: Readonly<Record<BuiltInLanguageId, DoctorBuiltInLanguageStatus>>,
): boolean {
  return BUILT_IN_LANGUAGE_IDS.some((id) => languages[id].status === "warn");
}
