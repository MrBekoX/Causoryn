/**
 * The host tells the worker when the request is incomplete (a file was withheld), and the worker
 * then never proves a resolution by the absence of a closer candidate. The scenario is a PHP
 * function that lives in a file the host withholds (its name holds a zero width space): the
 * namespaced call must not be resolved to the global function of the same name as a verified edge.
 *
 * The adapter is the real host adapter and the worker is the production bundle, built from the
 * sources by the global setup.
 */
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { analyzePhpWorkspace } from "../adapters/jvm-php/src/index.js";
import { removeTempDirs } from "../adapters/jvm-php/test/helpers/stub-workers.js";
import { WORKER_DIST_DIR } from "./helpers/tree-sitter-worker-process.js";

afterEach(() => {
  removeTempDirs();
});

const WORKER_PATH = path.join(WORKER_DIST_DIR, "worker.mjs");

const NAMESPACED_HELPERS = "<?php\nnamespace Shop;\nfunction format($x) { return $x; }\n";
const GLOBAL_HELPERS = '<?php\nfunction format($x) { return "g"; }\n';
const CHECKOUT = "<?php\nnamespace Shop;\nclass Checkout {\n  function run() { return format(1); }\n}\n";

function callEdgesTo(result: Awaited<ReturnType<typeof analyzePhpWorkspace>>, target: string) {
  return result.edges.filter((edge) => edge.kind === "CALLS" && edge.to.qualifiedName === target);
}

describe("a withheld file makes the request incomplete", () => {
  it("does not prove the global function: the call to format() is heuristic, not verified", async () => {
    const result = await analyzePhpWorkspace({
      workspaceId: "ws-incomplete",
      files: [
        { path: "src/Shop/helpers​.php", content: NAMESPACED_HELPERS },
        { path: "src/global.php", content: GLOBAL_HELPERS },
        { path: "src/Shop/Checkout.php", content: CHECKOUT },
      ],
      options: { workerPath: WORKER_PATH },
    });
    expect(result.workerAvailable).toBe(true);
    expect(result.state).toBe("partial");
    expect(result.warnings.join("\n")).toContain("was not sent to the PHP worker");
    const edges = callEdgesTo(result, "format");
    expect(edges).toHaveLength(1);
    expect(edges[0]?.from.qualifiedName).toBe(String.raw`Shop\Checkout.run`);
    expect(edges[0]?.resolution).toBe("heuristic");
  });

  it("keeps the verified edge when every file was sent", async () => {
    const result = await analyzePhpWorkspace({
      workspaceId: "ws-complete",
      files: [
        { path: "src/global.php", content: GLOBAL_HELPERS },
        { path: "src/Shop/Checkout.php", content: CHECKOUT },
      ],
      options: { workerPath: WORKER_PATH },
    });
    expect(result.state).toBe("ready");
    const edges = callEdgesTo(result, "format");
    expect(edges).toHaveLength(1);
    expect(edges[0]?.resolution).toBe("verified");
  });
});
