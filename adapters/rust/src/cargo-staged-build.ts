/**
 * Staged Rust worker build (outside the analyzed workspace) —
 * @causoryn/adapter-rust (M1-Rust).
 *
 * The worker crate is copied into a fresh private directory under `cacheRoot`,
 * declared as its own Cargo `[workspace]` root, built with `--locked`, hashed
 * inside the staging directory, copied (never hardlinked) to a temporary
 * sibling, verified against the staged digest, and atomically renamed into
 * place.
 */
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { isFullyQualifiedPath, isWithinUntrustedRoots } from "@causoryn/sidecar-ipc";
import { runCargoBuild, type CargoSpawnFunction } from "./cargo-build.js";
import { isSafeCommandPath } from "./cargo-env.js";
import {
  hashRegularFileNoFollow,
  preparePrivateDirectory,
  untrustedToolchainConfigAbove,
} from "./file-integrity.js";
import { WORKER_BINARY_NAME } from "./types.js";

/**
 * Path with symlinks resolved for its nearest existing ancestor (the
 * remaining, not yet existing segments are appended lexically).
 */
function realpathOfNearestExisting(target: string): string {
  let current = resolve(target);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return rest.length === 0 ? real : join(real, ...rest.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(target);
      rest.push(basename(current));
      current = parent;
    }
  }
}

function insideUntrusted(target: string, untrustedRoots: readonly string[]): boolean {
  return (
    isWithinUntrustedRoots(target, untrustedRoots) ||
    isWithinUntrustedRoots(realpathOfNearestExisting(target), untrustedRoots)
  );
}

/** Copies regular files of `srcDir` into `destDir` recursively (symlinks are skipped). */
function copyRegularTree(srcDir: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const from = join(srcDir, entry.name);
    const to = join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyRegularTree(from, to);
    } else if (entry.isFile()) {
      copyFileSync(from, to, fsConstants.COPYFILE_EXCL);
    }
  }
}

