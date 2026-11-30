/**
 * Pre-import Node.js runtime version guard (>= 24, K-021 / F-P2-04).
 *
 * Zero external dependencies: runs before loading native addons or Node 24
 * APIs so unsupported runtimes exit cleanly with code 2 and a clear stderr
 * diagnostic while preserving strict stdout hygiene for MCP JSON-RPC.
 *
 * `checkSupportedNodeVersion` only reports the result, for a caller that
 * refuses in its own way (the plugin launcher answers the host's first
 * JSON-RPC request with the reason); `assertSupportedNodeVersion` exits.
 */

/**
 * @returns {{ ok: true, major: number } | { ok: false, message: string }}
 */
export function checkSupportedNodeVersion(
  nodeVersion = process.versions.node,
  minMajor = 24,
) {
  const cleaned = String(nodeVersion ?? "").trim().replace(/^v/i, "");
  const majorStr = cleaned.split(".")[0] ?? "0";
  const major = Number.parseInt(majorStr, 10);
  if (Number.isFinite(major) && major >= minMajor) {
    return { ok: true, major };
  }
  return {
    ok: false,
    message: `Unsupported Node.js version (${cleaned || "unknown"}). Causoryn requires Node.js >= ${String(minMajor)}.`,
  };
}

export function assertSupportedNodeVersion(
  nodeVersion = process.versions.node,
  minMajor = 24,
) {
  const result = checkSupportedNodeVersion(nodeVersion, minMajor);
  if (!result.ok) {
    process.stderr.write(`[causoryn] ${result.message}\n`);
    process.exit(2);
  }
  return { ok: true, major: result.major };
}
