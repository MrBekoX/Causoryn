import { describe, expect, it } from "vitest";

import {
  INDEX_TRUNCATED_CODE,
  contractIndexingPort,
} from "@causoryn/contracts";
import { GraphRepositoryError } from "@causoryn/domain/ports";
import type { IndexDiagnostic } from "@causoryn/indexing";

import { baseInventoryHashes, contractCoverageGaps } from "../src/tools/verify/contract-coverage.js";
import { openApiFor } from "./support/verify-contracts-fixture.js";

/**
 * The structured coverage gaps of the contracts check. Pure functions: no file system, no git.
 */

function diagnostic(code: string, relativePath: string): IndexDiagnostic {
  return { relativePath, code, message: `raw message for ${relativePath} that must never be echoed`, line: 7 };
}

const SAME = new Map([
  ["specs/a.yaml", "sha256:a"],
  ["specs/b.yaml", "sha256:b"],
]);

/** The base inventory is a thunk: it is read only when a path diagnostic needs it. */
function inventory(base: ReadonlyMap<string, string> | undefined, target: ReadonlyMap<string, string>) {
  return { base: () => base, target };
}

describe("contractCoverageGaps: structured diagnostics, fixed text", () => {
  it("the truncation code the check reads is the one the contract index really emits", () => {
    const first = { relativePath: "specs/a.yaml", text: openApiFor("alpha"), contentHash: "sha256:a" };
    const second = { relativePath: "specs/b.yaml", text: openApiFor("beta"), contentHash: "sha256:b" };
    const result = contractIndexingPort.indexContracts({
      workspaceId: "default",
      specFiles: [first, second],
      sourceFiles: [],
      symbols: [],
      limits: { maxSpecFiles: 1 },
    });
    const truncated = result.diagnostics.filter((entry) => entry.code === INDEX_TRUNCATED_CODE);
    expect(truncated).toHaveLength(1);
    expect(truncated[0]?.relativePath).toBe("");
    expect(INDEX_TRUNCATED_CODE).toBe("contracts/index-truncated");
  });

  it("a contracts/* failure on a changed file is a gap with the code and a count, never the path or the message", () => {
    const gaps = contractCoverageGaps(
      [diagnostic("contracts/limit-exceeded", "specs/a.yaml"), diagnostic("contracts/limit-exceeded", "specs/b.yaml")],
      inventory(new Map([["specs/a.yaml", "sha256:old"], ["specs/b.yaml", "sha256:old"]]), SAME),
    );
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toContain("contracts/limit-exceeded");
    expect(gaps[0]).toContain("2 spec file(s)");
    expect(gaps.join("\n")).not.toMatch(/specs\/|a\.yaml|b\.yaml|raw message/);
  });

  it("every contracts/* failure code counts, including one this module has never heard of", () => {
    for (const code of [
      "contracts/spec-invalid",
      "contracts/spec-yaml-invalid",
      "contracts/spec-json-invalid",
      "contracts/unsupported-spec",
      "contracts/depth-exceeded",
      "contracts/invalid-input",
      "contracts/file-not-authorized",
      "contracts/a-code-added-next-year",
    ]) {
      const gaps = contractCoverageGaps(
        [diagnostic(code, "specs/a.yaml")],
        inventory(new Map([["specs/a.yaml", "sha256:old"]]), SAME),
      );
      expect(gaps.join("\n"), code).toContain(code);
    }
  });

  it("a failure on a file whose inventory hash did not change is not a gap", () => {
    const gaps = contractCoverageGaps([diagnostic("contracts/limit-exceeded", "specs/a.yaml")], inventory(new Map([["specs/a.yaml", "sha256:a"]]), SAME));
    expect(gaps).toEqual([]);
  });

  it("a failure on a file that is new in the working tree (no base hash) is a gap", () => {
    const gaps = contractCoverageGaps([diagnostic("contracts/spec-invalid", "specs/b.yaml")], inventory(new Map([["specs/a.yaml", "sha256:a"]]), SAME));
    expect(gaps).toHaveLength(1);
  });

  it("a pathless contracts/* diagnostic (the whole index failed) always counts", () => {
    const gaps = contractCoverageGaps([diagnostic("contracts/index-failed", "")], inventory(SAME, SAME));
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toContain("contracts/index-failed");
    expect(gaps[0]).toContain("without a file path");
  });

  it("the truncation code gives the truncation gap, and it names the code", () => {
    const gaps = contractCoverageGaps([diagnostic(INDEX_TRUNCATED_CODE, "")], inventory(SAME, SAME));
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatch(/hit its caps/);
    expect(gaps[0]).toContain(INDEX_TRUNCATED_CODE);
  });

  it("a FILE NAME that contains the truncation code is not the truncation gap (no substring matching)", () => {
    const gaps = contractCoverageGaps(
      [diagnostic("contracts/spec-invalid", `specs/${INDEX_TRUNCATED_CODE}.yaml`)],
      inventory(new Map(), new Map([[`specs/${INDEX_TRUNCATED_CODE}.yaml`, "sha256:x"]])),
    );
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).not.toMatch(/hit its caps/);
    expect(gaps[0]).not.toContain("index-truncated");
  });

  it("diagnostics of other layers (typescript, csharp) are ignored", () => {
    const gaps = contractCoverageGaps(
      [diagnostic("typescript/parse-error", "src/a.ts"), diagnostic("csharp/x", "")],
      inventory(SAME, SAME),
    );
    expect(gaps).toEqual([]);
  });

  it("an unknown base inventory fails closed: every path diagnostic counts, and the text says why", () => {
    const gaps = contractCoverageGaps([diagnostic("contracts/limit-exceeded", "specs/a.yaml")], inventory(undefined, SAME));
    expect(gaps).toHaveLength(2);
    expect(gaps.join("\n")).toMatch(/latest published snapshot/);
    expect(gaps.join("\n")).not.toContain("specs/a.yaml");
  });

  it("the same diagnostics in another order give the same gaps", () => {
    const list = [
      diagnostic("contracts/spec-invalid", "specs/b.yaml"),
      diagnostic("contracts/limit-exceeded", "specs/a.yaml"),
      diagnostic("contracts/index-failed", ""),
    ];
    const hashes = inventory(new Map<string, string>(), SAME);
    expect(contractCoverageGaps([...list].reverse(), hashes)).toEqual(contractCoverageGaps(list, hashes));
  });

  it("the base inventory is read lazily: never without a contracts/* diagnostic that has a file path", () => {
    const calls = { count: 0 };
    const counting = {
      base: () => {
        calls.count += 1;
        return new Map<string, string>();
      },
      target: SAME,
    };
    contractCoverageGaps([], counting);
    contractCoverageGaps([diagnostic("typescript/parse-error", "src/a.ts")], counting);
    contractCoverageGaps([diagnostic("contracts/index-failed", ""), diagnostic(INDEX_TRUNCATED_CODE, "")], counting);
    expect(calls.count).toBe(0);
  });

  it("the base inventory is read at most once, however many path diagnostics there are", () => {
    const calls = { count: 0 };
    const counting = {
      base: () => {
        calls.count += 1;
        return new Map<string, string>();
      },
      target: SAME,
    };
    contractCoverageGaps(
      [
        diagnostic("contracts/limit-exceeded", "specs/a.yaml"),
        diagnostic("contracts/spec-invalid", "specs/b.yaml"),
        diagnostic("contracts/spec-invalid", "specs/c.yaml"),
      ],
      counting,
    );
    expect(calls.count).toBe(1);
  });

  it("sorts the gaps by code point order, not by locale", () => {
    const gaps = contractCoverageGaps(
      [diagnostic("contracts/zz-late", "specs/a.yaml"), diagnostic("contracts/Zz-upper", "specs/b.yaml")],
      inventory(new Map(), SAME),
    );
    expect(gaps.map((gap) => /(contracts\/[\w-]+)/.exec(gap)?.[1])).toEqual(["contracts/Zz-upper", "contracts/zz-late"]);
  });
});