/** A `[workspace]` table header line (TOML allows blanks inside the brackets and a trailing comment). */
const WORKSPACE_TABLE_HEADER = /^[ \t]*\[[ \t]*workspace[ \t]*\][ \t]*(?:#.*)?$/m;

/**
 * Makes the staged crate its own workspace root (security finding F11).
 * Without a `[workspace]` table cargo searches the parent directories of the
 * manifest for a `Cargo.toml` with `[workspace]` and adopts the first one as the
 * workspace root, whose `[patch]` and `Cargo.lock` then govern the build
 * (https://doc.rust-lang.org/cargo/reference/workspaces.html, "The members and
 * exclude fields"; manifest.html#the-workspace-field: "inferred as the first
 * Cargo.toml with [workspace] upwards in the filesystem"). A `[workspace]` table
 * in the package's own manifest makes it the root package, so that search never
 * starts and nothing above the cache directory can join the build. Only the
 * private staged copy is changed; the shipped manifest (and with it the source
 * fingerprint of the integrity pin) stays as it is.
 */
function declareStagedWorkspaceRoot(stagedManifestPath: string): void {
  const manifest = readFileSync(stagedManifestPath, "utf8");
  if (WORKSPACE_TABLE_HEADER.test(manifest)) return;
  const separator = manifest.length === 0 || manifest.endsWith("\n") ? "" : "\n";
  // The copy keeps the shipped file's mode, which is read-only in a package
  // installed read-only (a global prefix owned by another account, a locked-down
  // image; on Windows the read-only attribute). The staged copy is our own
  // private file, so it is made writable before the table is added.
  chmodSync(stagedManifestPath, 0o600);
  appendFileSync(
    stagedManifestPath,
    `${separator}\n# Added by Causoryn to the staged copy: this crate is its own workspace root.\n[workspace]\n`,
    "utf8",
  );
}

function copyRegularFileIfPresent(from: string, to: string): void {
  const st = (() => {
    try {
      return lstatSync(from);
    } catch {
      return null;
    }
  })();
  if (st !== null && st.isFile()) {
    copyFileSync(from, to, fsConstants.COPYFILE_EXCL);
  }
}

export interface StagedRustWorkerBuildInput {
  /** The packaged worker crate's Cargo.toml (read only; never built in place). */
  readonly sourceManifestPath: string;
  /** Causoryn-controlled cache directory (must be outside the workspace). */
  readonly cacheRoot: string;
  /** Where the freshly built binary is COPIED to (never hardlinked). */
  readonly destinationBinaryPath: string;
  /** Analyzed workspace root(s). */
  readonly untrustedRoots: readonly string[];
  readonly timeoutMs: number;
  readonly cargoHomeDir?: string | null;
  readonly cargoExecutable?: string;
  readonly outputMaxChars?: number;
  readonly spawnFn?: CargoSpawnFunction;
  /**
   * Toolchain configuration files (`.cargo/config.toml`, `rust-toolchain.toml`)
   * in or below this directory are the user's own; default os.homedir().
   * See untrustedToolchainConfigAbove.
   */
  readonly trustedConfigRoot?: string | null;
}

export interface StagedRustWorkerBuildOutcome {
  readonly ok: boolean;
  /** destinationBinaryPath when ok; otherwise null. */
  readonly binaryPath: string | null;
  /**
   * SHA-256 of the bytes the build produced, computed in the private
   * staging directory before they were moved into place; null when not ok.
   */
  readonly binarySha256: string | null;
  /** English diagnostic when not ok. */
  readonly detail: string;
}

/**
 * Builds the Rust worker from a STAGED copy of its crate (Cargo.toml,
 * Cargo.lock, build.rs, src/**) inside a fresh directory under `cacheRoot`:
 * cargo's cwd is that directory, `--manifest-path` and `--target-dir` point
 * inside it and `--locked` is used. cargo config discovery and rustup's
 * toolchain-file discovery both walk the cwd's ancestors, so building in the
 * package directory (e.g. <repo>/node_modules/...) would read the analyzed
 * repository's `.cargo/config.toml` / `rust-toolchain.toml`. The staged
 * manifest declares its own `[workspace]` table, so cargo never adopts a
 * `Cargo.toml` above the cache as the workspace root (declareStagedWorkspaceRoot).
 * Every build uses
 * a new target directory, and the output is copied (not linked) to the
 * destination, so the result is always freshly produced bytes. The cache,
 * staging and destination directories are private to the current user
 * (POSIX 0700, see preparePrivateDirectory); the produced binary is hashed
 * in the staging directory, the copy is checked against that hash and only
 * then renamed into place. Refuses to build when the cache directory is
 * inside the analyzed workspace.
 */
export async function buildRustWorkerFromStagedSource(
  input: StagedRustWorkerBuildInput,
): Promise<StagedRustWorkerBuildOutcome> {
  const fail = (detail: string): StagedRustWorkerBuildOutcome => ({
    ok: false,
    binaryPath: null,
    binarySha256: null,
    detail,
  });
  for (const [label, value] of [
    ["worker manifest path", input.sourceManifestPath],
    ["Rust build cache directory", input.cacheRoot],
    ["worker binary destination", input.destinationBinaryPath],
  ] as const) {
    if (!isSafeCommandPath(value) || !isFullyQualifiedPath(value)) {
      return fail(`Rust worker build refused: the ${label} must be a safe absolute path (got: ${value})`);
    }
  }
  for (const target of [input.cacheRoot, dirname(input.destinationBinaryPath)]) {
    if (insideUntrusted(target, input.untrustedRoots)) {
      return fail(
        `Rust worker build refused: the build cache directory (${target}) is inside the analyzed workspace; ` +
          "set CAUSORYN_RUST_TARGET_DIR to a directory outside the workspace",
      );
    }
  }
  const sourceDir = dirname(input.sourceManifestPath);
  const sourceManifest = lstatSync(input.sourceManifestPath, { throwIfNoEntry: false });
  if (sourceManifest === undefined || !sourceManifest.isFile()) {
    return fail(`Rust worker manifest not found: ${input.sourceManifestPath}`);
  }

  const stagingParent = join(input.cacheRoot, "staging");
  for (const dir of [input.cacheRoot, stagingParent, dirname(input.destinationBinaryPath)]) {
    const problem = preparePrivateDirectory(dir, true);
    if (problem !== null) {
      return fail(
        `Rust worker build refused: the build cache directory cannot be trusted: ${problem}; ` +
          "set CAUSORYN_RUST_TARGET_DIR to a directory owned by the current user",
      );
    }
  }

  let stagingDir: string;
  try {
    stagingDir = mkdtempSync(join(stagingParent, "build-"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return fail(`Rust worker build staging directory could not be created: ${detail}`);
  }
  const cleanup = (): void => {
    try {
      rmSync(stagingDir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // best effort
    }
  };
  if (insideUntrusted(stagingDir, input.untrustedRoots)) {
    cleanup();
    return fail(`Rust worker build refused: the staging directory resolves inside the analyzed workspace (${stagingDir})`);
  }
  // cargo and rustup read configuration from every ancestor of their cwd.
  const foreignConfig = untrustedToolchainConfigAbove(
    stagingDir,
    input.trustedConfigRoot !== undefined ? input.trustedConfigRoot : homedir(),
  );
  if (foreignConfig !== null) {
    cleanup();
    return fail(
      `Rust worker build refused: cargo would read ${foreignConfig}, a toolchain configuration file above the build ` +
        "directory that is not owned by the current user; remove it or set CAUSORYN_RUST_TARGET_DIR to a directory below your home directory",
    );
  }

  try {
    copyRegularFileIfPresent(input.sourceManifestPath, join(stagingDir, "Cargo.toml"));
    copyRegularFileIfPresent(join(sourceDir, "Cargo.lock"), join(stagingDir, "Cargo.lock"));
    copyRegularFileIfPresent(join(sourceDir, "build.rs"), join(stagingDir, "build.rs"));
    copyRegularTree(join(sourceDir, "src"), join(stagingDir, "src"));
    declareStagedWorkspaceRoot(join(stagingDir, "Cargo.toml"));
  } catch (error) {
    cleanup();
    const detail = error instanceof Error ? error.message : String(error);
    return fail(`Rust worker crate could not be staged for the build: ${detail}`);
  }

  const targetDir = join(stagingDir, "target");
  const build = await runCargoBuild({
    manifestPath: join(stagingDir, "Cargo.toml"),
    targetDir,
    timeoutMs: input.timeoutMs,
    untrustedRoots: input.untrustedRoots,
    ...(input.cargoExecutable !== undefined ? { cargoExecutable: input.cargoExecutable } : {}),
    ...(input.cargoHomeDir !== undefined ? { cargoHomeDir: input.cargoHomeDir } : {}),
    ...(input.outputMaxChars !== undefined ? { outputMaxChars: input.outputMaxChars } : {}),
    ...(input.spawnFn !== undefined ? { spawnFn: input.spawnFn } : {}),
  });
  if (build.status !== 0) {
    cleanup();
    const tail =
      build.spawnError ||
      build.stderr.trim().slice(-300) ||
      build.stdout.trim().slice(-300) ||
      "(no output)";
    return fail(`cargo build failed (exit=${String(build.status ?? "unknown")}): ${tail}`);
  }

  const builtBinary = join(targetDir, "debug", WORKER_BINARY_NAME);
  const built = lstatSync(builtBinary, { throwIfNoEntry: false });
  if (built === undefined || !built.isFile()) {
    cleanup();
    return fail(`cargo build succeeded but the worker binary was not produced: ${builtBinary}`);
  }
  // Hashed inside the private staging directory, before anything is moved.
  const builtHash = hashRegularFileNoFollow(builtBinary);
  if (builtHash === null) {
    cleanup();
    return fail(`cargo build succeeded but the worker binary could not be read: ${builtBinary}`);
  }

  // Copy (never hardlink) into place: write a temporary sibling, check it
  // against the produced bytes, then rename.
  const tmpBinary = `${input.destinationBinaryPath}.tmp-${String(process.pid)}-${randomBytes(6).toString("hex")}`;
  try {
    copyFileSync(builtBinary, tmpBinary, fsConstants.COPYFILE_EXCL);
    // Owner-only permissions regardless of the umask (a group-writable cached
    // binary is not trusted, see untrustedFileReason).
    if (process.platform !== "win32") chmodSync(tmpBinary, 0o700);
    const copiedHash = hashRegularFileNoFollow(tmpBinary);
    if (copiedHash === null || copiedHash.sha256 !== builtHash.sha256) {
      throw new Error("the copied binary does not match the produced bytes");
    }
    renameSync(tmpBinary, input.destinationBinaryPath);
  } catch (error) {
    rmSync(tmpBinary, { force: true });
    cleanup();
    const detail = error instanceof Error ? error.message : String(error);
    return fail(`freshly built Rust worker binary could not be copied into the cache: ${detail}`);
  }
  cleanup();
  return {
    ok: true,
    binaryPath: input.destinationBinaryPath,
    binarySha256: builtHash.sha256,
    detail: "",
  };
}
