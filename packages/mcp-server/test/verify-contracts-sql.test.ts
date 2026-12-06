import { describe, expect, it } from "vitest";

import {
  SERVICE_PATH,
  SERVICE_TS,
  registerFixtureCleanup,
  setup,
  verifyContracts,
  writeFile,
} from "./support/verify-contracts-fixture.js";

/**
 * The discovery diagnostics of a spec text are part of the comparison. SQL
 * change events (DROP COLUMN, RENAME COLUMN, RENAME TO) exist ONLY as diagnostics of the target side, so a
 * check that drops them cannot see a destructive migration. Each test builds a real git repository and runs
 * the real tool.
 */

registerFixtureCleanup();

const INIT_PATH = "db/001_init.sql";
const INIT_SQL = "CREATE TABLE orders (id INTEGER PRIMARY KEY, amount INTEGER NOT NULL, currency TEXT);\n";
const BASE = { [INIT_PATH]: INIT_SQL, [SERVICE_PATH]: SERVICE_TS };

function breaking(data: { readonly contractDrift: readonly { readonly compatibility: string }[] }): number {
  return data.contractDrift.filter((entry) => entry.compatibility === "breaking_candidate").length;
}

describe("SQL change events reach the verify_change contracts check", () => {
  it("an ALTER TABLE ... DROP COLUMN appended to the table's own file is a breaking candidate and blocks", async () => {
    const fixture = setup("sql-drop-appended", BASE);
    writeFile(fixture.root, INIT_PATH, `${INIT_SQL}ALTER TABLE orders DROP COLUMN amount;\n`);

    const { data } = await verifyContracts(fixture, { envelopeStatus: "any" });

    expect(data.checks.contracts.specs).toEqual([
      { relativePath: INIT_PATH, change: "modified", classification: "classified" },
    ]);
    expect(breaking(data)).toBeGreaterThanOrEqual(1);
    expect(data.verdict).toBe("blocking_findings");
    expect(data.checks.contracts.limitations.join("\n")).not.toMatch(/ALTER TABLE/);
  }, 120_000);

  it("an ALTER TABLE ... RENAME COLUMN appended to the table's own file is a breaking candidate", async () => {
    const fixture = setup("sql-rename-appended", BASE);
    writeFile(fixture.root, INIT_PATH, `${INIT_SQL}ALTER TABLE orders RENAME COLUMN amount TO total;\n`);

    const { data } = await verifyContracts(fixture, { envelopeStatus: "any" });

    expect(breaking(data)).toBeGreaterThanOrEqual(1);
    expect(data.verdict).toBe("blocking_findings");
  }, 120_000);

  it("a new migration file that only drops a column is a classified breaking candidate and blocks", async () => {
    const fixture = setup("sql-drop-migration", BASE);
    writeFile(fixture.root, "db/002_drop.sql", "ALTER TABLE orders DROP COLUMN amount;\n");

    const { data } = await verifyContracts(fixture, { envelopeStatus: "any" });

    expect(data.checks.contracts.specs).toEqual([
      { relativePath: "db/002_drop.sql", change: "added", classification: "classified" },
    ]);
    expect(breaking(data)).toBeGreaterThanOrEqual(1);
    expect(data.contractDrift.map((entry) => entry.summary).join("\n")).toMatch(/column-dropped/);
    expect(data.verdict).toBe("blocking_findings");
  }, 120_000);

  it("a new migration file that renames the table is a breaking candidate too", async () => {
    const fixture = setup("sql-rename-table", BASE);
    writeFile(fixture.root, "db/003_rename.sql", "ALTER TABLE orders RENAME TO purchases;\n");

    const { data } = await verifyContracts(fixture, { envelopeStatus: "any" });

    expect(breaking(data)).toBeGreaterThanOrEqual(1);
    expect(data.verdict).toBe("blocking_findings");
  }, 120_000);

  it("no SQL text from the spec is copied into the limitations or the notes", async () => {
    const fixture = setup("sql-no-echo", BASE);
    writeFile(fixture.root, "db/002_drop.sql", "ALTER TABLE orders DROP COLUMN amount;\n");

    const { envelope, data } = await verifyContracts(fixture, { envelopeStatus: "any" });

    // The drift record carries the engine's finding text (printable and bounded by the core); the check's own
    // limitations and the envelope warnings never repeat the diagnostic message.
    const text = [...data.checks.contracts.limitations, ...envelope.warnings].join("\n");
    expect(text).not.toMatch(/DROP COLUMN|ALTER TABLE|amount/);
  }, 120_000);

  it("a spec with no SQL event stays evaluated with no drift (no false positive)", async () => {
    const fixture = setup("sql-quiet", BASE);
    writeFile(fixture.root, INIT_PATH, `${INIT_SQL}-- a comment\n`);

    const { data } = await verifyContracts(fixture, { envelopeStatus: "any" });

    expect(breaking(data)).toBe(0);
    expect(data.checks.contracts.status).toBe("evaluated");
  }, 120_000);
});
