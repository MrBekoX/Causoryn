import { describe, expect, it } from "vitest";

import {
  checkContractCompatibility,
  discoverSqlContracts,
  type ContractCompatibilityFinding,
  type DiscoveryOutput,
} from "../src/index.js";

const CREATE = [
  "CREATE TABLE orders (",
  "  id INTEGER NOT NULL,",
  "  amount NUMERIC NOT NULL",
  ");",
].join("\n");

function findingsOf(output: ReturnType<typeof checkContractCompatibility>): ContractCompatibilityFinding[] {
  return output.evaluations.flatMap((evaluation) => [...evaluation.findings]);
}

describe("SQL RENAME classification (gate 7c)", () => {
  const base = discoverSqlContracts("ws", "db/001_create.sql", CREATE);

  it("RENAME COLUMN removes the old name for existing readers: breaking_candidate naming old -> new", () => {
    const target = discoverSqlContracts(
      "ws",
      "db/002_rename.sql",
      "ALTER TABLE orders RENAME COLUMN amount TO amount_minor;",
    );
    const report = checkContractCompatibility(base, target);
    const renamed = findingsOf(report).find((entry) => entry.ruleId === "column-renamed");
    expect(renamed?.classification).toBe("breaking_candidate");
    expect(renamed?.property).toBe("amount");
    expect(renamed?.summary).toContain('"amount"');
    expect(renamed?.summary).toContain('"amount_minor"');
    expect(renamed?.summary).toContain("orders");
    expect(report.classification).toBe("breaking_candidate");
  });

  it("RENAME TO (table rename) is breaking_candidate and names the new table", () => {
    const target = discoverSqlContracts("ws", "db/002_rename.sql", "ALTER TABLE orders RENAME TO orders_v2;");
    const report = checkContractCompatibility(base, target);
    const renamed = findingsOf(report).find((entry) => entry.ruleId === "table-renamed");
    expect(renamed?.classification).toBe("breaking_candidate");
    expect(renamed?.summary).toContain('"orders"');
    expect(renamed?.summary).toContain('"orders_v2"');
    expect(report.classification).toBe("breaking_candidate");
  });

  it("a rename whose target cannot be determined stays unknown with that reason", () => {
    const target: DiscoveryOutput = {
      contracts: base.contracts,
      diagnostics: [
        {
          relativePath: "db/002_rename.sql",
          code: "contracts/sql-rename-column",
          message: "ALTER TABLE orders RENAME COLUMN amount",
          line: 1,
        },
      ],
    };
    const renamed = findingsOf(checkContractCompatibility(base, target)).find(
      (entry) => entry.ruleId === "column-renamed",
    );
    expect(renamed?.classification).toBe("unknown");
    expect(renamed?.summary).toContain("cannot be determined");
  });

  it("a table rename diagnostic without a target name is unknown", () => {
    const target: DiscoveryOutput = {
      contracts: base.contracts,
      diagnostics: [
        {
          relativePath: "db/002_rename.sql",
          code: "contracts/sql-rename-table",
          message: "ALTER TABLE orders RENAME TO",
          line: 1,
        },
      ],
    };
    const renamed = findingsOf(checkContractCompatibility(base, target)).find(
      (entry) => entry.ruleId === "table-renamed",
    );
    expect(renamed?.classification).toBe("unknown");
  });

  it("a hostile diagnostic message (host-supplied DiscoveryOutput) is bounded work and never throws", () => {
    // Long whitespace runs and a repeated keyword are the classic backtracking
    // shapes; only the first 1024 characters of a message are ever matched.
    const hostile = `ALTER TABLE orders RENAME${" ".repeat(400_000)}COLUMN${" ".repeat(400_000)}x`;
    const target: DiscoveryOutput = {
      contracts: base.contracts,
      diagnostics: [
        { relativePath: "db/002_rename.sql", code: "contracts/sql-rename-column", message: hostile, line: 1 },
        { relativePath: "db/002_rename.sql", code: "contracts/sql-rename-table", message: `RENAME ${"RENAME ".repeat(100_000)}`, line: 2 },
        { relativePath: "db/002_rename.sql", code: "contracts/sql-drop-column", message: `DROP${" ".repeat(500_000)}!`, line: 3 },
      ],
    };
    const started = Date.now();
    const findings = findingsOf(checkContractCompatibility(base, target));
    expect(Date.now() - started).toBeLessThan(5_000);
    const renamed = findings.find((entry) => entry.ruleId === "column-renamed");
    expect(renamed?.classification).toBe("unknown");
    // The unreadable-target summary quotes at most a short head of the message.
    expect((renamed?.summary ?? "").length).toBeLessThan(400);
  });

  it("an unattached rename (no matching table pair) is still reported as breaking_candidate", () => {
    const orphan = discoverSqlContracts(
      "ws",
      "db/003_other.sql",
      "ALTER TABLE customers RENAME COLUMN name TO full_name;",
    );
    const emptyBase: DiscoveryOutput = { contracts: [], diagnostics: [] };
    const report = checkContractCompatibility(emptyBase, { contracts: [], diagnostics: orphan.diagnostics });
    expect(report.unattachedFindings.map((entry) => [entry.ruleId, entry.classification])).toEqual([
      ["column-renamed", "breaking_candidate"],
    ]);
  });
});
