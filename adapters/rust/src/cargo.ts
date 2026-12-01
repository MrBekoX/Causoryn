/**
 * cargo toolchain helpers — @causoryn/adapter-rust (M1-Rust).
 *
 * Public facade re-exporting environment/path resolution (`cargo-env.ts`),
 * build execution (`cargo-build.ts`), and isolated staged builds
 * (`cargo-staged-build.ts`).
 */
export {
  buildToolEnv,
  CARGO_ENV_ALLOWLIST,
  isCargoAvailable,
  isSafeAbsoluteDirPath,
  isSafeCommandPath,
  resolveCargoExecutable,
  resolveCargoHomeDir,
  WORKER_ENV_ALLOWLIST,
} from "./cargo-env.js";
export type { CargoResolutionOptions } from "./cargo-env.js";
export {
  DEFAULT_BUILD_OUTPUT_MAX_CHARS,
  runCargoBuild,
} from "./cargo-build.js";
export type {
  CargoBuildOutcome,
  CargoSpawnFunction,
} from "./cargo-build.js";
export {
  buildRustWorkerFromStagedSource,
} from "./cargo-staged-build.js";
export type {
  StagedRustWorkerBuildInput,
  StagedRustWorkerBuildOutcome,
} from "./cargo-staged-build.js";