describe("baseInventoryHashes: the files table counts only when it belongs to the base snapshot", () => {
  const FILES = [
    { workspaceId: "default", relativePath: "specs/a.yaml", contentHash: "sha256:a", sizeBytes: 1, updatedAt: "t" },
    { workspaceId: "default", relativePath: "specs/b.yaml", contentHash: "sha256:b", sizeBytes: 1, updatedAt: "t" },
  ];

  it("uses the lightweight meta for the id and never hydrates the snapshot", () => {
    const calls: string[] = [];
    const stub = {
      getLatestSnapshotMeta: () => {
        calls.push("meta");
        return { snapshotId: "snap-1" };
      },
      getLatestPublished: () => {
        calls.push("published");
        return undefined;
      },
      listFiles: () => {
        calls.push("files");
        return FILES;
      },
    };
    const hashes = baseInventoryHashes(stub as never, "default", "snap-1");
    expect(hashes?.get("specs/a.yaml")).toBe("sha256:a");
    expect(calls).toEqual(["meta", "files"]);
  });

  it("is unknown (undefined) when the latest snapshot is another one, and the files table is not read", () => {
    const calls: string[] = [];
    const stub = {
      getLatestSnapshotMeta: () => ({ snapshotId: "snap-2" }),
      getLatestPublished: () => undefined,
      listFiles: () => {
        calls.push("files");
        return FILES;
      },
    };
    expect(baseInventoryHashes(stub as never, "default", "snap-1")).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("falls back to getLatestPublished when the repository has no meta read", () => {
    const calls: string[] = [];
    const stub = {
      getLatestPublished: () => {
        calls.push("published");
        return { snapshot: { meta: { id: "snap-1" } } };
      },
      listFiles: () => {
        calls.push("files");
        return FILES;
      },
    };
    expect(baseInventoryHashes(stub as never, "default", "snap-1")?.size).toBe(2);
    expect(calls).toEqual(["published", "files"]);
  });

  it("is unknown when there is no published snapshot at all, or the table cannot be read", () => {
    expect(
      baseInventoryHashes({ getLatestPublished: () => undefined, listFiles: () => FILES } as never, "default", "snap-1"),
    ).toBeUndefined();
    const failing = {
      getLatestSnapshotMeta: () => ({ snapshotId: "snap-1" }),
      listFiles: () => {
        throw new GraphRepositoryError("graph/unknown-workspace", "Unknown workspace: default");
      },
    };
    expect(baseInventoryHashes(failing as never, "default", "snap-1")).toBeUndefined();
  });

  it("a failure that is not a repository error is a bug and propagates", () => {
    const broken = {
      getLatestSnapshotMeta: () => ({ snapshotId: "snap-1" }),
      listFiles: () => {
        throw new TypeError("bug");
      },
    };
    expect(() => baseInventoryHashes(broken as never, "default", "snap-1")).toThrow(TypeError);
  });
});
