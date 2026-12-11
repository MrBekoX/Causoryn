import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CORE_TOOL_NAMES, SERVER_VERSION, TOOL_NAMES } from "../packages/mcp-server/src/version.js";
import { CLONE_MAX_ATTEMPTS } from "./security-release/helpers/bundle-client.js";
import { buildFixtureModel } from "./bench-release/fixture.js";
import { findDocumentPrivacyLeaks } from "./helpers/leak-scan.js";

/**
 * Sprint-7 F8+F9 release dokümantasyon doğrulama testi.
 *
 * Kapsam: docs/architecture.md (güncel paket haritası), docs/tool-contracts.md
 * (29 araç sözleşme tablosu), docs/compatibility-matrix.md (host × sonuç
 * matrisi), CHANGELOG.md (Keep a Changelog, 0.1.0 sürüm kararı) ve
 * docs/implementation-status.md (tüm fazların nihai dürüst tablosu).
 *
 * Testler salt okunurdur — depoya hiçbir şey yazılmaz (ADR-008). TOOL_NAMES ve
 * SERVER_VERSION derlenen sunucu kaynağından
 * (packages/mcp-server/src/version.js) import edilir: doküman iddiaları
 * YAYIMLANAN gerçek araç kümesiyle çapraz doğrulanır (ADR-010: doküman
 * yayımlanmamış bir aracı tanıtamaz).
 */

const DOC_PATHS = {
  architecture: fileURLToPath(
    new URL("../docs/architecture.md", import.meta.url),
  ),
  toolContracts: fileURLToPath(
    new URL("../docs/tool-contracts.md", import.meta.url),
  ),
  compatibility: fileURLToPath(
    new URL("../docs/compatibility-matrix.md", import.meta.url),
  ),
  changelog: fileURLToPath(new URL("../CHANGELOG.md", import.meta.url)),
  status: fileURLToPath(
    new URL("../docs/implementation-status.md", import.meta.url),
  ),
  claudeDoc: fileURLToPath(
    new URL("../docs/hosts/claude-code.md", import.meta.url),
  ),
  codexDoc: fileURLToPath(new URL("../docs/hosts/codex.md", import.meta.url)),
  antigravityDoc: fileURLToPath(
    new URL("../docs/hosts/antigravity.md", import.meta.url),
  ),
  zcodeHostDoc: fileURLToPath(
    new URL("../docs/hosts/zcode.md", import.meta.url),
  ),
  docsIndexTr: fileURLToPath(new URL("../docs/README.md", import.meta.url)),
  docsIndexEn: fileURLToPath(new URL("../docs/en/README.md", import.meta.url)),
  cliConfigTr: fileURLToPath(
    new URL("../docs/cli-and-configuration.md", import.meta.url),
  ),
  langAnalyzersTr: fileURLToPath(
    new URL("../docs/language-analyzers.md", import.meta.url),
  ),
  zcodeReadme: fileURLToPath(
    new URL("../integrations/zcode/causoryn/README.md", import.meta.url),
  ),
  zcodeMarketplace: fileURLToPath(
    new URL(
      "../integrations/zcode/.claude-plugin/marketplace.json",
      import.meta.url,
    ),
  ),
  rootPkg: fileURLToPath(new URL("../package.json", import.meta.url)),
} as const;

function readDoc(name: keyof typeof DOC_PATHS): string {
  const p = DOC_PATHS[name];
  expect(existsSync(p), "release dokümanı diskte olmalı").toBe(true);
  return readFileSync(p, "utf8");
}

/**
 * Benchmark medyanını KELİME SINIRLI eşler (denetim bulgusu, düşük):
 * düz substring `includes("5.3 ms")` sentetik "15.3 ms"i de yakalar ve
 * `includes("10.7")` "110.7"yi de eşler. `(?<!\d)5\.3(?!\d) ms` deseni
 * her iki yanlış-pozitifi dışarıda bırakır (Node 24 / V8 lookbehind).
 */
function medianRegex(median: string): RegExp {
  const escaped = median.replace(".", "\\.");
  return new RegExp(`(?<!\\d)${escaped}(?!\\d) ms`);
}

/**
 * tool-contracts.md sözleşme tablolarındaki `causoryn_*` araç adlarını çıkarır.
 * Yalnızca "## Çekirdek" ve "## Wiki" sözleşme bölümleri taranır; dosyanın
 * DIĞER tabloları (yazma izin matrisi vb.) bu ayrıştırıcıya girmez.
 */
function parseToolContractsTable(text: string): string[] {
  const listed: string[] = [];
  let inContractTable = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("## ")) {
      inContractTable = line.startsWith("## Çekirdek") || line.startsWith("## Wiki");
      continue;
    }
    if (!inContractTable) continue;
    const m = line.match(/^\|\s*`?(causoryn_[a-z_0-9]+)`?\s*\|/);
    if (m !== null && m[1] !== undefined) listed.push(m[1]);
  }
  return listed;
}

/** compatibility-matrix.md tablo satırını host adına göre bulur. */
function matrixRowFor(text: string, host: string): string | undefined {
  return text
    .split("\n")
    .find(
      (l) =>
        l.match(/^\|/) !== null &&
        l.includes(host) &&
        l.match(/^\|\s*-{3,}/) === null,
    );
}

describe("F8: release doküman envanteri — tüm dosyalar var", () => {
  it("docs/architecture.md, tool-contracts.md, compatibility-matrix.md mevcut", () => {
    expect(existsSync(DOC_PATHS.architecture)).toBe(true);
    expect(existsSync(DOC_PATHS.toolContracts)).toBe(true);
    expect(existsSync(DOC_PATHS.compatibility)).toBe(true);
  });

  it("CHANGELOG.md ve docs/implementation-status.md mevcut", () => {
    expect(existsSync(DOC_PATHS.changelog)).toBe(true);
    expect(existsSync(DOC_PATHS.status)).toBe(true);
  });

  it("docs/hosts/: 4 host kılavuzu mevcut (claude-code.md, codex.md, antigravity.md, zcode.md)", () => {
    expect(existsSync(DOC_PATHS.claudeDoc)).toBe(true);
    expect(existsSync(DOC_PATHS.codexDoc)).toBe(true);
    expect(existsSync(DOC_PATHS.antigravityDoc)).toBe(true);
    expect(existsSync(DOC_PATHS.zcodeHostDoc)).toBe(true);
  });

  it("docs/ ana indeks, CLI/konfigürasyon, 5-dil analizör rehberleri ve ZCode marketplace belgeleri mevcut", () => {
    expect(existsSync(DOC_PATHS.docsIndexTr)).toBe(true);
    expect(existsSync(DOC_PATHS.docsIndexEn)).toBe(true);
    expect(existsSync(DOC_PATHS.cliConfigTr)).toBe(true);
    expect(existsSync(DOC_PATHS.langAnalyzersTr)).toBe(true);
    expect(existsSync(DOC_PATHS.zcodeReadme)).toBe(true);
    expect(existsSync(DOC_PATHS.zcodeMarketplace)).toBe(true);
    const marketplace = JSON.parse(
      readFileSync(DOC_PATHS.zcodeMarketplace, "utf8"),
    ) as { plugins?: Array<{ name?: string; version?: string }> };
    expect(marketplace.plugins?.[0]?.name).toBe("causoryn");
  });
});

describe("F8: docs/tool-contracts.md — TOOL_NAMES ile birebir küme eşitliği", () => {
  it("tablo TAM OLARAK TOOL_NAMES'teki aracı içerir (eksik/fazla yok)", () => {
    const text = readDoc("toolContracts");
    const listed = parseToolContractsTable(text);
    expect(listed).toHaveLength(TOOL_NAMES.length);
    expect([...listed].sort()).toEqual([...TOOL_NAMES].sort());
  });

  it("standart envelope ve hata kodu bölümünü taşıyor (TŞ §10.1 sabit set referansı)", () => {
    const text = readDoc("toolContracts");
    expect(text).toContain("schemaVersion");
    expect(text).toContain("WORKSPACE_NOT_AUTHORIZED");
    expect(text).toContain("CONTRACT_PARSE_FAILED");
  });
});

describe("NEGATİF: tool-contracts.md yayımlanmamış araç reklamlayamaz", () => {
  it("tablodaki her araç adı TOOL_NAMES üyesidir (boş/hayali araç yok — ADR-010)", () => {
    const text = readDoc("toolContracts");
    const listed = parseToolContractsTable(text);
    const known = new Set<string>(TOOL_NAMES);
    const unknown = listed.filter((t) => !known.has(t));
    expect(unknown).toEqual([]);
  });

  it("causoryn_refresh_index full ve incremental modlarını, scope açık reddini ve B7 Partial sınırını belgeler (ADR-010)", () => {
    const text = readDoc("toolContracts");
    const row = text
      .split("\n")
      .find((l) => l.startsWith("| `causoryn_refresh_index`"));
    expect(row).toBeTruthy();
    expect(row).toContain("full");
    expect(row).toContain("incremental");
    expect(row).toContain("scope");
  });
});

describe("F8: docs/compatibility-matrix.md — host × sonuç matrisi", () => {
  it("dört host satırı içerir: Claude Code, Codex, ZCode, Antigravity", () => {
    const text = readDoc("compatibility");
    for (const host of ["Claude Code", "Codex", "ZCode", "Antigravity"]) {
      expect(matrixRowFor(text, host), "host satırı eksik").toBeTruthy();
    }
  });

  it("araç sayısını yayımlanan katalogla aynı tutar (29)", () => {
    const text = readDoc("compatibility");
    expect(text).toContain("29");
    expect(text).toContain(String(TOOL_NAMES.length));
  });

  it("stdout temizliği kolonunu taşır (kırmızı kural 4)", () => {
    const text = readDoc("compatibility");
    expect(text.toLowerCase()).toContain("stdout");
    expect(text.toLowerCase()).toContain("stderr");
  });
});

describe("NEGATİF: compatibility-matrix.md koşulmayan hostu geçmiş sayamaz", () => {
  it("Antigravity satırı canlı oturum kanıtını taşır ve gerçekten koşulmayanı NOT RUN bırakır; PASS iddiası YOK (TŞ §22 + kırmızı kural 5)", () => {
    const text = readDoc("compatibility");
    const row = matrixRowFor(text, "Antigravity");
    expect(row).toBeTruthy();
    // Canlı agy oturumları koşuldu (agy 1.5.16 ve 1.5.20); satır bunu kanıtla söylemeli.
    expect(row).toContain("agy` 1.5.20");
    expect(row).toContain("causoryn_find_symbols");
    expect(row).toContain("causoryn_map_system");
    expect(row).toContain("agy plugin uninstall");
    // Gerçekten koşulmayanlar NOT RUN kalır: macOS ve depo kökü plugin'inin canlı kurulumu.
    expect(row).toMatch(/NOT RUN/i);
    expect(row).toMatch(/macOS[^|]*NOT RUN|NOT RUN[^|]*macOS/);
    expect(row).not.toMatch(/PASS/i);
    // Bayat ifadeler geri gelemez.
    expect(row).not.toContain("canlı bir Antigravity oturumu oturum açmış bir hesap gerektirir, koşulmadı");
    expect(row).not.toContain("`agy plugin install/list` ve host içi araç keşfi koşulmadı");
    expect(row).not.toContain("agy` smoke hâlâ koşulmadı");
  });

  it("ZCode satırı gerçek GUI kurulumu iddia etmez (yalnızca manifest doğrulama — kırmızı kural 6)", () => {
    const text = readDoc("compatibility");
    const row = matrixRowFor(text, "ZCode");
    expect(row).toBeTruthy();
    expect(row).toMatch(/manifest/i);
  });

  it("kök allowRoots yetkisi, sır ve tek-dosya dağıtım iddiası YOK", () => {
    const text = readDoc("compatibility");
    expect(text).not.toMatch(
      /allowRoots["']?\s*:\s*\[\s*["']?(\/|[A-Za-z]:[\/\\]?)["']?\s*\]/,
    );
    expect(text).not.toMatch(
      /(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|Bearer [A-Za-z0-9._-]{20,})/,
    );
    expect(text).not.toMatch(
      /(tek[- ]dosya dağıt|single[- ]file (distribution|bundle))/i,
    );
  });
});

/**
 * Returns the body of one CHANGELOG version section (`## [<version>] ...` up to
 * the next `## [` heading), failing loudly if the heading is missing.
 */
function changelogSection(text: string, version: string): string {
  const normalized = text.replace(/\r\n/g, "\n");
  const heading = `## [${version}]`;
  const start = normalized.indexOf(heading);
  expect(start, `CHANGELOG must contain a "${heading}" heading`).toBeGreaterThanOrEqual(0);
  const next = normalized.indexOf("\n## [", start + heading.length);
  return normalized.slice(start, next === -1 ? undefined : next);
}

/** Returns one `### <title>` subsection of a CHANGELOG version section. */
function changelogSubsection(section: string, title: string): string {
  const heading = `\n### ${title}\n`;
  const start = section.indexOf(heading);
  expect(start, `CHANGELOG section must contain "### ${title}"`).toBeGreaterThanOrEqual(0);
  const next = section.indexOf("\n### ", start + heading.length);
  return section.slice(start, next === -1 ? undefined : next);
}

describe("F9 / K-022: sürüm kararı — 0.3.0 Pre-1.0 (1.0.0 DEĞİL)", () => {
  it("CHANGELOG.md Keep a Changelog formatında, [0.6.0]..[0.2.0] - tarih ve tarihsel [0.1.0] - tarih girişli", () => {
    const text = readDoc("changelog");
    expect(text).toContain("Keep a Changelog");
    expect(text).toMatch(/^## \[0\.6\.0\] - 2026-12-10$/m);
    expect(text).toMatch(/^## \[0\.5\.3\] - \d{4}-\d{2}-\d{2}$/m);
    expect(text).toMatch(/^## \[0\.5\.2\] - \d{4}-\d{2}-\d{2}$/m);
    expect(text).toMatch(/^## \[0\.5\.1\] - \d{4}-\d{2}-\d{2}$/m);
    expect(text).toMatch(/^## \[0\.5\.0\] - \d{4}-\d{2}-\d{2}$/m);
    expect(text).toMatch(/^## \[0\.4\.0\] - \d{4}-\d{2}-\d{2}$/m);
    expect(text).toMatch(/^## \[0\.3\.2\] - \d{4}-\d{2}-\d{2}$/m);
    expect(text).toMatch(/^## \[0\.3\.1\] - \d{4}-\d{2}-\d{2}$/m);
    expect(text).toMatch(/^## \[0\.3\.0\] - \d{4}-\d{2}-\d{2}$/m);
    expect(text).toMatch(/^## \[0\.2\.4\] - \d{4}-\d{2}-\d{2}$/m);
    expect(text).toMatch(/^## \[0\.2\.3\] - \d{4}-\d{2}-\d{2}$/m);
    expect(text).toMatch(/^## \[0\.2\.2\] - \d{4}-\d{2}-\d{2}$/m);
    expect(text).toMatch(/^## \[0\.2\.1\] - \d{4}-\d{2}-\d{2}$/m);
    expect(text).toMatch(/^## \[0\.2\.0\] - \d{4}-\d{2}-\d{2}$/m);
    expect(text).toMatch(/^## \[0\.1\.0\] - \d{4}-\d{2}-\d{2}$/m);
  });

  it("kök package.json version === SERVER_VERSION === 0.6.0 (karar üç yüzeyde tutarlı)", () => {
    const pkg = JSON.parse(readFileSync(DOC_PATHS.rootPkg, "utf8")) as {
      version?: string;
    };
    expect(pkg.version).toBe("0.6.0");
    expect(pkg.version).toBe(SERVER_VERSION);
  });

  it("the release rationale is written in the CHANGELOG [0.3.0] Release Decision (pre-1.0 honesty policy, explicitly NOT 1.0.0, gates in [Unreleased]) with the breaking change and its migration path", () => {
    const text = readDoc("changelog");
    const section = changelogSection(text, "0.3.0");

    // Release Decision: states the pre-1.0 honesty policy, refuses 1.0.0 explicitly,
    // names the version surfaces kept in sync, and points to the open gates.
    const decision = changelogSubsection(section, "Release Decision");
    expect(decision).toMatch(/\*\*`0\.3\.0` is a Pre-1\.0 release — explicitly NOT `1\.0\.0`\.\*\*/);
    expect(decision).toMatch(/breaking/i);
    expect(decision).toContain("SERVER_VERSION");
    expect(decision).toContain("package.json");
    expect(decision).toContain("`[Unreleased]`");

    // The breaking default-surface change is named with both numbers, and the
    // migration path to the legacy names is spelled out (flag + env var).
    const breaking = changelogSubsection(section, "Breaking Changes");
    expect(breaking).toMatch(/29 to 11 tools/);
    for (const tool of CORE_TOOL_NAMES) {
      expect(breaking, `Breaking Changes must list core tool ${tool}`).toContain(`\`${tool}\``);
    }
    const migration = changelogSubsection(section, "Migration");
    expect(migration).toContain("--tool-profile full");
    expect(migration).toContain("CAUSORYN_TOOL_PROFILE=full");
    expect(migration).toContain("--output-schema full");
    expect(migration).toContain(`all ${String(TOOL_NAMES.length)} legacy names`);

    // The open 1.0.0 gates stay under [Unreleased], not under a released version.
    const unreleased = changelogSection(text, "Unreleased");
    expect(unreleased).toMatch(/^### Remaining 1\.0\.0 Release Gates/m);
    expect(section).not.toMatch(/^### Remaining 1\.0\.0 Release Gates/m);
  });
});

describe("0.6.0 sürüm kararı — Pre-1.0 minor (1.0.0 DEĞİL)", () => {
  it("[0.6.0] Release Decision: 1.0.0 değil, minor bump nedeni, fp4, analyzer 0.2.0, derive segmenti, değişmeyen yüzeyler ve canlı koşu NOT RUN", () => {
    const text = readDoc("changelog");
    const section = changelogSection(text, "0.6.0");
    expect(text).toMatch(/^## \[0\.6\.0\] - 2026-12-10$/m);
    const decision = changelogSubsection(section, "Release Decision");
    expect(decision).toMatch(/\*\*`0\.6\.0` is a Pre-1\.0 minor release — explicitly NOT `1\.0\.0`\.\*\*/);
    for (const token of [
      "Java, Kotlin and PHP",
      "`fp3` to `fp4`",
      "derive=contracts2+modules2",
      "`0.1.0` to `0.2.0`",
      "rebuilds every index once",
      "`schemaVersion` (`2.0`) is unchanged",
      "`LIMIT_EXCEEDED`",
      "`INVALID_ARGUMENT`",
      "`@modelcontextprotocol/server` 2.4.0",
      "`@modelcontextprotocol/sdk` 1.32.2",
      "`server/discover`",
      "`-32602`",
      "Apache-2.0",
      "SERVER_VERSION",
      "package.json",
      "`NOT RUN`",
      "`[Unreleased]`",
    ]) {
      expect(decision, `[0.6.0] Release Decision: ${token}`).toContain(token);
    }
    // The first subsection of the release is the Release Decision.
    expect(section.indexOf("\n### ")).toBe(section.indexOf("\n### Release Decision"));
  });

  it("[Unreleased] no longer lists the SDK upgrade as planned; the SDK v2 work is in [0.6.0]", () => {
    const text = readDoc("changelog");
    const unreleased = text.slice(text.indexOf("## [Unreleased]"), text.indexOf("## [0.6.0]"));
    expect(unreleased).not.toContain("planned on a separate branch");
    expect(unreleased).not.toMatch(/SDK upgrade from v1/);
    const section = changelogSection(text, "0.6.0");
    expect(section).toContain("The server runs on the MCP TypeScript SDK v2 and answers both protocol eras");
    expect(section).toContain("An unknown tool name is now a JSON-RPC protocol error");
  });

  it("[Unreleased] yalnızca 1.0.0 kapılarını taşır; sürüm bölümleri [0.6.0] altındadır", () => {
    const text = readDoc("changelog");
    const unreleased = changelogSection(text, "Unreleased");
    expect(unreleased).toMatch(/^### Remaining 1\.0\.0 Release Gates/m);
    for (const heading of ["Added", "Changed", "Fixed", "Security", "Known limits", "Documentation"]) {
      expect(unreleased, `[Unreleased] must not carry ### ${heading}`).not.toMatch(new RegExp(`^### ${heading}$`, "m"));
    }
    const section = changelogSection(text, "0.6.0");
    expect(section).not.toMatch(/^### Remaining 1\.0\.0 Release Gates/m);
    for (const heading of ["Added", "Changed", "Fixed", "Security", "Known limits", "Documentation"]) {
      expect(section, `[0.6.0] must carry ### ${heading}`).toMatch(new RegExp(`^### ${heading}$`, "m"));
    }
  });
});

describe("NEGATİF: 1.0.0 yayımlanmış ilan EDİLEMEZ (ADR-010)", () => {
  it("CHANGELOG'da yayımlanmış 1.0.0 sürüm başlığı YOK", () => {
    const text = readDoc("changelog");
    expect(text).not.toMatch(/^## \[1\.0\.0\]/m);
  });

  it("implementation-status.md B7 hâlâ Partial olarak raporlanır (Done yükseltmesi yok)", () => {
    const text = readDoc("status");
    expect(text).toMatch(/\| B7 \|[^\n]*\*\*Partial\*\*/);
  });
});

describe("F8: docs/architecture.md güncel paket haritası", () => {
  it("Faz D/E paketleri ve host/app/native bileşenleri tabloda", () => {
    const text = readDoc("architecture");
    for (const pkg of [
      "`packages/contracts`",
      "`packages/preflight`",
      "`packages/verification`",
      "`packages/wiki`",
      "`apps/visualizer`",
      "`native/roslyn-worker`",
    ]) {
      expect(text).toContain(pkg);
    }
  });

  it("bayat olusturulmayan-paketler iddiası kaldırılmış", () => {
    const text = readDoc("architecture");
    expect(text).not.toContain("OLUŞTURULMAYAN");
  });
});

describe("F8: docs/implementation-status.md — Sprint 7 final bölümü", () => {
  it("Sprint 7 bölümü + F8/F9 karar kaydı taşıyor", () => {
    const text = readDoc("status");
    expect(text).toMatch(/^## Sprint 7 — Faz F: Cross-host Release/m);
    expect(text).toContain("F9");
    expect(text).toContain("0.1.0");
    expect(text).toContain("Sprint 7 açık kalemleri");
  });
});

/**
 * F8 FİNAL turu (2026-11-10): Faz F'nin ikinci koşum dalgası
 * (60735ff bundle, 1d2a450 host dokümanları, e3d0bc2 security/benchmark)
 * host CLI sürümlerini, F6 test sayılarını ve F7 ölçüm medyanlarını
 * GÜNCELLEDİ. Bu blok, b85ffff'te yazılan F8 dokümanlarının bayat
 * iddialarla (claude 2.1.319, F6 26/26, 2026-11-08 medyanları) GERİ
 * GELMEMESİNİ kilitleyen sürüm-kapısıdır. Pinlenen sayılar docs/benchmarks.md
 * 2026-11-10 koşumu ve docs/security-pass.md final turuyla aynıdır; yeni bir
 * benchmark/güvenlik turu bu değerleri değiştirirse bu test ve dokümanlar
 * birlikte güncellenir.
 */
describe("F8 FİNAL turu (2026-11-10 yeniden doğrulama) — bayat iddia geri gelemez", () => {
  it("compatibility-matrix final host koşumlarını yansıtır: güncel claude iddiası 2.1.322; bayat 'CLI 2.1.319' iddiası YOK (tarihsel anım serbest)", () => {
    const text = readDoc("compatibility");
    expect(text).toContain("2026-11-10");
    expect(text).toContain("**2.1.322**");
    const claudeRow = matrixRowFor(text, "Claude Code");
    expect(claudeRow).toBeTruthy();
    expect(claudeRow).toMatch(/2\.1\.322/);
    expect(claudeRow).not.toMatch(/CLI 2\.1\.319/);
  });

  it("compatibility-matrix F6/F7 kanıtları final değerlerle güncel: 32/32 + 36/36 + 5 spawn oturumu + npm run bench + 2026-11-10 medyanları", () => {
    const text = readDoc("compatibility");
    expect(text).toContain("32/32");
    expect(text).toContain("**36/36**");
    expect(text).toContain("5 bağımsız spawn");
    expect(text).toContain("npm run bench");
    expect(text).toMatch(medianRegex("11.8"));
    expect(text).toMatch(medianRegex("13.0"));
    expect(text).toMatch(medianRegex("10.7"));
  });

  it("CHANGELOG [0.1.0] benchmark medyanları docs/benchmarks.md final koşumuyla aynı; bayat 2026-11-08 medyanları YOK", () => {
    const text = readDoc("changelog");
    expect(text).toMatch(medianRegex("11.8"));
    expect(text).toMatch(medianRegex("13.0"));
    expect(text).toMatch(medianRegex("10.7"));
    expect(text).not.toMatch(medianRegex("5.3"));
    expect(text).not.toMatch(medianRegex("8.2"));
    expect(text).not.toMatch(medianRegex("5.7"));
    expect(text).toContain("5 independent spawn");
    expect(text).not.toContain("4 independent spawn");
  });

  it("implementation-status Sprint 7 final dal koşumlarını taşır: F6 32/32, F7 yeni medyan + cold index, claude 2.1.322, final commit'ler 60735ff/e3d0bc2", () => {
    const text = readDoc("status");
    expect(text).toContain("32/32");
    expect(text).toContain("16370.3");
    expect(text).toContain("11.8");
    expect(text).toContain("2.1.322");
    expect(text).toContain("60735ff");
    expect(text).toContain("e3d0bc2");
    expect(text).toContain("2026-11-10");
  });

  it("docs/architecture.md build sözleşmesi benchmark ayrışmasını beyan eder (npm run bench + tests/bench-release dışlaması)", () => {
    const text = readDoc("architecture");
    expect(text).toContain("npm run bench");
    expect(text).toContain("tests/bench-release");
  });
});

/**
 * DENETİM DÖNGÜSÜ (bulgu, orta): implementation-status.md Sprint 7 açık
 * kalemleri madde 6, "F9 sayımının 12 kaleminin CHANGELOG [Unreleased]
 * 1.0.0 kapılarına işlendiğini" iddia eder. Bu blok o çapraz referansı
 * pinler: [Unreleased] bölümü F9 sayımındaki HER kalemi bir bullet'ta
 * taşımak zorundadır. Kırmızı koşum, eksik kalemlerin (wiki yüzey
 * boşlukları, visualizer, bundle fidelity, per-file parse reuse, SQL
 * rename) somut eksik listesiydi — dokümanlar güncellenince yeşile döner.
 */
describe("DENETİM DÖNGÜSÜ: CHANGELOG [Unreleased] 1.0.0 kapıları F9 sayımını eksiksiz kapsar", () => {
  function unreleasedSection(): string {
    const text = readDoc("changelog");
    const start = text.indexOf("## [Unreleased]");
    // [Unreleased] holds only the 1.0.0 gates; the features it used to list ship in [0.6.0].
    // The span from [Unreleased] to the previous release covers both, as before the bump.
    const release = text.indexOf("## [0.6.0]");
    const end = text.indexOf("## [0.5.3]");
    expect(start, "## [Unreleased] başlığı olmalı").toBeGreaterThanOrEqual(0);
    expect(release, "## [0.6.0] başlığı olmalı").toBeGreaterThan(start);
    expect(end, "## [0.5.3] başlığı olmalı").toBeGreaterThan(release);
    return text.slice(start, end);
  }

  it("F9 kalemi 9 — wiki yüzey boşlukları: wiki_search filtreleri + WIKI_NOTE_CONFLICT kaydı + incremental yayım yeniden yazımı", () => {
    const u = unreleasedSection();
    expect(u).toMatch(/wiki_search|wiki arama/i);
    expect(u).toMatch(/WIKI_NOTE_CONFLICT/);
    expect(u).toMatch(/incremental wiki|link\/FTS/i);
  });

  it("F9 kalemi 11 — visualizer: gerçek tarayıcı koşusu + viewer HTML MCP yüzeyi", () => {
    const u = unreleasedSection();
    expect(u).toMatch(/visualizer/i);
    expect(u).toMatch(/browser|MCP surface/i);
  });

  it("F9 kalemi 12 — bundle fidelity: default lib .d.ts → partial düşüşü", () => {
    const u = unreleasedSection();
    expect(u).toMatch(/default lib|\.d\.ts/i);
  });

  it("F9 kalem 5 alt kalemi — per-file incremental indexing ve kalem 7 alt kalemi — SQL rename → unknown", () => {
    const u = unreleasedSection();
    expect(u).toMatch(/file_facts|per-file/i);
    expect(u).toMatch(/SQL RENAME|rename/i);
  });
});

/**
 * DENETİM DÖNGÜSÜ (bulgu, düşük): medyan assertion'larının hassasiyeti.
 * Eski yaklaşım düz substring'ti; "15.3 ms" dizesi "5.3 ms"i İÇERİR ve
 * "110.7" dizesi "10.7"yi İÇERİR — yani gelecekteki meşru bir medyan
 * yanlış kırmızıya düşerdi. Bu blok kusuru sentetik dizeyle kanıtlar ve
 * medianRegex'in kelime-sınırlı davranışını pinler.
 */
describe("DENETİM DÖNGÜSÜ: medyan regex'i kelime-sınırlıdır (sentetik kanıt)", () => {
  it("eski substring yaklaşımı '15.3 ms'i yanlış yakalardı; medianRegex yakalamaz", () => {
    // Kusur kanıtı: includes tabanlı eski yaklaşım false-pozitif üretir.
    expect("15.3 ms".includes("5.3 ms")).toBe(true);
    // Düzeltilmiş davranış: kelime-sınırlı regex dışarıda bırakır.
    expect(medianRegex("5.3").test("15.3 ms")).toBe(false);
    expect(medianRegex("5.3").test("5.3 ms")).toBe(true);
    expect(medianRegex("5.3").test("5.31 ms")).toBe(false);
  });

  it("eski substring '110.7'de '10.7'yi eşlerdi; medianRegex eşlemez", () => {
    expect("110.7".includes("10.7")).toBe(true);
    expect(medianRegex("10.7").test("110.7 ms")).toBe(false);
    expect(medianRegex("10.7").test("10.7 ms")).toBe(true);
  });
});

/**
 * DENETİM DÖNGÜSÜ (güvenlik analisti bulgusu, düşük): docs/security-pass.md
 * "korunan klon disiplini" satırı cloneBundleTo'nun yeniden deneme sayısını
 * "3 denemeli" yazıyordu; kod 5'ti (tests/security-release/helpers/
 * bundle-client.ts — "eski 3 denemelik" yorumu 3'ün bayat sayı olduğunu
 * teyit eder). Kanıt dokümanındaki mekanizma doğruydu, sayı kodla
 * uyuşmuyordu. Bu blok doküman iddiasını kodun yayımlanmış sabitiyle
 * (CLONE_MAX_ATTEMPTS) çapraz pinler: deneme sayısı hangi yönde değişirse
 * doküman + bu test birlikte güncellenmek zorundadır (ADR-010 — kanıt
 * dokümanı kodun yayımlanan değerinden sapan bir sayı taşıyamaz).
 */
describe("DENETİM DÖNGÜSÜ: security-pass.md klon yeniden deneme sayısı kodla uyumlu", () => {
  it("docs/security-pass.md cloneBundleTo 'N denemeli' iddiası CLONE_MAX_ATTEMPTS ile birebir", () => {
    const text = readFileSync(
      fileURLToPath(new URL("../docs/security-pass.md", import.meta.url)),
      "utf8",
    );
    const claim = text.match(/cloneBundleTo[^\n]*?(\d+) denemeli/);
    expect(claim, "korunan klon disiplini satırı 'N denemeli' iddiası taşımalı").not.toBeNull();
    const statedAttempts = Number(claim?.[1]);
    expect(Number.isNaN(statedAttempts), "iddia sayısal olmalı").toBe(false);
    expect(statedAttempts).toBe(CLONE_MAX_ATTEMPTS);
  });
});

/**
 * DENETİM DÖNGÜSÜ (bağımsız denetçi bulguları, düşük): (1) docs/benchmarks.md
 * fixture sha256 literali hiçbir testle sabitlenmemişti — benchmark.test.ts
 * yalnızca koşum-içi determinizmi kanıtlıyor (modelAgain.hash ===
 * report.fixtureHash; ikisi de yeniden hesaplanır), fixture üreticisi
 * değişirse kanıt dokümanındaki literal sessizce bayatlıyordu
 * (CLONE_MAX_ATTEMPTS piniyle aynı bayatlık sınıfı). Bu blok literali GERÇEK
 * üretici çıktısıyla (buildFixtureModel(1000).hash) çapraz pinler; medyan ve
 * soğuk indeks satırları da release-docs kapsamına alınır (benchmarks.md bu
 * dosyada hiç okunmuyordu). (2) security-pass.md scanForCredentials satır
 * aralığı CLONE_MAX_ATTEMPTS bloğu eklenince kaymıştı; aralık iddiası artık
 * kaynak dilimin gerçekten tarayıcıyı gösterdiğinin kanıtıyla pinlenir
 * (ADR-010: kanıt dokümanı kodun yayınlanan konumundan sapamaz).
 */
describe("DENETİM DÖNGÜSÜ: benchmarks.md fixture sha256 + security-pass.md satır aralığı", () => {
  function readRepoDoc(relativeUrl: string): string {
    return readFileSync(fileURLToPath(new URL(relativeUrl, import.meta.url)), "utf8");
  }

  it("docs/benchmarks.md fixture sha256 literali === buildFixtureModel(1000).hash (gerçek üretici çıktısı)", () => {
    const claim = readRepoDoc("../docs/benchmarks.md").match(/sha256:\s*`([0-9a-f]{64})`/);
    expect(claim, "benchmarks.md'de fixture sha256 literali bulunmalı").not.toBeNull();
    expect(claim?.[1]).toBe(buildFixtureModel(1000).hash);
  });

  it("benchmarks.md medyan + soğuk indeks satırları 2026-11-10 pinli değerlerle aynı (11.8/13.0/10.7/16370.3)", () => {
    // benchmarks.md birimi tablo BAŞLIĞINDA taşır ("Medyan (ms)"); hücreler
    // çıplak sayıdır — bu yüzden pin kolon-biçimli hücre regex'i kullanır
    // ("| <değer> |"), CHANGELOG'daki "N ms" medianRegex'inden farklıdır.
    const benchMedianCell = (median: string): RegExp =>
      new RegExp(`\\|\\s*${median.replace(".", "\\.")}\\s*\\|`);
    const text = readRepoDoc("../docs/benchmarks.md");
    expect(text).toMatch(benchMedianCell("11.8"));
    expect(text).toMatch(benchMedianCell("13.0"));
    expect(text).toMatch(benchMedianCell("10.7"));
    expect(text).toContain("16370.3");
  });

  it("security-pass.md scanForCredentials satır aralığı bundle-client.ts'te gerçekten tarayıcıyı gösterir", () => {
    const text = readRepoDoc("../docs/security-pass.md");
    const claim = text.match(
      /`scanForCredentials` \(`tests\/security-release\/helpers\/bundle-client\.ts:(\d+)-(\d+)`\)/,
    );
    expect(claim, "security-pass.md scanForCredentials satır aralığı taşımalı").not.toBeNull();
    const start = Number(claim?.[1]);
    const end = Number(claim?.[2]);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThanOrEqual(start);
    const sourceLines = readRepoDoc(
      "../tests/security-release/helpers/bundle-client.ts",
    ).split("\n");
    const referencedSlice = sourceLines.slice(start - 1, end).join("\n");
    expect(referencedSlice, "aralık CREDENTIAL_PATTERNS tanımını içermeli").toContain(
      "export const CREDENTIAL_PATTERNS",
    );
    expect(referencedSlice, "aralık scanForCredentials tanımını içermeli").toContain(
      "export function scanForCredentials",
    );
  });
});

/**
 * BAĞIMSIZ DENETİM DÖNGÜSÜ (2026-11-18): Sprint-8 çok-dil genişlemesi ve
 * 2026-11-17/18 denetim turu sonrasında dokümanlar ile gerçek kod/bundle yüzeyi
 * arasındaki bayatlıkları kapatan tam parite pinleri.
 */
describe("BAĞIMSIZ DENETİM DÖNGÜSÜ (2026-11-18): doküman↔kod tam parite pini", () => {
  const DOT_DOT = "." + ".";
  const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), DOT_DOT);
  const OVERVIEW_PATH = path.join(REPO_ROOT, "docs", "project-overview.tr-en.md");
  const SECURITY_PASS_PATH = path.join(REPO_ROOT, "docs", "security-pass.md");
  const BUNDLE_MANIFEST_PATH = path.join(
    REPO_ROOT,
    "packages",
    "mcp-server",
    "dist",
    "bundle-manifest.json",
  );
  const TSCONFIG_PATH = path.join(REPO_ROOT, "tsconfig.json");
  const ANTIGRAVITY_TEST_PATH = path.join(
    REPO_ROOT,
    "integrations",
    "antigravity",
    "causoryn",
    "test",
    "antigravity-plugin.test.ts",
  );

  function sleepSyncLocal(ms: number): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  }

  function readManifestBundleShaWithRetry(): string | null {
    if (!existsSync(BUNDLE_MANIFEST_PATH)) return null;
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        if (!existsSync(BUNDLE_MANIFEST_PATH)) return null;
        const parsed = JSON.parse(readFileSync(BUNDLE_MANIFEST_PATH, "utf8")) as {
          files?: Record<string, string>;
        };
        const sha = parsed.files?.["mcp-server.mjs"];
        if (typeof sha === "string" && /^[0-9a-f]{64}$/.test(sha)) {
          return sha;
        }
        lastError = new Error("bundle-manifest.json içinde geçerli mcp-server.mjs sha256 yok");
      } catch (error) {
        lastError = error;
      }
      if (attempt < 2) sleepSyncLocal(1_500);
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  it("docs/architecture.md: 8 dil için 6 adapter paketi, 5 native sidecar, 19 npm workspace paketi, 18 tsconfig referansı, sidecar-ipc, packages/causoryn ve secret-scan kapısıyla senkron; bayat ifadeler yok", () => {
    const text = readDoc("architecture");
    for (const adapter of [
      "`adapters/typescript`",
      "`adapters/csharp-roslyn`",
      "`adapters/python`",
      "`adapters/go`",
      "`adapters/rust`",
      "`adapters/jvm-php`",
    ]) {
      expect(text).toContain(adapter);
    }
    for (const sidecar of [
      "`native/roslyn-worker`",
      "`native/python-worker`",
      "`native/go-worker`",
      "`native/rust-worker`",
      "`native/tree-sitter-worker`",
    ]) {
      expect(text).toContain(sidecar);
    }
    expect(text).toContain("`packages/sidecar-ipc`");
    expect(text).toContain("`packages/causoryn`");
    expect(text).toContain("storage.dataDbPath");
    expect(text).toContain(".github/workflows/ci.yml");

    const tsconfig = JSON.parse(readFileSync(TSCONFIG_PATH, "utf8")) as {
      references?: Array<{ path?: string }>;
    };
    expect(tsconfig.references).toHaveLength(18);
    expect(text).toMatch(/\b19\b[^\n]*workspace paket/i);
    expect(text).toMatch(/tsconfig\.json[^\n]*\b18\b[^\n]*refer/i);

    const rootPkg = JSON.parse(readFileSync(DOC_PATHS.rootPkg, "utf8")) as {
      scripts?: Record<string, string>;
    };
    expect(rootPkg.scripts?.["secret-scan"]).toBe("node scripts/secret-scan.mjs");
    expect(text).toContain("npm run secret-scan");
    expect(text).toContain("mcp_config.json");
    expect(text).toContain("scripts/mcp-server.mjs");

    expect(text).not.toContain("9 doğrudan reference");
    expect(text).not.toContain("12 doğrudan referans");
    expect(text).not.toContain("TS+C# yönlendirme");
  });

  it("docs/tool-contracts.md: 10 alanlı envelope (error dahil), annotations/readOnlyHint, InMemoryGraphRepository + storage.dataDbPath, snapshot formatı, PreflightManifestStore ve export view açık reddi yazılı", () => {
    const text = readDoc("toolContracts");
    const envelopeHeadingIndex = text.indexOf("## Standart envelope");
    const nextHeadingIndex = text.indexOf("\n## ", envelopeHeadingIndex + 1);
    expect(envelopeHeadingIndex).toBeGreaterThanOrEqual(0);
    const envelopeSection = text.slice(
      envelopeHeadingIndex,
      nextHeadingIndex > envelopeHeadingIndex ? nextHeadingIndex : text.length,
    );
    expect(envelopeSection).toContain("`error`");
    expect(envelopeSection).toContain("annotations");
    expect(envelopeSection).toContain("readOnlyHint");

    expect(text).toContain("InMemoryGraphRepository");
    expect(text).toContain("storage.dataDbPath");
    expect(text).toContain("architecture-snapshot.json");
    expect(text).toContain("PreflightManifestStore");
    expect(text).toMatch(/view[^\n]*INVALID_ARGUMENT|INVALID_ARGUMENT[^\n]*view/i);
  });

  it("docs/security-pass.md: bundle sha256 manifest ile birebir eşleşir ve child_process notu 4 sidecar + git-read.ts + cargo.ts yüzeyini açıklar", () => {
    expect(existsSync(SECURITY_PASS_PATH)).toBe(true);
    const text = readFileSync(SECURITY_PASS_PATH, "utf8");

    const bundleClaim = text.match(/Bundle kimliği:[^\n]*`([0-9a-f]{64})`/);
    expect(bundleClaim, "security-pass.md Bundle kimliği sha256 taşımalı").not.toBeNull();

    const manifestSha = readManifestBundleShaWithRetry();
    if (manifestSha !== null) {
      expect(bundleClaim?.[1]).toBe(manifestSha);
    }

    expect(text).toContain("git-read.ts");
    expect(text).toContain("cargo.ts");
    expect(text).toContain("worker-process.ts");
    for (const sidecarRef of ["csharp-roslyn", "python", "go", "rust"]) {
      expect(text).toContain(sidecarRef);
    }
    expect(text).not.toContain("bundle'da 2 meşru kullanım vardır");
  });

  it("docs/project-overview.tr-en.md: yasak bayat iddialar, yanlış satır atıfları ve yazım hataları tamamen giderilmiş", () => {
    expect(existsSync(OVERVIEW_PATH)).toBe(true);
    const text = readFileSync(OVERVIEW_PATH, "utf8");

    // 1) Python worker argümanları: -I yok, yalnız -B
    expect(text).not.toContain("python -I -B");
    expect(text).toContain("python -B");

    // 2) SYMBOL_NOT_FOUND K-011 kaydı
    expect(text).not.toContain("SYMBOL_NOT_FOUND kayıtsız");
    expect(text).not.toContain("`SYMBOL_NOT_FOUND` kayıtsız");
    expect(text).not.toMatch(/still ADR-uncovered|not yet ADR-covered/i);

    // 3) ROUTES_TO beş dilde daima verified DEĞİL (C# heuristic, Go heuristic/unresolved olabilir)
    expect(text).not.toMatch(/ROUTES_TO\s+\*\*?her dilde daima verified/i);
    expect(text).not.toContain("ROUTES_TO edges are always verified + evidenced in all five languages");
    expect(text).toContain("WorkerAnalyzer.cs:1475-1508");
    expect(text).toContain("WorkerAnalyzer.Routes.cs:59-68");
    expect(text).toContain("WorkerAnalyzer.Routes.cs:275-310");
    expect(text).toContain("routes.go:120-170");

    // 4) secret-scan mevcut
    expect(text).not.toMatch(/adanmış secret-scan script(?:'i)? yok/i);
    expect(text).not.toContain("no dedicated secret-scan script");
    expect(text).toContain("scripts/secret-scan.mjs");
    expect(text).toContain("npm run secret-scan");

    // 5) C# frameworkLinkers: "aspnet-core-route-attributes (L3)" (Track 2 K-022 güncellemesi)
    expect(text).not.toContain('frameworkLinkers: "none"');
    expect(text).not.toContain('frameworkLinkers:"none"');
    expect(text).not.toContain('frameworkLinkers: "yok"');
    expect(text).toContain("aspnet-core-route-attributes (L3)");

    // 6) Doğru kaynak satır atıfları
    expect(text).not.toContain("snapshot.ts:8-21");
    expect(text).not.toContain("validation.ts:10-14");
    expect(text).toContain("ids.ts:147-161");
    expect(text).toContain("snapshot.ts:22-35");
    expect(text).toContain("snapshot.ts:379-397");
    expect(text).toContain("validation.ts:23-27");
    expect(text).not.toContain("docs/architecture.md:11-18");
    expect(text).toContain("docs/architecture.md:13-22");
    expect(text).not.toMatch(/docs\/tool-contracts\.md:40,\s*72/);
    expect(text).toContain("docs/tool-contracts.md:45,72");
    expect(text).toContain("docs/tool-contracts.md:45, 72");
    expect(text).not.toContain("services.ts:696-712");
    expect(text).not.toContain("services.ts:704-722");
    expect(text).toContain("services.ts:698-716,765-771");
    expect(text).toContain("services.ts:698-716, 765-771");
    expect(text).not.toContain("output-policy.ts:11-15, 27-48");

    // 7) K-012 Phase C (Phase D değil) + cursor yazım hatası düzeltmesi
    expect(text).not.toContain("Phase D added no fourth extension");
    expect(text).toMatch(/K-012[^\n]*Phase C/);
    expect(text).not.toContain("{v:1,o:<int> as base64url");
    expect(text).toContain("{v:1,o:<int>}");
    expect(text).not.toContain("wiki/index.md:5-27");
    expect(text).toContain("wiki/index.md:5-28");
  });

  it("docs/project-overview.tr-en.md: TR ve EN bölümleri simetrik olarak 18 workspace paketi, sidecar-ipc, packages/causoryn, storage.dataDbPath, CI iş akışı, MCP annotations ve Antigravity sahnelemesini taşır", () => {
    const text = readFileSync(OVERVIEW_PATH, "utf8").replace(/\r\n/g, "\n");
    const splitMarker = "\n# English\n";
    const splitIdx = text.indexOf(splitMarker);
    expect(splitIdx, "TR / EN ayırıcı başlığı bulunmalı").toBeGreaterThan(0);

    const trSection = text.slice(0, splitIdx);
    const enSection = text.slice(splitIdx);

    for (const half of [trSection, enSection]) {
      expect(half).toContain("d197f21");
      expect(half).toContain("4c9c188");
      expect(half).toContain("typescript");
      expect(half).toContain("esbuild");
      expect(half).toContain("18");
      expect(half).toContain("sidecar-ipc");
      expect(half).toContain("causoryn setup");
      expect(half).toContain("storage.dataDbPath");
      expect(half).toContain(".github/workflows/ci.yml");
      expect(half).toContain("K-020");
      expect(half).toContain("K-021");
      expect(half).toContain("SCHEMA_VERSION");
      expect(half).toContain("readOnlyHint");
      expect(half).toContain("K-011");
      expect(half).toContain("UNSUPPORTED_LANGUAGE");
      expect(half).toContain("InMemoryGraphRepository");
      expect(half).toContain("PreflightManifestStore");
      expect(half).toContain("openWikiStores");
      expect(half).toContain("mcp_config.json");
      expect(half).toContain("mcp.json");
      expect(half).toContain("scripts/mcp-server.mjs");
      expect(half).toContain("NOT RUN");
      expect(half).toContain("wiki/index.md:5-28");
      expect(half).toContain("docs/architecture.md:13-22");
      expect(half).toContain("output-policy.ts:11-48");
      expect(half).toContain("services.ts:698-716");
      expect(half).toContain("aspnet-core-route-attributes (L3)");
      expect(half).toContain("WorkerAnalyzer.Routes.cs:275-310");
      expect(half).toContain("0.2.4");
      expect(half).toContain("K-022");
    }
    expect(text).not.toContain('SERVER_VERSION="0.1.0"');
    expect(text).not.toMatch(/npm audit --json`?\s*→\s*\*\*9 moderate\*\*/);
  });

  it("CHANGELOG.md ve docs/implementation-status.md: secret-scan + npm audit (0 açık) kapanış notu ve antigravity-plugin.test.ts satır sayısı diskle senkron", () => {
    const changelog = readDoc("changelog");
    const start = changelog.indexOf("## [Unreleased]");
    expect(changelog.indexOf("## [0.6.0]"), "## [0.6.0] başlığı olmalı").toBeGreaterThan(start);
    const end = changelog.indexOf("## [0.5.3]");
    expect(end, "## [0.5.3] başlığı olmalı").toBeGreaterThan(start);
    const unreleased = changelog.slice(start, end);
    expect(unreleased).toMatch(/Rate-limit\/concurrency resource budget/i);
    expect(unreleased).toContain("scripts/secret-scan.mjs");
    expect(unreleased).toMatch(/0\s+(?:güvenlik açığı|vulnerabilit)/i);

    const status = readDoc("status");
    const actualAntigravityTestLines = readFileSync(ANTIGRAVITY_TEST_PATH, "utf8")
      .replace(/\r\n/g, "\n")
      .replace(/\n$/, "")
      .split("\n").length;
    expect(status).toContain(`antigravity-plugin.test.ts\` (${String(actualAntigravityTestLines)} satır`);
    expect(status).not.toContain("antigravity-plugin.test.ts` (495 satır");
    expect(status).toContain("scripts/secret-scan.mjs");
  });

  it("K-022 açık kaynak yönetişim dosyaları, temiz doküman yüzeyi (0 kişisel yol) ve wiki paritesi sağlanmış", async () => {
    const governanceFiles = [
      "SECURITY.md",
      "CONTRIBUTING.md",
      "CODE_OF_CONDUCT.md",
      path.join(".github", "dependabot.yml"),
      path.join(".github", "PULL_REQUEST_TEMPLATE.md"),
      path.join(".github", "ISSUE_TEMPLATE", "bug_report.yml"),
      path.join(".github", "ISSUE_TEMPLATE", "feature_request.yml"),
      path.join(".github", "ISSUE_TEMPLATE", "config.yml"),
    ];
    for (const rel of governanceFiles) {
      expect(existsSync(path.join(REPO_ROOT, rel)), `yönetişim dosyası eksik: ${rel}`).toBe(true);
    }

    if (existsSync(path.join(REPO_ROOT, "wiki"))) {
      const sprint8 = readFileSync(path.join(REPO_ROOT, "wiki", "sprint-8.md"), "utf8");
      expect(sprint8).not.toContain("Go L2+L3");
      expect(sprint8).toContain("Go L1/heuristic+L3");

      const decisions = readFileSync(path.join(REPO_ROOT, "wiki", "decisions.md"), "utf8");
      expect(decisions).toContain("K-022");
      const wikiLog = readFileSync(path.join(REPO_ROOT, "wiki", "log.md"), "utf8");
      expect(wikiLog).toContain("K-022");
    }

    const zcodeMarketplace = JSON.parse(readFileSync(DOC_PATHS.zcodeMarketplace, "utf8")) as {
      owner?: { name?: string; url?: string };
      plugins?: Array<{ version?: string }>;
    };
    expect(zcodeMarketplace.owner?.name).toBe("Causoryn Contributors");
    expect(zcodeMarketplace.plugins?.[0]?.version).toBe("0.6.0");

    const rootReadme = readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
    const pkgReadme = readFileSync(path.join(REPO_ROOT, "packages", "causoryn", "README.md"), "utf8");
    for (const readme of [rootReadme, pkgReadme]) {
      expect(readme).toContain("0.6.0");
      expect(readme).toMatch(/Pre-1\.0/i);
      expect(readme).not.toMatch(/Public Preview/i);
      expect(readme).not.toContain("single zero-compile npm package");
      expect(readme).toContain("crates.io");
      expect(readme).toContain("SECURITY.md");
      expect(readme).toContain("CONTRIBUTING.md");
      expect(readme).toContain("CODE_OF_CONDUCT.md");
      expect(readme).toContain("THIRD-PARTY-NOTICES.md");
      expect(readme).toContain("## Why Causoryn?");
      expect(readme).toContain("11.8 ms");
      expect(readme).toContain("13.0 ms");
      expect(readme).toContain("10.7 ms");
    }
    expect(rootReadme).toContain("```mermaid");
    expect(rootReadme).toContain("examples/fixture-ts-orders");
    expect(rootReadme).toContain("causoryn_preflight_change");

    const userFacingDocs = [
      "README.md",
      path.join("packages", "causoryn", "README.md"),
      "CHANGELOG.md",
      path.join("docs", "compatibility-matrix.md"),
      path.join("docs", "implementation-status.md"),
      path.join("docs", "project-overview.tr-en.md"),
      path.join("adapters", "go", "README.md"),
      path.join("examples", "fixture-go-app", "README.md"),
      path.join("integrations", "zcode", "causoryn", "README.md"),
      path.join("integrations", "antigravity", "causoryn", "README.md"),
    ];
    // Personal names, user-profile paths and local drive paths: shared leak
    // scanner (generic detectors + the untracked private term list).
    for (const rel of userFacingDocs) {
      const text = readFileSync(path.join(REPO_ROOT, rel), "utf8");
      const relPosix = rel.split(path.sep).join("/");
      expect(
        await findDocumentPrivacyLeaks(relPosix, text),
        `${rel} kişisel kullanıcı adı / yerel sürücü veya profil yolu içeremez`,
      ).toEqual([]);
    }
  });

  it("docs/compatibility-matrix.md: Antigravity satırı $schema'sız plugin.json + mcp_config.json + eklenti kökü başlatıcıları + README.md + sahnelenmiş scripts/mcp-server.mjs stdio el sıkışması ve agy 1.5.16 strict doğrulama gerçekliğiyle senkron; ilgili sayfalarda README.md kayıtlı", () => {
    const text = readDoc("compatibility");
    const row = matrixRowFor(text, "Antigravity");
    expect(row).toBeTruthy();
    expect(row).toContain("`plugin.json` (`$schema`'sız yerel yükleyici uyumlu)");
    expect(row).toContain("`mcp_config.json`");
    // The fixture no longer ships mcp.json (agy strict validation: "never loaded"); the row names the measured validation.
    expect(row).toContain("`agy plugin validate --strict`");
    expect(row).toContain("`mcp.json: never loaded`");
    expect(row).not.toContain("`agy --version` → command not found");
    expect(row).toContain("`README.md`");
    expect(row).toContain("sahnelenmiş `scripts/mcp-server.mjs`");
    expect(row).toContain(
      "doğrudan `stdio` el sıkışması (29 araç) `antigravity-plugin.test.ts` ile doğrulandı; 0.3.0'da aynı el sıkışması 11 core aracı listeler",
    );
    expect(row).not.toContain("`agy` CLI kurulum/smoke NOT RUN");
    expect(row).not.toContain("TŞ §17.1'den birebir yazıldı ve statik testlerle denetlendi");

    const antigravityReadmePath = path.join(
      REPO_ROOT,
      "integrations",
      "antigravity",
      "causoryn",
      "README.md",
    );
    expect(existsSync(antigravityReadmePath)).toBe(true);
    const relatedIdx = text.indexOf("## İlgili sayfalar");
    expect(relatedIdx).toBeGreaterThanOrEqual(0);
    expect(text.slice(relatedIdx)).toContain("`integrations/antigravity/causoryn/README.md`");
  });

  it("TR / EN tam dokümantasyon paritesi: 18 TR dokümanın her birinin docs/en/ karşılığı mevcut, kırık yerel markdown linki yok, EN tool-contracts 29 aracı ve EN security-pass/benchmarks pinli hashleri taşır", async () => {
    const bilingualPairs: ReadonlyArray<readonly [string, string]> = [
      ["docs/README.md", "docs/en/README.md"],
      ["docs/prompting-and-architecture-portals.md", "docs/en/prompting-and-architecture-portals.md"],
      ["docs/architecture.md", "docs/en/architecture.md"],
      ["docs/cli-and-configuration.md", "docs/en/cli-and-configuration.md"],
      ["docs/language-analyzers.md", "docs/en/language-analyzers.md"],
      ["docs/tool-contracts.md", "docs/en/tool-contracts.md"],
      ["docs/wiki-spec.md", "docs/en/wiki-spec.md"],
      ["docs/compatibility-matrix.md", "docs/en/compatibility-matrix.md"],
      ["docs/security-pass.md", "docs/en/security-pass.md"],
      ["docs/benchmarks.md", "docs/en/benchmarks.md"],
      ["docs/implementation-status.md", "docs/en/implementation-status.md"],
      ["docs/BACKLOG.md", "docs/en/BACKLOG.md"],
      ["docs/adr/ADR-002-no-llm.md", "docs/en/adr/ADR-002-no-llm.md"],
      ["docs/adr/ADR-015-tree-sitter-wasm-languages.md", "docs/en/adr/ADR-015-tree-sitter-wasm-languages.md"],
      ["docs/hosts/claude-code.md", "docs/en/hosts/claude-code.md"],
      ["docs/hosts/codex.md", "docs/en/hosts/codex.md"],
      ["docs/hosts/antigravity.md", "docs/en/hosts/antigravity.md"],
      ["docs/hosts/zcode.md", "docs/en/hosts/zcode.md"],
    ];

    for (const [trRel, enRel] of bilingualPairs) {
      const trAbs = path.join(REPO_ROOT, ...trRel.split("/"));
      const enAbs = path.join(REPO_ROOT, ...enRel.split("/"));
      expect(existsSync(trAbs), `TR doküman eksik: ${trRel}`).toBe(true);
      expect(existsSync(enAbs), `EN doküman eksik: ${enRel}`).toBe(true);

      for (const [docRel, docAbs] of [[trRel, trAbs], [enRel, enAbs]] as const) {
        const content = readFileSync(docAbs, "utf8");
        expect(content.trim().length, `${docRel} boş olamaz`).toBeGreaterThan(200);
        expect(
          await findDocumentPrivacyLeaks(docRel, content),
          `${docRel} kişisel kullanıcı adı / yerel sürücü veya profil yolu içeremez`,
        ).toEqual([]);
        expect(content, `${docRel} 1.0.0 yayınlandı iddiası taşıyamaz`).not.toMatch(/^## \[1\.0\.0\]/m);

        // Göreli markdown link kontrolü (kod blokları dışındaki [etiket](hedef) linkleri):
        const strippedCode = content.replace(/```[\s\S]*?```/g, "");
        const linkRe = /\[[^\]]+\]\(([^)#\s]+)(?:#[^)]*)?\)/g;
        let m: RegExpExecArray | null;
        while ((m = linkRe.exec(strippedCode)) !== null) {
          const href = m[1] ?? "";
          if (
            href.length === 0 ||
            href.startsWith("http://") ||
            href.startsWith("https://") ||
            href.startsWith("mailto:") ||
            href.startsWith("file://")
          ) {
            continue;
          }
          const resolvedLink = path.resolve(path.dirname(docAbs), href);
          expect(
            existsSync(resolvedLink),
            `${docRel} içinde kırık göreli link: (${href}) -> ${resolvedLink}`,
          ).toBe(true);
        }
      }
    }

    // EN tool-contracts.md: documents both the 11-tool default core profile and all 29 legacy/full tools
    const enToolsText = readFileSync(path.join(REPO_ROOT, "docs", "en", "tool-contracts.md"), "utf8");
    const enCoreProfileTools: string[] = [];
    const enLegacyTools: string[] = [];
    let enSectionMode: "none" | "core-profile" | "legacy" = "none";
    for (const line of enToolsText.split(/\r?\n/)) {
      if (line.startsWith("## ")) {
        if (line.startsWith("## Default Core Profile")) {
          enSectionMode = "core-profile";
        } else if (line.startsWith("## Full Profile") || line.startsWith("## Wiki")) {
          enSectionMode = "legacy";
        } else {
          enSectionMode = "none";
        }
        continue;
      }
      if (enSectionMode === "none") continue;
      const match = line.match(/^\|\s*`?(causoryn_[a-z_0-9]+)`?\s*\|/);
      if (match?.[1]) {
        if (enSectionMode === "core-profile") enCoreProfileTools.push(match[1]);
        else enLegacyTools.push(match[1]);
      }
    }
    expect(enCoreProfileTools).toHaveLength(CORE_TOOL_NAMES.length);
    expect([...enCoreProfileTools].sort()).toEqual([...CORE_TOOL_NAMES].sort());
    expect(enLegacyTools).toHaveLength(TOOL_NAMES.length);
    expect([...enLegacyTools].sort()).toEqual([...TOOL_NAMES].sort());

    // TR ve EN tool-contracts.md: INDEXED_ADAPTERS gerçek runtime analyzerId kimliklerini taşır
    const trToolsText = readDoc("toolContracts");
    for (const toolsDoc of [trToolsText, enToolsText]) {
      for (const runtimeId of [
        "`ts-adapter`",
        "`roslyn-worker`",
        "`python-worker`",
        "`go-worker`",
        "`rust-worker`",
        "`express+nextjs`",
      ]) {
        expect(toolsDoc).toContain(runtimeId);
      }
    }

    // EN compatibility-matrix.md: 4 host + Antigravity NOT RUN dürüstlüğü
    const enCompat = readFileSync(path.join(REPO_ROOT, "docs", "en", "compatibility-matrix.md"), "utf8");
    for (const host of ["Claude Code", "Codex", "ZCode", "Antigravity"]) {
      expect(matrixRowFor(enCompat, host), `EN matriste ${host} eksik`).toBeTruthy();
    }
    const enAntigravityRow = matrixRowFor(enCompat, "Antigravity");
    // Live agy sessions ran (1.5.16, 1.5.20); only what was truly not run stays NOT RUN.
    expect(enAntigravityRow).toContain("agy` 1.5.20");
    expect(enAntigravityRow).toContain("causoryn_find_symbols");
    expect(enAntigravityRow).toContain("causoryn_map_system");
    expect(enAntigravityRow).toContain("agy plugin uninstall");
    expect(enAntigravityRow).toMatch(/NOT RUN/i);
    expect(enAntigravityRow).toMatch(/macOS[^|]*NOT RUN|NOT RUN[^|]*macOS/);
    expect(enAntigravityRow).not.toMatch(/PASS/i);
    expect(enAntigravityRow).not.toContain("a live Antigravity session need a signed-in account and were not run");
    expect(enAntigravityRow).not.toContain("`agy plugin install/list` and in-host tool discovery were not executed");

    // EN security-pass.md: güncel bundle sha256 ve CLONE_MAX_ATTEMPTS
    const enSec = readFileSync(path.join(REPO_ROOT, "docs", "en", "security-pass.md"), "utf8");
    const manifestSha = readManifestBundleShaWithRetry();
    if (manifestSha !== null) {
      expect(enSec).toContain(manifestSha);
    }

    // EN benchmarks.md: gerçek fixture sha256 + medyanlar
    const enBench = readFileSync(path.join(REPO_ROOT, "docs", "en", "benchmarks.md"), "utf8");
    expect(enBench).toContain(buildFixtureModel(1000).hash);
    expect(enBench).toContain("11.8");
    expect(enBench).toContain("13.0");
    expect(enBench).toContain("10.7");
    expect(enBench).toContain("16370.3");

    // EN implementation-status.md: Live Architecture / watcher MCP surface remains Partial honestly
    const enStatus = readFileSync(path.join(REPO_ROOT, "docs", "en", "implementation-status.md"), "utf8");
    expect(enStatus).toMatch(/Live Architecture[^\n]*\*\*Partial\*\*/i);
  });

  it("K-026: temiz sürüm-kirliliğinden arınmış README, deterministik vs. anotasyonlu örnek prompt'lar, Diátaxis hub ve güncel v0.2.3 + K-025 TR/EN dokümanlar", () => {
    const rootReadme = readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
    const pkgReadme = readFileSync(path.join(REPO_ROOT, "packages", "causoryn", "README.md"), "utf8");

    // 1. Temiz H1 başlıklar + dağınık sürüm aralığı kirliliği yok
    expect(rootReadme).toMatch(/^# Causoryn\s*$/m);
    expect(pkgReadme).toMatch(/^# Causoryn\s*$/m);
    for (const readme of [rootReadme, pkgReadme]) {
      expect(readme).not.toMatch(/v0\.2\.[12][–-]v0\.2\.3/);
      expect(readme).toContain("prompting-and-architecture-portals.md");
    }

    // 2. Kök README: deterministik + Host-LLM anotasyonlu örnek prompt'lar, @latest kurulum, K-025 güvenlik rozetleri & komutları
    expect(rootReadme).toContain("npx causoryn@latest setup");
    expect(rootReadme).toContain("npx causoryn@latest doctor");
    expect(rootReadme).toMatch(/Example Prompts/i);
    expect(rootReadme).toMatch(/Deterministic/i);
    expect(rootReadme).toMatch(/Annotated|annotations/i);
    expect(rootReadme).toContain("docs/en/prompting-and-architecture-portals.md");
    expect(rootReadme).toContain("docs/prompting-and-architecture-portals.md");
    expect(rootReadme).toContain("security.yml");
    expect(rootReadme).toContain("codeql.yml");
    expect(rootReadme).toContain("scorecard");
    expect(rootReadme).toContain("-p:RestoreLockedMode=true");
    expect(rootReadme).toContain("npm audit --audit-level=high");
    expect(rootReadme).toContain("export-public-tree.mjs --verify-temp");

    // 3. Diátaxis hub'lar temiz H1 + JavaScript + prompt rehberi
    const trHub = readDoc("docsIndexTr");
    const enHub = readDoc("docsIndexEn");
    expect(trHub).toMatch(/^# Causoryn Dokümantasyon Merkezi\s*$/m);
    expect(enHub).toMatch(/^# Causoryn Documentation Hub\s*$/m);
    expect(trHub).toContain("JavaScript");
    expect(enHub).toContain("JavaScript");
    expect(trHub).toContain("prompting-and-architecture-portals.md");
    expect(enHub).toContain("prompting-and-architecture-portals.md");

    // 4. Yeni 17. TR/EN rehber: prompting-and-architecture-portals.md
    for (const rel of [
      "docs/prompting-and-architecture-portals.md",
      "docs/en/prompting-and-architecture-portals.md",
    ]) {
      const guide = readFileSync(path.join(REPO_ROOT, ...rel.split("/")), "utf8");
      for (const token of [
        "causoryn-architecture-interactive.html",
        "causoryn-architecture.html",
        "architectureSummary.moduleIds",
        "annotations",
        "title",
        "architectureStyle",
        "executiveSummary",
        "domains",
        "moduleNotes",
        "flows",
        "guidedTour",
        "decisions",
        "risks",
        "EXPORT_NOT_ALLOWED",
        "INVALID_ARGUMENT",
      ]) {
        expect(guide, `${rel} eksik terim: ${token}`).toContain(token);
      }
      expect(guide, `${rel} <slug>-<hash12>/exports içermeli`).toContain("<slug>-<hash12>/exports");
      expect(guide, `${rel} <workspace-slug>/exports eksik hash içermemeli`).not.toContain(
        "<workspace-slug>/exports",
      );
      expect(guide, `${rel} includeTests varsayılanı true olmalı`).toMatch(
        /includeTests[^\n]*(varsayılan|default)\s+`true`/i,
      );
      expect(guide, `${rel} includeTests varsayılanı false olamaz`).not.toMatch(
        /includeTests[^\n]*(varsayılan|default)\s+`false`/i,
      );
    }

    // 5. CLI dokümanlarında 5 skill (architecture-blueprint dahil)
    for (const rel of ["docs/cli-and-configuration.md", "docs/en/cli-and-configuration.md"]) {
      const cliDoc = readFileSync(path.join(REPO_ROOT, ...rel.split("/")), "utf8");
      expect(cliDoc, `${rel} architecture-blueprint skill eksik`).toContain("architecture-blueprint");
    }

    // 6. Dil analizörlerinde JS/CJS, tsconfig/jsconfig ve collectInventoryAsync
    for (const rel of ["docs/language-analyzers.md", "docs/en/language-analyzers.md"]) {
      const langDoc = readFileSync(path.join(REPO_ROOT, ...rel.split("/")), "utf8");
      expect(langDoc).toContain("JavaScript");
      expect(langDoc).toContain("tsconfig.json");
      expect(langDoc).toContain("jsconfig.json");
      expect(langDoc).toContain("collectInventoryAsync");
    }

    // 7. v0.2.3 + K-025 (zizmor, CodeQL, Scorecard, harden-runner, 2-job SLSA) güncelliği
    for (const rel of ["docs/security-pass.md", "docs/en/security-pass.md"]) {
      const secDoc = readFileSync(path.join(REPO_ROOT, ...rel.split("/")), "utf8");
      expect(secDoc).toContain("zizmor");
      expect(secDoc).toContain("CodeQL");
      expect(secDoc).toContain("Scorecard");
      expect(secDoc).toContain("harden-runner");
    }
    for (const rel of ["docs/architecture.md", "docs/en/architecture.md"]) {
      const archDoc = readFileSync(path.join(REPO_ROOT, ...rel.split("/")), "utf8");
      expect(archDoc).not.toMatch(/bu belge `v0\.2\.2`|this document reflects `v0\.2\.2`/i);
      expect(archDoc).toContain("security.yml");
      expect(archDoc).toContain("codeql.yml");
      expect(archDoc).toContain("scorecard.yml");
      expect(archDoc).toMatch(/Linux[^\n]*step-security\/harden-runner/i);
    }
    const changelogText = readDoc("changelog");
    expect(changelogText).not.toContain("33-dosya");
    expect(changelogText).not.toContain("12 kök + kök dosyalarına");
    expect(readDoc("toolContracts")).not.toContain("küreyi");
    const trStatusDoc = readFileSync(path.join(REPO_ROOT, "docs", "implementation-status.md"), "utf8");
    expect(trStatusDoc).toContain("K-024");
    expect(trStatusDoc).toContain("K-025");
    const enStatusDoc = readFileSync(path.join(REPO_ROOT, "docs", "en", "implementation-status.md"), "utf8");
    expect(enStatusDoc).toContain("JavaScript");
    expect(enStatusDoc).toContain("CodeQL");
    expect(enStatusDoc).toContain("zizmor");

    // 8. project-overview.tr-en.md doğrulamaları (syn 3, K-024, K-025, 96 test dosyası)
    const overview = readFileSync(OVERVIEW_PATH, "utf8");
    expect(overview).toContain("K-024");
    expect(overview).toContain("K-025");
    expect(overview).not.toContain("92 test dosyası");
    expect(overview).not.toMatch(/\bsyn\s+2\b/);

    // 9. SECURITY.md & CONTRIBUTING.md K-025 güncellemesi
    const secMd = readFileSync(path.join(REPO_ROOT, "SECURITY.md"), "utf8");
    expect(secMd).toContain("zizmor");
    expect(secMd).toContain("CodeQL");
    expect(secMd).toContain("Scorecard");

    const contribMd = readFileSync(path.join(REPO_ROOT, "CONTRIBUTING.md"), "utf8");
    expect(contribMd).toContain("-p:RestoreLockedMode=true");
    expect(contribMd).toContain("npm audit --audit-level=high");
    expect(contribMd).toContain("export-public-tree.mjs --verify-temp");
  });
});

describe("Wave 3 Track 3B: Jargon-free public English docs, 5-minute tutorial & English CHANGELOG", () => {
  const DOT_DOT = "." + ".";
  const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), DOT_DOT);
  const EN_DOCS_ROOT = path.join(REPO_ROOT, "docs", "en");
  const TUTORIAL_PATH = path.join(EN_DOCS_ROOT, "tutorial-5-minutes.md");

  function collectMarkdownFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...collectMarkdownFiles(full));
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        out.push(full);
      }
    }
    return out.sort();
  }

  it("ships docs/en/tutorial-5-minutes.md linked from README.md and docs/en/README.md with zero broken links", () => {
    expect(existsSync(TUTORIAL_PATH), "docs/en/tutorial-5-minutes.md must exist").toBe(true);
    const tutorial = readFileSync(TUTORIAL_PATH, "utf8");
    expect(tutorial.trim().length).toBeGreaterThan(1_000);
    expect(tutorial).not.toMatch(/^## \[1\.0\.0\]/m);

    for (const token of [
      "examples/fixture-ts-orders",
      "npx causoryn setup --client claude-code --yes",
      "npx causoryn doctor",
      "causoryn_status",
      "causoryn_map_system",
      "causoryn_preflight_change",
      "causoryn_verify_change",
      "causoryn_get_agent_context",
      "causoryn_trace",
      "--tool-profile full",
      "--tool-profile wiki,history",
    ]) {
      expect(tutorial, `tutorial-5-minutes.md missing: ${token}`).toContain(token);
    }

    // Zero broken relative markdown links in tutorial-5-minutes.md
    const strippedCode = tutorial.replace(/```[\s\S]*?```/g, "");
    const linkRe = /\[[^\]]+\]\(([^)#\s]+)(?:#[^)]*)?\)/g;
    let m: RegExpExecArray | null;
    while ((m = linkRe.exec(strippedCode)) !== null) {
      const href = m[1] ?? "";
      if (
        href.length === 0 ||
        href.startsWith("http://") ||
        href.startsWith("https://") ||
        href.startsWith("mailto:") ||
        href.startsWith("file://")
      ) {
        continue;
      }
      const resolvedLink = path.resolve(path.dirname(TUTORIAL_PATH), href);
      expect(
        existsSync(resolvedLink),
        `Broken relative link in docs/en/tutorial-5-minutes.md: (${href}) -> ${resolvedLink}`,
      ).toBe(true);
    }

    // Linked prominently from README.md and docs/en/README.md
    const rootReadme = readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
    const enHub = readFileSync(path.join(EN_DOCS_ROOT, "README.md"), "utf8");
    expect(rootReadme).toContain("docs/en/tutorial-5-minutes.md");
    expect(enHub).toContain("tutorial-5-minutes.md");
  });

  it("removes internal spec, decision, sprint, and task jargon from README.md, packages/causoryn/README.md, and all docs/en/**", () => {
    const publicEnglishFiles = [
      path.join(REPO_ROOT, "README.md"),
      path.join(REPO_ROOT, "packages", "causoryn", "README.md"),
      ...collectMarkdownFiles(EN_DOCS_ROOT),
    ];

    const forbiddenPatterns: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
      { label: "Turkish spec ref (TŞ §)", re: /TŞ\s*§/ },
      { label: "Spec section ref (TS § / TS v2 / Spec §)", re: /\b(?:TS|Spec)\s*(?:§|v2\.1)/ },
      { label: "Technical Specification internal ref", re: /Technical Specification\b/ },
      { label: "Internal decision ID (K-0xx)", re: /\bK-0\d\d\b/ },
      { label: "Internal ADR prose ID (ADR-0xx)", re: /\bADR-0\d\d\b/ },
      { label: "Internal sprint ID (sprint-1..9)", re: /\bsprint-[1-9]\b/i },
      { label: "Internal sprint label (Sprint 1..9)", re: /\bSprint\s+[1-9]\b/ },
      { label: "Internal task code (F1..F9 / B1..B9 / C1..C8 / D1..D7 / E1..E6 / W1..W8)", re: /\b(?:F[1-9]|B[1-9]|C[1-8]|D[1-7]|E[1-6]|W[1-8])\b/ },
      { label: "Internal raw PDF path", re: /raw\/Causoryn_Teknik_Dokuman_v2\.1\.pdf/ },
      { label: "Internal wiki notebook path", re: /wiki\/(?:sprint-[1-9]|decisions\.md|architecture\.md|mcp-tools\.md|roadmap\.md|scope\.md)/ },
      { label: "Overstated Public Preview phrasing", re: /Public Preview/i },
    ];

    for (const filePath of publicEnglishFiles) {
      const rel = path.relative(REPO_ROOT, filePath).replace(/\\/g, "/");
      const raw = readFileSync(filePath, "utf8");
      // Preserve valid relative/URL links pointing to the decision-record files
      // `adr/ADR-002-no-llm.md` and `adr/ADR-015-tree-sitter-wasm-languages.md` without flagging the
      // literal filename inside URLs or markdown link targets.
      const proseForScan = raw
        .replace(/(?:docs\/en\/)?(?:adr\/)?ADR-002-no-llm\.md/g, "no-llm-policy.md")
        .replace(/(?:docs\/en\/)?(?:adr\/)?ADR-015-tree-sitter-wasm-languages\.md/g, "tree-sitter-wasm-languages.md");
      for (const { label, re } of forbiddenPatterns) {
        expect(proseForScan, `${rel} contains forbidden internal jargon: ${label}`).not.toMatch(re);
      }
    }
  });

  it("documents Wave 1 & Wave 2 capabilities accurately across docs/en/**", () => {
    const toolContracts = readFileSync(path.join(EN_DOCS_ROOT, "tool-contracts.md"), "utf8");
    const cliConfig = readFileSync(path.join(EN_DOCS_ROOT, "cli-and-configuration.md"), "utf8");
    const arch = readFileSync(path.join(EN_DOCS_ROOT, "architecture.md"), "utf8");
    const sec = readFileSync(path.join(EN_DOCS_ROOT, "security-pass.md"), "utf8");
    const status = readFileSync(path.join(EN_DOCS_ROOT, "implementation-status.md"), "utf8");
    const compat = readFileSync(path.join(EN_DOCS_ROOT, "compatibility-matrix.md"), "utf8");

    expect(toolContracts).toContain("--tool-profile");
    expect(toolContracts).toContain("CAUSORYN_TOOL_PROFILE");
    expect(toolContracts).toContain("coverage.byLanguage");
    expect(toolContracts).toContain("host_asserted");

    expect(cliConfig).toContain("--tool-profile");
    expect(cliConfig).toContain("CAUSORYN_TOOL_PROFILE");
    expect(cliConfig).toContain("graph.sqlite");
    expect(cliConfig).toContain("NOT CONFIGURED");

    expect(arch).toContain("worker_threads");
    expect(arch).toContain("build_leases");
    expect(arch).toContain("file_facts");
    expect(arch).toContain("INHERITS");
    expect(arch).toContain("IMPLEMENTS");
    expect(arch).toContain("obj/project.assets.json");

    expect(sec).toContain("GIT_NO_LAZY_FETCH=1");
    expect(sec).toContain("GOTOOLCHAIN=local");
    expect(sec).toContain("GOWORK=off");
    expect(sec).toContain("GOPROXY=off");
    expect(sec).toContain("-I");
    expect(sec).toContain("DOTNET_STARTUP_HOOKS");
    expect(sec).toContain(".sha256.json");
    expect(sec).toContain("script-src 'sha256-");
    expect(sec).toContain("UNC");

    expect(status).toContain("worker_threads");
    expect(status).toContain("file_facts");
    expect(status).toContain("host_asserted");

    expect(compat).toContain("--tool-profile");
    expect(compat).toContain("11");
  });

  it("keeps root CHANGELOG.md English-first with the Wave 1/2/3 changes released under [0.3.0] and zero 1.0.0 release claims", () => {
    const changelog = readFileSync(path.join(REPO_ROOT, "CHANGELOG.md"), "utf8");
    expect(changelog).toContain("All notable changes to this project will be documented in this file");
    expect(changelog).not.toContain("Bu projedeki");
    expect(changelog).not.toContain("Sürüm kararı");
    expect(changelog).not.toContain("TŞ §");
    expect(changelog).not.toMatch(/\bK-0\d\d\b/);
    expect(changelog).not.toMatch(/^## \[1\.0\.0\]/m);

    const released = changelogSection(changelog, "0.3.0");
    expect(released).toMatch(/^## \[0\.3\.0\] - \d{4}-\d{2}-\d{2}$/m);
    expect(released).toContain("--tool-profile");
    expect(released).toContain("worker_threads");
    expect(released).toContain("file_facts");
    expect(released).toContain("build_leases");
    expect(released).toContain("tutorial-5-minutes.md");
  });

  it("keeps every historical CHANGELOG entry from the pre-translation (0.2.4) CHANGELOG, translated to English", () => {
    const changelog = readFileSync(path.join(REPO_ROOT, "CHANGELOG.md"), "utf8");
    // Facts that the 0.2.4 CHANGELOG recorded per release; an English rewrite must not drop them.
    const historicalFacts: ReadonlyArray<readonly [string, readonly string[]]> = [
      ["0.2.4", ["PR #20, #23", "PR #24", "includeTests", "js/insecure-temporary-file", "2-job SLSA", "publish_results: true"]],
      ["0.2.3", ['language: "javascript"', "module.exports = function", "NodeNext", "frontend/tsconfig.json", ".safetensors", "**/bin/{Debug,Release,x64,x86,AnyCPU}/**", "setImmediate", "EXPORT_INTERACTIVE_HTML_FILE_NAME", "ts.sys"]],
      ["0.2.2", ["externalSummary", "default-src 'none'", "architectureSummary.moduleIds", "VIEWER_CSP_POLICY", "max 4 entries", "100–300x"]],
      ["0.2.1", ["oninitialized", ".pytest_cache", "runInTransaction", "50 entries"]],
      ["0.2.0", ["coverageOf.tier", "symbol_fts", "4 canonical `skills/`", "Causoryn Contributors", "causoryn-sbom.cdx.json", "docs/superpowers/", "claude plugin validate --strict", "PDB"]],
      ["0.1.0", ["only Windows was verified", "EVIDENCE_NOT_FOUND", "SYMBOL_NOT_FOUND", "8-rule verdict chain", "inconclusive", "evidenceRef", "parse safety quotas", "fp2", "bit-identical", "5 independent spawn"]],
    ];
    for (const [version, facts] of historicalFacts) {
      const section = changelogSection(changelog, version);
      for (const fact of facts) {
        expect(section, `CHANGELOG [${version}] lost historical detail: ${fact}`).toContain(fact);
      }
    }
  });
});

describe("root package.json _versionDecision", () => {
  it("names the current version, its CHANGELOG date and the bump kind implied by the previous release", () => {
    const rootPkg = JSON.parse(
      readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"),
    ) as { version: string; _versionDecision: string };
    const decision = rootPkg._versionDecision;
    expect(rootPkg.version).toBe(SERVER_VERSION);

    const releases = [...readFileSync(DOC_PATHS.changelog, "utf8").matchAll(/^## \[(\d+)\.(\d+)\.(\d+)\] - (\d{4}-\d{2}-\d{2})$/gm)];
    const current = releases.find((m) => `${m[1]}.${m[2]}.${m[3]}` === SERVER_VERSION);
    expect(current, `CHANGELOG has no ## [${SERVER_VERSION}] heading`).toBeDefined();
    const previous = releases[releases.indexOf(current!) + 1];
    expect(previous, "CHANGELOG has no release before the current one").toBeDefined();

    expect(decision.startsWith(`${current![4]}: ${SERVER_VERSION} pre-1.0 `)).toBe(true);
    const bump = current![1] !== previous![1] ? "Major" : current![2] !== previous![2] ? "Minor" : "Patch";
    expect(decision, `${SERVER_VERSION} after ${previous![1]}.${previous![2]}.${previous![3]} is a ${bump.toLowerCase()} bump`).toContain(`${bump} bump because`);
    for (const other of ["Major", "Minor", "Patch"].filter((kind) => kind !== bump)) {
      expect(decision).not.toContain(`${other} bump because`);
    }
  });
});

/**
 * Release/status sayfaları canlı host koşumlarının (0.4.0 – 0.5.3) gerçeğiyle
 * senkron kalmalı: "agy NOT RUN", "canlı koşumlar 0.3.0 öncesi", `macos-15`,
 * "iki Tarjan kopyası" gibi bayat satırlar geri gelemez; yeni doğru ifadeler
 * (kanıt) iki dilde de sabitlenir. Hâlâ koşulmayan adımlar NOT RUN kalır.
 */
describe("Bayat sürüm/durum satırları 0.5.3 gerçeğiyle senkron (TR + EN)", () => {
  const DOT_DOT = "." + ".";
  const staleDocsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), DOT_DOT);
  function docText(rel: string): string {
    return readFileSync(path.join(staleDocsRoot, ...rel.split("/")), "utf8");
  }
  function expectNone(text: string, stale: readonly string[], label: string): void {
    for (const fragment of stale) {
      expect(text, `${label} bayat ifade içeremez: ${fragment}`).not.toContain(fragment);
    }
  }
  function expectAll(text: string, facts: readonly string[], label: string): void {
    for (const fragment of facts) {
      expect(text, `${label} şunu içermeli: ${fragment}`).toContain(fragment);
    }
  }

  it("BACKLOG: kapı 1/2/3/6, geçmiş kaynakları, endpoint span'leri, host smoke ve Tarjan satırları güncel", () => {
    const tr = docText("docs/BACKLOG.md");
    expectNone(
      tr,
      [
        "doğrulama makinesinde `agy` ikilisi yok",
        "0.3.0 durumu",
        "bilinen 0.3.0 sınırları",
        "0.3.0'dan önce kaydedildi",
        "0.3.0 öncesine ait",
        "(tüm dillerde)",
        "`guard.ts` ile `onboarding.ts` arasında",
        "yalnızca protokol enum'larında listeler",
        "hâlâ commit'lenmiş bir snapshot gerektirir",
      ],
      "docs/BACKLOG.md",
    );
    expectAll(
      tr,
      [
        "1.5.20",
        "`agy plugin uninstall`",
        "ZCode CLI 0.17.1",
        "macos-26",
        "`architecture-projection-clustering.ts`",
        "`onboarding-types.ts`",
        "C# ve Python protokol enum'larında",
        "Rust endpoint node'ları",
      ],
      "docs/BACKLOG.md",
    );
    const en = docText("docs/en/BACKLOG.md");
    expectNone(
      en,
      [
        "no `agy` binary on the verification machine",
        "Status at 0.3.0",
        "Known 0.3.0 boundaries",
        "recorded before 0.3.0",
        "predate 0.3.0",
        "(all languages)",
        "between `guard.ts` and `onboarding.ts`",
        "only list the kinds in their protocol enums",
        "still need a committed snapshot",
      ],
      "docs/en/BACKLOG.md",
    );
    expectAll(
      en,
      [
        "1.5.20",
        "`agy plugin uninstall`",
        "ZCode CLI 0.17.1",
        "macos-26",
        "`architecture-projection-clustering.ts`",
        "`onboarding-types.ts`",
        "protocol enums of C# and Python",
        "Rust endpoint nodes",
      ],
      "docs/en/BACKLOG.md",
    );
  });

  it("implementation-status: 4-host satırı, kapı 1-3, Antigravity satırı ve Tarjan notu güncel", () => {
    const tr = docText("docs/implementation-status.md");
    expectNone(
      tr,
      [
        "smoke'u (0.3.0 öncesi)",
        "`agy` ikilisi bulunmadığı için tüm `agy` CLI adımları `NOT RUN` olarak kalır",
        "**NOT RUN** (canlı Antigravity oturumu; `agy plugin validate --strict` koşuldu)",
        "`agy plugin install/list` ve canlı oturum `NOT RUN` olarak raporlanır",
        "[hâlâ açık — kapı 1]",
        "ayrı ayrı bulunur",
        "0.3.0 core profiliyle canlı host CLI yeniden koşumu yok",
      ],
      "docs/implementation-status.md",
    );
    expectAll(
      tr,
      ["1.5.20", "`agy plugin uninstall`", "`architecture-projection-clustering.ts`", "`onboarding-types.ts`"],
      "docs/implementation-status.md",
    );
    const en = docText("docs/en/implementation-status.md");
    expectNone(
      en,
      [
        "smoke (before 0.3.0)",
        "all `agy` CLI steps remain `NOT RUN` because no `agy` binary was available",
        "**NOT RUN** (live Antigravity session; `agy plugin validate --strict` run)",
        "`agy plugin install/list` and the live session are reported `NOT RUN`",
        "[still open — gate 1]",
        "exists separately in `guard.ts` and `onboarding.ts`",
        "no live host CLI re-run with the 0.3.0 core profile",
      ],
      "docs/en/implementation-status.md",
    );
    expectAll(
      en,
      ["1.5.20", "`agy plugin uninstall`", "`architecture-projection-clustering.ts`", "`onboarding-types.ts`"],
      "docs/en/implementation-status.md",
    );
  });

  it("compatibility-matrix: durum, kanıt ve not satırları canlı 0.4.0 – 0.5.3 koşumlarını yansıtır", () => {
    const tr = docText("docs/compatibility-matrix.md");
    expectNone(
      tr,
      [
        "Canlı host koşumları 0.3.0 öncesine aittir",
        "hiçbir canlı host CLI koşumu tekrarlanmadı",
        "Antigravity satırı `NOT RUN` kalmalıdır",
        "Üç CLI host'undan ikisi",
        "host kurulum kapsamı 2/3",
      ],
      "docs/compatibility-matrix.md",
    );
    expectAll(tr, ["0.5.2", "0.5.3", "macos-26"], "docs/compatibility-matrix.md");
    const en = docText("docs/en/compatibility-matrix.md");
    expectNone(
      en,
      [
        "The live host runs predate 0.3.0",
        "No live host CLI run has been repeated",
        "the Antigravity row must stay `NOT RUN`",
        "Two of the three CLI hosts",
        "reported as 2/3",
      ],
      "docs/en/compatibility-matrix.md",
    );
    expectAll(en, ["0.5.2", "0.5.3", "macos-26"], "docs/en/compatibility-matrix.md");
  });

  it("hosts/antigravity.md: iç çelişki yok — canlı oturumlar kayıtlı, yalnızca koşulmayanlar NOT RUN", () => {
    const tr = docText("docs/hosts/antigravity.md");
    expectNone(
      tr,
      [
        "Causoryn eklentisinin kendisi bir Antigravity oturumunda başlatılmadı",
        "Canlı Antigravity oturumu (`NOT RUN`):",
        "2–4. adımlar doküman örneğidir",
        "kesin kaldırma alt komutu henüz doğrulanmadı",
        "canlı Antigravity oturumu **`NOT RUN`** (bkz. bölüm 3)",
        "**`NOT RUN` — canlı Antigravity oturumu**",
        "`causoryn_map_system` / `causoryn_preflight_change` / `causoryn_verify_change` çağrıları",
      ],
      "docs/hosts/antigravity.md",
    );
    expectAll(
      tr,
      [
        "Access is denied",
        "TaxCalculator.Apply",
        "günlükte kayıtlı değil",
        "`agy plugin list` için kayıt",
        "bu doküman hazırlanırken çalıştırılmış değildir",
      ],
      "docs/hosts/antigravity.md",
    );
    expect(tr).toMatch(/macOS[^\n]*`NOT RUN`/);
    const en = docText("docs/en/hosts/antigravity.md");
    expectNone(
      en,
      [
        "The Causoryn plugin itself was not started in an Antigravity session",
        "Live Antigravity session (`NOT RUN`):",
        "Steps 2–4 are documentation examples",
        "exact `agy` uninstall subcommand is still unverified",
        "a live Antigravity session that starts Causoryn is **`NOT RUN`** (see section 3)",
        "**`NOT RUN` — live Antigravity session**",
        "`causoryn_map_system` / `causoryn_preflight_change` / `causoryn_verify_change` calls",
      ],
      "docs/en/hosts/antigravity.md",
    );
    expectAll(
      en,
      [
        "Access is denied",
        "TaxCalculator.Apply",
        "not recorded in the log",
        "a record for `agy plugin list`",
      ],
      "docs/en/hosts/antigravity.md",
    );
    expect(en).toMatch(/macOS[^\n]*`NOT RUN`/);
  });

  function lineStartingWith(text: string, prefix: string): string {
    const line = text.split("\n").find((candidate) => candidate.startsWith(prefix));
    expect(line, `satır bulunamadı: ${prefix}`).toBeDefined();
    return line ?? "";
  }

  it("özet sayfalar koşulmayanı NOT RUN bırakır: BACKLOG kapı 1/2, implementation-status kapı 1–3, CHANGELOG kapı maddeleri (TR + EN)", () => {
    const cases = [
      { file: "docs/BACKLOG.md", gate1: "| 1 | **Antigravity", gate2: "| 2 | **ZCode", repoRoot: "depo kökü plugin'inin", gui: "masaüstü GUI", model: "model oturumu" },
      { file: "docs/en/BACKLOG.md", gate1: "| 1 | **Antigravity", gate2: "| 2 | **ZCode", repoRoot: "repository-root plugin", gui: "desktop GUI", model: "model session" },
    ] as const;
    for (const c of cases) {
      const text = docText(c.file);
      const g1 = lineStartingWith(text, c.gate1);
      expect(g1, c.file).toMatch(/\*\*NOT RUN:\*\*[^|]*macOS/);
      expect(g1, c.file).toContain(c.repoRoot);
      expect(g1, c.file).toContain("causoryn_preflight_change");
      expect(g1, c.file).toContain("causoryn_verify_change");
      const g2 = lineStartingWith(text, c.gate2);
      expect(g2, c.file).toMatch(/\*\*NOT RUN:\*\*/);
      expect(g2, c.file).toContain(c.gui);
      expect(g2, c.file).toContain(c.model);
    }
    const statusFiles = [
      { file: "docs/implementation-status.md", prefixes: ["1. **Antigravity", "2. **ZCode", "3. **Canlı macOS"] },
      { file: "docs/en/implementation-status.md", prefixes: ["1. **Antigravity", "2. **ZCode", "3. **Live macOS"] },
    ] as const;
    for (const { file, prefixes } of statusFiles) {
      const text = docText(file);
      for (const prefix of prefixes) {
        expect(lineStartingWith(text, prefix), `${file}: ${prefix}`).toContain("`NOT RUN`");
      }
    }
    const changelog = docText("CHANGELOG.md");
    expect(lineStartingWith(changelog, "- Antigravity live coverage")).toContain("`NOT RUN`");
    expect(lineStartingWith(changelog, "- Live ZCode desktop GUI")).toContain("`NOT RUN`");
    expect(lineStartingWith(changelog, "- Live macOS and Linux ARM64")).toContain("still open");
  });

  it("0.5.3 dal paketi agy koşusu ayrı yazılır (agy sürümü kayıtsız; get_agent_context / get_evidence); ZCode release zip'leri yerel zip, yalnızca 0.5.2 gerçek pazar yerinden; Linux/WSL yalnızca mod ölçümü", () => {
    for (const file of [
      "docs/BACKLOG.md",
      "docs/compatibility-matrix.md",
      "docs/implementation-status.md",
    ]) {
      const text = docText(file);
      expectNone(text, ["yayımlanmış 0.5.2 ve 0.5.3 dal paketi"], file);
      expectAll(text, ["`agy` sürümü kayıtlı değil", "`causoryn_get_agent_context` / `causoryn_get_evidence`"], file);
    }
    for (const file of [
      "docs/en/BACKLOG.md",
      "docs/en/compatibility-matrix.md",
      "docs/en/implementation-status.md",
    ]) {
      const text = docText(file);
      expectNone(text, ["published 0.5.2 and the 0.5.3 branch package"], file);
      expectAll(text, ["`agy` version not recorded", "`causoryn_get_agent_context` / `causoryn_get_evidence`"], file);
    }
    const changelog = docText("CHANGELOG.md");
    expectNone(changelog, ["`agy` 1.5.20 (2026-12-01 and 2026-12-04)"], "CHANGELOG.md");
    expectAll(changelog, ["`agy` version not recorded"], "CHANGELOG.md");

    const trStatus = docText("docs/implementation-status.md");
    expectNone(trStatus, ["release zip'i ve yayımlanmış 0.5.2 plugin'i gerçek GitHub sürüm pazar yerinden kuruldu"], "docs/implementation-status.md");
    expectAll(trStatus, ["yalnızca yayımlanmış 0.5.2 plugin'i gerçek GitHub sürüm pazar yerinden", "yerel zip olarak kuruldu"], "docs/implementation-status.md");
    const enStatus = docText("docs/en/implementation-status.md");
    expectNone(enStatus, ["the release zip and the published 0.5.2 plugin were installed from the real GitHub release marketplace"], "docs/en/implementation-status.md");
    expectAll(enStatus, ["only the published 0.5.2 plugin was installed from the real GitHub release marketplace", "installed from a local zip"], "docs/en/implementation-status.md");

    const trBacklog = docText("docs/BACKLOG.md");
    expectNone(trBacklog, ["macOS, Linux ve ARM64'te canlı host koşumu yoktur"], "docs/BACKLOG.md");
    expectAll(trBacklog, ["mod koruması ölçüldü"], "docs/BACKLOG.md");
    const enBacklog = docText("docs/en/BACKLOG.md");
    expectNone(enBacklog, ["no live host runs on macOS, Linux or ARM64"], "docs/en/BACKLOG.md");
    expectAll(enBacklog, ["mode-preservation measurement"], "docs/en/BACKLOG.md");
  });

  it("architecture.md Antigravity satırı, fikstür README'si ve implementation-status 'Bölüm 1–3' cümlesi bayat değil (TR + EN)", () => {
    expectNone(docText("docs/architecture.md"), ["`agy` CLI kurulum/smoke NOT RUN"], "docs/architecture.md");
    expectAll(docText("docs/architecture.md"), ["`agy` 1.5.16 ve 1.5.20"], "docs/architecture.md");
    expectNone(docText("docs/en/architecture.md"), ["`agy` CLI install/smoke NOT RUN"], "docs/en/architecture.md");
    expectAll(docText("docs/en/architecture.md"), ["`agy` 1.5.16 and 1.5.20"], "docs/en/architecture.md");
    const readme = docText("integrations/antigravity/causoryn/README.md");
    expectNone(readme, ["live Antigravity session `NOT RUN`)", "and a live Antigravity session that starts it need a signed-in Antigravity account and were not run"], "fikstür README");
    expectAll(readme, ["live sessions ran for the package directory", "**Live sessions (Windows, signed-in account):**", "`agy plugin list`"], "fikstür README");
    expectNone(docText("docs/implementation-status.md"), ["Bölüm 1–3 0.3.0'ı anlatır."], "docs/implementation-status.md");
    expectAll(docText("docs/implementation-status.md"), ["Bölüm 1–3 0.3.0 tabanlıdır"], "docs/implementation-status.md");
    expectNone(docText("docs/en/implementation-status.md"), ["Sections 1–3 describe 0.3.0."], "docs/en/implementation-status.md");
    expectAll(docText("docs/en/implementation-status.md"), ["Sections 1–3 are based on 0.3.0"], "docs/en/implementation-status.md");
  });

  it("Apple Silicon macos-26 bacağı main üzerinde 0.5.3 için doğrulandı (koşu 47453141998); canlı macOS/ARM64 host smoke NOT RUN kalır", () => {
    const files = [
      "docs/BACKLOG.md",
      "docs/en/BACKLOG.md",
      "docs/implementation-status.md",
      "docs/en/implementation-status.md",
      "docs/compatibility-matrix.md",
      "docs/en/compatibility-matrix.md",
      "CHANGELOG.md",
    ];
    for (const file of files) {
      const text = docText(file);
      expectNone(
        text,
        [
          "runner alınamadığı için doğrulanamadı",
          "could not be verified because no runner was acquired",
          "could not be verified on `main`",
          "ana dalda doğrulanmadı",
          "is unverified on `main`",
          "bacağını ana dalda doğrulamak",
        ],
        file,
      );
      expect(text, `${file} koşu kimliğini taşımalı`).toContain("47453141998");
    }
    for (const file of ["docs/BACKLOG.md", "docs/en/BACKLOG.md"]) {
      expect(docText(file)).toMatch(/\| 3 \|[^\n]*macOS[^\n]*Partial/);
    }
  });

  it("hosts/claude-code.md ve codex.md: 0.5.2 yayımlanmış paket ve 0.5.3 dal paketi koşumları kayıtlı", () => {
    const rows: ReadonlyArray<{ readonly file: string; readonly version: string }> = [
      { file: "docs/hosts/claude-code.md", version: "`2.1.336`" },
      { file: "docs/en/hosts/claude-code.md", version: "`2.1.336`" },
      { file: "docs/hosts/codex.md", version: "`codex-cli 0.173.0`" },
      { file: "docs/en/hosts/codex.md", version: "`codex-cli 0.173.0`" },
    ];
    for (const { file, version } of rows) {
      const text = docText(file);
      const dec04 = text.split("\n").filter((line) => line.startsWith("| `2026-12-04` |"));
      expect(dec04.length, `${file}: 2026-12-04 için iki satır (0.5.2 ve 0.5.3) olmalı`).toBe(2);
      expect(dec04[0], file).toContain(version);
      expect(dec04[0], file).toContain("0.5.2");
      expect(dec04[1], file).toContain("0.5.3");
      expect(dec04[1], file).toContain("Generated.cs");
    }
  });

  it("project-overview.tr-en.md: başlık, sürüm çizgisi, bilinen sınırlar ve canlı host paragrafı 0.6.0 gerçeğiyle senkron (TR + EN)", () => {
    const text = docText("docs/project-overview.tr-en.md");
    expectNone(
      text,
      [
        "(0.3.0, Pre-1.0)",
        "Bilinen sınırlar (0.3.0): Antigravity `agy` CLI kurulum/smoke NOT RUN",
        "Known limits (0.3.0): Antigravity `agy` CLI install/smoke NOT RUN",
        "Canlı host CLI koşumları 0.3.0 öncesinde, 29 araçlık katalogla kaydedildi",
        "The live host CLI runs were recorded before 0.3.0, against the 29-tool catalog",
        "CLI host düzeyinde net durum 2/3 gerçek koşumdur",
        "Net CLI host runs: **2/3 real runs, 1/3 open**",
        "`agy` ikilisi doğrulama makinesinde yok",
        "no `agy` binary on the verification machine",
        "0.3.0 profil davranışı canlı host CLI'larıyla yeniden koşulmadı",
        "has not been re-run on the live host CLIs",
      ],
      "docs/project-overview.tr-en.md",
    );
    expectAll(
      text,
      [
        "Kapsamlı Proje Dokümanı (0.6.0, Pre-1.0)",
        "Comprehensive Project Document (0.6.0, Pre-1.0)",
        "**`0.6.0`**",
        "`0.5.3` Roslyn F29",
        "1.5.20",
        "ZCode CLI 0.17.1",
        "Apple Silicon `macos-26`",
        "47453141998",
        "visualizer gerçek tarayıcı koşusu yok",
        "no real-browser visualizer run",
      ],
      "docs/project-overview.tr-en.md",
    );
  });

  it("hosts/zcode.md: gerçek release pazar yerinden kurulum (ZCode CLI 0.17.1, 0.5.2) kayıtlı; GUI + ve model oturumu NOT RUN kalır", () => {
    const tr = docText("docs/hosts/zcode.md");
    expectNone(tr, ["henüz hiçbir release bu varlıkları taşımıyor"], "docs/hosts/zcode.md");
    expectAll(tr, ["ZCode CLI 0.17.1", "computeInvoiceTotal", "265", "yerel zip"], "docs/hosts/zcode.md");
    expect(tr).toMatch(/\*\*\+\*\* iletişim kutusu[^\n]*`NOT RUN`/);
    expect(tr).toMatch(/model oturumu[^\n]*`NOT RUN`/);
    const en = docText("docs/en/hosts/zcode.md");
    expectNone(en, ["no release has the assets yet"], "docs/en/hosts/zcode.md");
    expectAll(en, ["computeInvoiceTotal", "265", "local zip"], "docs/en/hosts/zcode.md");
    expect(en).toMatch(/\*\*\+\*\* dialog[^\n]*`NOT RUN`/);
    expect(en).toMatch(/model session[^\n]*`NOT RUN`/);
  });

  it("CHANGELOG [Unreleased]: agy ve macOS CI kapı satırları güncel, belgeler bölümü canlı koşumları kaydeder", () => {
    const text = docText("CHANGELOG.md");
    const start = text.indexOf("## [Unreleased]");
    expect(text.indexOf("## [0.6.0]")).toBeGreaterThan(start);
    const end = text.indexOf("## [0.5.3]");
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const unreleased = text.slice(start, end);
    expectNone(
      unreleased,
      ["`macos-15`", "the live session is still reported `NOT RUN`", "needs a signed-in Antigravity account"],
      "CHANGELOG [Unreleased]",
    );
    expectAll(
      unreleased,
      ["`macos-26-intel`", "`macos-26`", "`agy` 1.5.20", "\n### Documentation\n", "0.4.0"],
      "CHANGELOG [Unreleased]",
    );
  });

  it("CHANGELOG [0.6.0]: the stray roots/list_changed fix, the measured eras and the remaining NOT RUN items", () => {
    const text = docText("CHANGELOG.md");
    const start = text.indexOf("## [0.6.0]");
    const end = text.indexOf("## [0.5.3]");
    const unreleased = text.slice(start, end);
    expectAll(
      unreleased,
      [
        "**A stray `notifications/roots/list_changed` could pin a 2026-07-28 connection to the 2025 era:**",
        "`classifyOpeningMessage`",
        "arrives before any `initialize` request on the connection",
        "Antigravity `agy` 1.5.25 selects 2026-07-28 and answers the in-call roots request",
        "with `CODEX_MCP_PROTOCOL_VERSION=2025-11-25` (the variable had no effect; no 2025-era fallback)",
        "Still `NOT RUN`: the era the ZCode app selects and its in-app model session",
      ],
      "CHANGELOG [0.6.0]",
    );
    expectNone(
      unreleased,
      ["the 2026-07-28 mode is an opt-in", "Protocol eras are `NOT RUN` live", "states the `CODEX_MCP_PROTOCOL_VERSION=2026-07-28` opt-in and no default"],
      "CHANGELOG [0.6.0]",
    );
  });

  it("compatibility matrix item 7 records the measured eras and keeps ZCode's app era and Apple Silicon NOT RUN (TR + EN)", () => {
    const tr = docText("docs/compatibility-matrix.md");
    const en = docText("docs/en/compatibility-matrix.md");
    expectAll(tr, ["7. **Protokol dönemi: Windows x64'te `Partial`.**", "(2025 dönemine geri dönüş yok)", "`NOT RUN`: ZCode uygulamasının seçtiği dönem"], "docs/compatibility-matrix.md");
    expectAll(en, ["7. **Protocol era: `Partial` on Windows x64.**", "(no 2025-era fallback)", "`NOT RUN`: the era the ZCode app selects"], "docs/en/compatibility-matrix.md");
    expectNone(tr, ["7. **Protokol dönemi: `NOT RUN`.**"], "docs/compatibility-matrix.md");
    expectNone(en, ["7. **Protocol era: `NOT RUN`.**"], "docs/en/compatibility-matrix.md");
  });

  it("Security Pass names the v2 SDK packages, not @modelcontextprotocol/sdk 1.32.2 (TR + EN)", () => {
    for (const file of ["docs/security-pass.md", "docs/en/security-pass.md"]) {
      const text = docText(file);
      expectAll(text, ["`@modelcontextprotocol/server` **2.4.0**", "`@modelcontextprotocol/client` 2.4.0"], file);
      expectNone(text, ["**1.32.2**"], file);
    }
  });
});

/**
 * Java, Kotlin ve PHP (web-tree-sitter): dokümanlardaki dil satırları, iddia cümleleri ve sayımlar.
 * Her iddia TR ve EN dokümanda birlikte aranır; iki dil birbirinden ayrışamaz.
 */
describe("Java, Kotlin ve PHP dil analizörleri: dil satırları, iddia cümleleri ve sayımlar (TR + EN)", () => {
  const docRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const read = (rel: string): string => readFileSync(path.join(docRoot, ...rel.split("/")), "utf8");
  const pair = (rel: string): ReadonlyArray<readonly [string, string]> => [
    [rel, read(rel)],
    [`docs/en/${rel.slice("docs/".length)}`, read(`docs/en/${rel.slice("docs/".length)}`)],
  ];
  const tableRow = (text: string, needle: string): string | undefined =>
    text.split("\n").find((line) => line.startsWith("|") && line.includes(needle));

  it("language-analyzers: üç dil satırı, çalışma modeli ve sidecar'sız yerleşik worker", () => {
    for (const [rel, text] of pair("docs/language-analyzers.md")) {
      for (const [id, grammar, framework] of [
        ["java-worker", "tree-sitter-java", "junit5"],
        ["kotlin-worker", "tree-sitter-kotlin", "kotest"],
        ["php-worker", "tree-sitter-php", "phpunit"],
      ] as const) {
        const row = tableRow(text, `\`${id}\``);
        expect(row, `${rel}: ${id} yetenek satırı`).toBeTruthy();
        expect(row, `${rel}: ${id} sürümü`).toContain("`0.1.0`");
        expect(row, `${rel}: ${id} çalışma modeli`).toContain("adapters/jvm-php");
        expect(row, `${rel}: ${id} test çerçevesi`).toContain(framework);
        expect(text, `${rel}: ${grammar}`).toContain(grammar);
      }
      expect(tableRow(text, "`java-worker`"), rel).toContain("Spring");
      expect(tableRow(text, "`java-worker`"), rel).toContain("JAX-RS");
      expect(tableRow(text, "`kotlin-worker`"), rel).toContain("Ktor");
      expect(tableRow(text, "`php-worker`"), rel).toContain("Laravel");
      expect(tableRow(text, "`php-worker`"), rel).toContain("Symfony");
      for (const token of ["web-tree-sitter", "0.27.2", "native/tree-sitter-worker", "--permission"]) {
        expect(text, `${rel}: ${token}`).toContain(token);
      }
    }
  });

  it("language-analyzers: zaman korumaları, kota formülleri, belirlilik notu ve V8 bayrakları", () => {
    for (const [rel, text] of pair("docs/language-analyzers.md")) {
      for (const token of [
        "`max(30 s, 20 s + bytes / 64 KiB per s)`",
        "`max(T/2, T - max(5 s, 20 % of T))`",
        "`5,000 ms + bytes / 64`",
        "`10,000 + bytes / 16`",
        "PARSE_TIME_EXCEEDED",
        "REQUEST_DEADLINE_EXCEEDED",
        "PARSE_BUDGET_EXCEEDED",
        "GRAMMAR_INTEGRITY_FAILED",
        "RESPONSE_TRUNCATED",
        "--liftoff-only",
        "--max-semi-space-size=8",
        "--max-semi-space-size=4",
        "--optimize-for-size",
        "154",
        "175",
        "128",
        "507",
      ]) {
        expect(text, `${rel}: ${token}`).toContain(token);
      }
    }
  });

  it("language-analyzers: desteklenmeyenler (Route::resource, Ktor ROUTES_TO, *.gradle.kts) ve parmak izi blokları", () => {
    for (const [rel, text] of pair("docs/language-analyzers.md")) {
      for (const token of [
        "Route::resource",
        "apiResource",
        "*.gradle.kts",
        "unsupportedConstructs",
        "javastate=",
        "kotlinstate=",
        "phpstate=",
        "javaopts=",
        "modules2",
        "derive=contracts2+modules2",
        "pom.xml",
        "composer.json",
      ]) {
        expect(text, `${rel}: ${token}`).toContain(token);
      }
      expect(text, `${rel}: eski modules1 parmak izi örneği kalmamalı`).not.toContain("derive=contracts2+modules1");
    }
  });

  it("architecture: 6 adapter paketi, 5 native sidecar, 19 workspace paketi, 18 tsconfig referansı (TR + EN)", () => {
    for (const [rel, text] of pair("docs/architecture.md")) {
      expect(text, `${rel}: adapters/jvm-php`).toContain("`adapters/jvm-php`");
      expect(text, `${rel}: native/tree-sitter-worker`).toContain("`native/tree-sitter-worker`");
      expect(text, `${rel}: 41 girdili manifest`).toMatch(/\*\*41[- ](?:kayıtlı|entry)\*\*/);
      expect(text, `${rel}: eski 36 girdili manifest kalmamalı`).not.toMatch(/\b36[- ](?:kayıtlı|entry|girdi)/);
    }
    const en = read("docs/en/architecture.md");
    expect(en).toMatch(/\b19\b[^\n]*workspace package/i);
    expect(en).toMatch(/tsconfig\.json[^\n]*\b18\b[^\n]*reference/i);
    expect(en).toMatch(/\b5\b[^\n]*native/i);
  });

  it("bundle manifest girdi sayısı 41: belgeler ve (varsa) gerçek dist/bundle-manifest.json aynı sayıyı söyler", () => {
    const current: ReadonlyArray<readonly [string, RegExp]> = [
      ["docs/compatibility-matrix.md", /\b41 dosya\b/],
      ["docs/en/compatibility-matrix.md", /\b41 files\b/],
      ["docs/adr/ADR-002-no-llm.md", /\b41\b/],
      ["docs/en/adr/ADR-002-no-llm.md", /\b41\b/],
      ["docs/hosts/claude-code.md", /\b41 girdili\b/],
      ["docs/en/hosts/claude-code.md", /\b41-entry\b/],
      ["docs/hosts/codex.md", /\b41 girdili\b/],
      ["docs/en/hosts/codex.md", /\b41-entry\b/],
    ];
    for (const [rel, re] of current) {
      expect(read(rel), `${rel}: 41 girdili manifest`).toMatch(re);
      expect(read(rel), `${rel}: eski 36 girdili manifest kalmamalı`).not.toMatch(
        /\b36[- ](?:girdili|girdi|kayıtlı|entry|files|dosya)\b/,
      );
    }
    for (const rel of ["docs/hosts/zcode.md", "docs/hosts/antigravity.md", "docs/en/hosts/zcode.md", "docs/en/hosts/antigravity.md"]) {
      expect(read(rel), `${rel}: eski 36 girdili manifest kalmamalı`).not.toMatch(
        /\b36[- ](?:girdili|girdi|kayıtlı|entry|files|dosya|SHA-256 entries)\b/,
      );
    }
    const manifestPath = path.join(docRoot, "packages", "mcp-server", "dist", "bundle-manifest.json");
    if (existsSync(manifestPath)) {
      let count: number | undefined;
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { files?: Record<string, string> };
        count = Object.keys(manifest.files ?? {}).length;
      } catch {
        count = undefined; // yarım yazılmış manifest (koşut derleme): sayım atlanır
      }
      if (count !== undefined) expect(count).toBe(41);
    }
  });

  it("benchmarks: ölçülen bellek zirveleri ve zamanlamanın %50 oynadığı, belleğin kararlı olduğu cümlesi (TR + EN)", () => {
    for (const [rel, text] of pair("docs/benchmarks.md")) {
      for (const token of ["154", "175", "128", "507", "583", "116", "--liftoff-only", "VmHWM", "node:24"]) {
        expect(text, `${rel}: ${token}`).toContain(token);
      }
      expect(text, `${rel}: %50 zamanlama oynaklığı`).toMatch(/(?:50 %|%50|50 percent|50%)/);
    }
  });

  it("compatibility-matrix: Java/Kotlin/PHP için canlı host satırı eklenmedi (canlı dört-host koşusu NOT RUN)", () => {
    for (const [rel, text] of pair("docs/compatibility-matrix.md")) {
      expect(text, `${rel}: canlı host satırı Java/Kotlin/PHP iddia etmemeli`).not.toMatch(/\|[^\n]*\b(?:Java|Kotlin|PHP)\b[^\n]*\|[^\n]*\b(?:PASS|Verified|Doğrulandı)\b/);
    }
  });

  it("ADR-015: karar, alternatifler ve artık riskler TR ve EN çiftinde var; yerel imza doğrulaması iddia edilmez", () => {
    const tr = read("docs/adr/ADR-015-tree-sitter-wasm-languages.md");
    const en = read("docs/en/adr/ADR-015-tree-sitter-wasm-languages.md");
    for (const [rel, text] of [
      ["TR", tr],
      ["EN", en],
    ] as const) {
      for (const token of [
        "web-tree-sitter",
        "0.27.2",
        "tree-sitter-java",
        "0.23.5",
        "tree-sitter-kotlin",
        "1.1.0",
        "tree-sitter-php",
        "0.25.2",
        "adapters/jvm-php",
        "--permission",
        "grammars.lock.json",
        "4fdeac4c",
        "7009d694",
        "48127939",
      ]) {
        expect(text, `${rel}: ${token}`).toContain(token);
      }
    }
    expect(tr).toContain("## Karar");
    expect(tr).toContain("## Değerlendirilen Alternatifler");
    expect(tr).toContain("## Artık Riskler");
    expect(en).toContain("## Decision");
    expect(en).toContain("## Alternatives Considered");
    expect(en).toContain("## Residual Risks");
    expect(tr).toMatch(/imzalar[^\n]*yerel(?:de)?[^\n]*doğrulanma/i);
    expect(en).toMatch(/signatures[^\n]*not verified locally/i);
    expect(en).toMatch(/seat belt/i);
    expect(read("docs/en/README.md")).toContain("adr/ADR-015-tree-sitter-wasm-languages.md");
    expect(read("docs/README.md")).toContain("adr/ADR-015-tree-sitter-wasm-languages.md");
  });

  it("README ve doküman merkezleri: dil listeleri Java, Kotlin ve PHP'yi içerir; '5 dil' ifadesi kalmaz", () => {
    for (const rel of ["README.md", "docs/README.md", "docs/en/README.md", "packages/causoryn/README.md", "adapters/jvm-php/README.md"]) {
      const text = read(rel);
      for (const language of ["Java", "Kotlin", "PHP"]) {
        expect(text, `${rel}: ${language}`).toContain(language);
      }
    }
    for (const rel of ["README.md", "docs/README.md", "docs/en/README.md", "packages/causoryn/README.md"]) {
      expect(read(rel), `${rel}: eski 5 dil başlığı`).not.toMatch(/5-Dil Analiz|5-Language Analyzers/);
    }
    for (const rel of ["integrations/zcode/causoryn/skills/map-system/SKILL.md"]) {
      expect(read(rel), `${rel}: dil listesi`).toMatch(/Java[^\n]*Kotlin[^\n]*PHP/);
    }
  });

  it("CHANGELOG [Unreleased]: Java/Kotlin/PHP girişi sınırları, determinizm notunu, ölçümleri ve NOT RUN kalemlerini içerir", () => {
    const text = read("CHANGELOG.md");
    const start = text.indexOf("## [Unreleased]");
    expect(text.indexOf("## [0.6.0]")).toBeGreaterThan(start);
    const end = text.indexOf("## [0.5.3]");
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const unreleased = text.slice(start, end);
    for (const token of [
      "Java",
      "Kotlin",
      "PHP",
      "web-tree-sitter",
      "PARSE_TIME_EXCEEDED",
      "REQUEST_DEADLINE_EXCEEDED",
      "byte-identical",
      "Route::resource",
      "NOT RUN",
      "Apple Silicon",
      "507",
    ]) {
      expect(unreleased, `CHANGELOG [Unreleased]: ${token}`).toContain(token);
    }
  });

  const lineStarting = (text: string, prefix: string | readonly string[], label: string): string => {
    const prefixes = typeof prefix === "string" ? [prefix] : prefix;
    const line = text.split("\n").find((candidate) => prefixes.some((one) => candidate.startsWith(one)));
    expect(line, `${label}: satır bulunamadı: ${prefixes.join(" | ")}`).toBeDefined();
    return line ?? "";
  };

  it("ADR-002: 19 paket / 20 manifest, web-tree-sitter bağımlılık listesinde, ağ taraması worker bundle'ının fetch( noktalarını açıkça söyler (TR + EN)", () => {
    for (const [rel, text] of pair("docs/adr/ADR-002-no-llm.md")) {
      expect(text, `${rel}: web-tree-sitter`).toContain("`web-tree-sitter`");
      expect(text, `${rel}: eski 18 paket sayımı kalmamalı`).not.toMatch(/\b18 npm workspace/);
      expect(text, `${rel}: 19 paket / 20 manifest`).toMatch(/\b19 npm workspace[^\n]*\b20 `package\.json`/);
      const scan = lineStarting(text, ["| Statik ağ taraması", "| Static network scan"], rel);
      for (const token of ["mcp-server.mjs", "tree-sitter-worker.mjs", "fetch(", "web-tree-sitter", "tests/bundle-transport-absence.test.ts"]) {
        expect(scan, `${rel}: ağ taraması satırı: ${token}`).toContain(token);
      }
    }
  });

  it("tool-contracts ve wiki-spec: UNSUPPORTED_LANGUAGE ve language filtresi Java, Kotlin ve PHP'yi sayar (TR + EN)", () => {
    for (const rel of ["docs/tool-contracts.md", "docs/en/tool-contracts.md"]) {
      const row = lineStarting(read(rel), "| `UNSUPPORTED_LANGUAGE`", rel);
      for (const language of ["`csharp`", "`go`", "`java`", "`javascript`", "`kotlin`", "`php`", "`python`", "`rust`", "`typescript`"]) {
        expect(row, `${rel}: ${language}`).toContain(language);
      }
    }
    for (const rel of ["docs/wiki-spec.md", "docs/en/wiki-spec.md"]) {
      const text = read(rel);
      const line = text.split("\n").find((candidate) => candidate.includes("`javascript` is the language") || candidate.includes("`javascript`, TypeScript analyzer"));
      expect(line, `${rel}: language filtresi satırı`).toBeDefined();
      for (const language of ["`java`", "`kotlin`", "`php`"]) {
        expect(line, `${rel}: ${language}`).toContain(language);
      }
    }
  });

  it("durum sayfaları: kapı 14 (Java, Kotlin, PHP) üç NOT RUN kalemini taşır; kapı 13 koşusunun worker'dan önce olduğu yazılır; kapı 6 sekiz dil der (TR + EN)", () => {
    const cases = [
      { rel: "docs/BACKLOG.md", gate14: "| 14 | **Java", gate13: "| 13 | **Yeni", gate6: "| 6 | **Sidecar", before: "öncedir", eight: "sekiz dilde", five: "beş dilde", cyc: "sekiz analyzer" },
      { rel: "docs/en/BACKLOG.md", gate14: "| 14 | **Java", gate13: "| 13 | **Live", gate6: "| 6 | **`Test`", before: "predates", eight: "all eight languages", five: "all five languages", cyc: "all eight analyzers" },
      { rel: "docs/implementation-status.md", gate14: "14. **Java", gate13: "13. **Yeni", gate6: "6. **Sidecar", before: "öncedir", eight: "sekiz dilde", five: "beş dilde", cyc: "" },
      { rel: "docs/en/implementation-status.md", gate14: "14. **Java", gate13: "13. **Live", gate6: "6. **`Test`", before: "predates", eight: "all eight languages", five: "all five languages", cyc: "" },
    ] as const;
    for (const c of cases) {
      const text = read(c.rel);
      const g14 = lineStarting(text, c.gate14, c.rel);
      for (const token of ["Java, Kotlin", "PHP", "NOT RUN", "Apple Silicon", "Linux", "macOS", "SHA-256"]) {
        expect(g14, `${c.rel}: kapı 14: ${token}`).toContain(token);
      }
      expect(lineStarting(text, c.gate13, c.rel), `${c.rel}: kapı 13 worker'dan önce`).toContain(c.before);
      const g6 = lineStarting(text, c.gate6, c.rel);
      expect(g6, `${c.rel}: kapı 6`).toContain(c.eight);
      expect(g6, `${c.rel}: kapı 6 eski sayım`).not.toContain(c.five);
      if (c.cyc !== "") expect(text, `${c.rel}: cyclomatic`).toContain(c.cyc);
    }
    for (const rel of ["docs/implementation-status.md", "docs/en/implementation-status.md"]) {
      const row = lineStarting(read(rel), "| **Java / Kotlin / PHP", rel);
      expect(row, `${rel}: alt sistem satırı`).toContain("**Partial**");
      expect(row, `${rel}: alt sistem satırı NOT RUN`).toContain("`NOT RUN`");
    }
    const changelog = read("CHANGELOG.md");
    expect(changelog).toContain("the same 14 gates as this file");
    expect(changelog).not.toContain("the same 13 gates as this file");
  });

  it("language-analyzers: sınırlar istek başınadır ve istek bir dilin tamamıdır; saat bağımlı üçüncü yol (host öldürmesi) adlandırılır; Java/Kotlin/PHP kısa devre ve L2 listelerinde (TR + EN)", () => {
    for (const [rel, text] of pair("docs/language-analyzers.md")) {
      const response = lineStarting(text, ["| Yanıt |", "| Response |"], rel);
      expect(response, `${rel}: yanıt satırı toplam kaynak`).toMatch(/1,5 MB|1\.5 MB/);
      expect(response, `${rel}: yanıt satırı tek dosya anlatımı kalmamalı`).not.toMatch(/tek bir 2 MB|a single 2 MB/);
      const note = lineStarting(text, ["**Sınırlar istek başınadır", "**The limits are per request"], rel);
      const counts = rel.startsWith("docs/en/") ? ["5,000", "64,000,000"] : ["5.000", "64.000.000"];
      for (const token of [...counts, "LIMIT_EXCEEDED", "`L0`"]) {
        expect(note, `${rel}: istek başına notu: ${token}`).toContain(token);
      }
      const determinism = lineStarting(text, ["**Determinizm notu.", "**Determinism note."], rel);
      expect(determinism, `${rel}: determinizm notu host öldürmesi`).toMatch(/öldürme|kill/);
      expect(determinism, `${rel}: determinizm notu 'tek yol' kalmamalı`).not.toMatch(/tek yoldur|tek yol budur|the only way/);
      const shortCircuit = lineStarting(text, ["| kısa devre işleçleri", "| short-circuit operators"], rel);
      for (const language of ["Java", "Kotlin", "PHP"]) {
        expect(shortCircuit, `${rel}: kısa devre: ${language}`).toContain(language);
      }
      const l2 = lineStarting(text, "- **`L2`", rel);
      for (const language of ["Java", "Kotlin"]) {
        expect(l2, `${rel}: L2 maddesi: ${language}`).toContain(language);
      }
    }
  });

  it("doctor: yerleşik dil uyarısı DEGRADED verir ama UNHEALTHY / NOT CONFIGURED önce gelir (TR + EN)", () => {
    for (const rel of ["docs/cli-and-configuration.md", "docs/en/cli-and-configuration.md"]) {
      const item = lineStarting(read(rel), "10. **", rel);
      for (const token of ["DEGRADED", "UNHEALTHY", "NOT CONFIGURED"]) {
        expect(item, `${rel}: ${token}`).toContain(token);
      }
    }
  });

  it("map-system skili: iki kopya aynıdır ve sekiz dilin sembol düğümlerinin bildirim aralığı taşıdığını söyler", () => {
    const canonical = read("skills/map-system/SKILL.md");
    expect(read("integrations/zcode/causoryn/skills/map-system/SKILL.md")).toBe(canonical);
    const flat = canonical.replace(/\s+/g, " ");
    expect(flat).toContain("Symbol nodes in all eight languages");
    expect(flat).toMatch(/`File`, `UnknownExternal` and most `Endpoint` nodes only anchor the file/);
    expect(flat, "C#, Python, Go ve Rust düğümleri artık yalnızca dosyaya çapalanmış sayılmaz").not.toMatch(/C#, Python, Go, and Rust node locations only anchor/);
  });

  it("language-analyzers: PHP çıplak çağrısı, Kotlin lambdası ve yapıcıların miras alınmaması dürüst kurallarla yazılıdır (TR + EN)", () => {
    for (const [rel, text] of pair("docs/language-analyzers.md")) {
      const en = rel.startsWith("docs/en/");
      const php = lineStarting(text, en ? "- **PHP:** a bare `f()`" : "- **PHP:** çıplak `f()`", rel);
      expect(php, `${rel}: PHP çıplak çağrı yalnızca işlev`).toContain(en ? "function call only" : "yalnızca bir işlev çağrısıdır");
      expect(php, `${rel}: PHP çıplak çağrı metoda gitmez`).toContain(en ? "never reaches a method" : "metoduna asla gitmez");
      expect(php, `${rel}: parent::__construct()`).toContain("`parent::__construct()`");
      const lambda = lineStarting(text, en ? "- **Lambdas:**" : "- **Lambdalar:**", rel);
      for (const token of ["Kotlin", "`heuristic`", "Java", "`verified`"]) {
        expect(lambda, `${rel}: lambda maddesi: ${token}`).toContain(token);
      }
      const constructors = lineStarting(text, en ? "- **Java and Kotlin constructors are not inherited.**" : "- **Java ve Kotlin yapıcıları miras alınmaz.**", rel);
      for (const token of ["`verified`", "`heuristic`", en ? "implicit constructor" : "örtük yapıcı"]) {
        expect(constructors, `${rel}: yapıcı maddesi: ${token}`).toContain(token);
      }
      const anonymous = lineStarting(text, en ? "- **Java anonymous class and enum-constant bodies" : "- **Java anonim sınıf ve enum sabiti gövdesi", rel);
      for (const token of ["`this.m()`", "`super.m()`", "`unresolved`", "`heuristic`"]) {
        expect(anonymous, `${rel}: anonim gövde maddesi: ${token}`).toContain(token);
      }
    }
    const changelog = read("CHANGELOG.md");
    for (const token of [
      "a bare `f()` is a function call only",
      "Java and Kotlin constructors are not inherited",
      "an unqualified call is at most `heuristic` whatever it reaches",
      "Java lambda bodies stay `verified`",
    ]) {
      expect(changelog, `CHANGELOG: ${token}`).toContain(token);
    }
  });

  it("tool-contracts: rota kayıtları Java, Kotlin ve PHP'yi sayar; Ktor ve closure rotaları ROUTES_TO vermez (TR + EN)", () => {
    for (const [rel, text] of pair("docs/tool-contracts.md")) {
      const line = lineStarting(text, ["**Route kayıtları kontrat çapası olarak.**", "**Route registrations as contract anchors.**"], rel);
      expect(line, `${rel}: sağlayıcı listesi`).toMatch(/TypeScript\/JavaScript, Java, Kotlin (?:ve|and) PHP/);
      for (const token of ["Spring", "JAX-RS", "Laravel", "Symfony", "Ktor", "ROUTES_TO"]) {
        expect(line, `${rel}: ${token}`).toContain(token);
      }
    }
  });

  it("language-analyzers ve README: dosya kuralları ve yanıt sınırı kesmesi koddaki gibi anlatılır (TR + EN)", () => {
    const en = readFileSync(path.join(docRoot, "docs/en/language-analyzers.md"), "utf8");
    const tr = readFileSync(path.join(docRoot, "docs/language-analyzers.md"), "utf8");
    const readme = readFileSync(path.join(docRoot, "adapters/jvm-php/README.md"), "utf8");
    const changelog = readFileSync(DOC_PATHS.changelog, "utf8");
    expect(en).not.toContain("keeps all declarations");
    expect(tr).not.toContain("tüm bildirimleri korur");
    expect(en).toContain("does not keep every declaration");
    expect(tr).toContain("her bildirimi korumaz");
    expect(en).toContain("withheld by the host");
    expect(tr).toContain("host göndermez");
    for (const text of [en, tr, readme, changelog]) {
      expect(text, "backslash is normalized by the host and cannot be a reason").not.toMatch(/or a backslash|ters eğik çizgi/);
    }
    expect(en).toContain("at most 20 path lines plus one line");
    expect(readme).toContain("at most 20 path lines plus one line");
  });

  it("CHANGELOG, ADR-002, tool-contracts: türetme belirteci, fast-check ve Kotlin JAX-RS iddiaları doğru (TR + EN)", () => {
    const changelog = readFileSync(DOC_PATHS.changelog, "utf8");
    expect(changelog).not.toContain("bit for bit");
    expect(changelog).toContain("every index is rebuilt once");
    for (const rel of ["docs/adr/ADR-002-no-llm.md", "docs/en/adr/ADR-002-no-llm.md"]) {
      expect(readFileSync(path.join(docRoot, rel), "utf8"), rel).toContain("`fast-check`");
    }
    expect(readFileSync(path.join(docRoot, "docs/en/tool-contracts.md"), "utf8")).toContain("JAX-RS routes (Java and Kotlin)");
    expect(readFileSync(path.join(docRoot, "docs/tool-contracts.md"), "utf8")).toContain("JAX-RS rotaları (Java ve Kotlin)");
    for (const rel of ["docs/benchmarks.md", "docs/en/benchmarks.md"]) {
      expect(readFileSync(path.join(docRoot, rel), "utf8"), rel).not.toMatch(/at the release gate|sürüm kapısında paketlenmiş/);
    }
  });

  it("language-analyzers ve CHANGELOG: lambda/anonim kuralı, Kotlin kurucu sırası ve eksik istek kuralı koddaki gibidir (TR + EN)", () => {
    const en = readFileSync(path.join(docRoot, "docs/en/language-analyzers.md"), "utf8");
    const tr = readFileSync(path.join(docRoot, "docs/language-analyzers.md"), "utf8");
    const changelog = readFileSync(DOC_PATHS.changelog, "utf8");
    for (const text of [en, tr, changelog]) {
      expect(text).not.toContain("any member match inside a Kotlin lambda");
      expect(text).not.toContain("Kotlin lambdası içindeki her üye eşleşmesi");
      expect(text).toContain("FILES_NOT_SENT");
      expect(text).toContain("the request is incomplete; a closer declaration may be in a file that was not analyzed");
      expect(text).toContain("incomplete");
    }
    expect(en).toContain("an unqualified call is at most `heuristic` whatever it reaches");
    expect(tr).toContain("niteliksiz bir çağrı, nereye giderse gitsin");
    expect(en).toContain("A Kotlin `this.f()` or `super.f()` that matches an enclosing member in a lambda is `heuristic`");
    expect(tr).toContain("kapsayan bir üyeyle eşleşen Kotlin `this.f()` ya da `super.f()` `heuristic` olur");
    expect(en).toContain("whichever class is declared first");
    expect(tr).toContain("hangi sınıf önce bildirilirse bildirilsin");
    expect(en).toContain("A type nested in another type or declared inside a function body is not visible at the class and never stands in for a top-level type of that name");
    expect(tr).toContain("Başka bir türün içine yerleştirilmiş ya da bir fonksiyon gövdesinde bildirilen tür sınıfın göreceği bir tür değildir ve aynı adlı üst düzey türün yerini asla almaz");
    expect(en).not.toContain("is not prescanned and counts as a candidate");
    expect(tr).not.toContain("ön taramaya girmez ve aday sayılır");
    // The spec walk has a bound: a supertype graph over 512 types of the file is a candidate, as the builder rule says.
    expect(en).toContain("when the supertype graph the class reaches holds more than 512 types of the file (the class itself counted; the answer does not depend on which class is decided first)");
    expect(tr).toContain("sınıfın ulaştığı üst tür grafiği dosyanın 512'den fazla türünü içeriyorsa (sınıfın kendisi sayılır; cevap hangi sınıfın önce karara bağlandığına bağlı değildir)");
    expect(changelog).toContain("a supertype graph that reaches more than 512 types of the file (the class included; the answer does not depend on which class is decided first)");
    // Kotlin: a call without a receiver reaches the companion object; `parent::foo()` skips the calling class and its traits.
    expect(en).toContain("A call without a receiver also reaches the companion object of the class and its supertypes, then the companion objects of its superclasses in inheritance order (each with its supertypes), after the class's own members and before outer types and top-level functions; `this.f()` does not reach the companion.");
    expect(tr).toContain("ardından üst sınıflarının companion nesnelerine (kalıtım sırasıyla, her biri kendi üst türleriyle) de ulaşır; `this.f()` companion'a ulaşmaz.");
    expect(changelog).toContain("then the companion objects of its superclasses in inheritance order, after the class's own members and before outer classes and top-level functions; `this.f()` does not reach the companion.");
    expect(en).toContain("`parent::foo()` skips the calling class and its traits");
    expect(tr).toContain("`parent::foo()` çağıran sınıfı ve onun trait'lerini atlar");
    // The doctor takes each file's kind from one listing and never opens a link; its one residual is named where its tree-sitter check is documented.
    const doctorEn = readFileSync(path.join(docRoot, "docs/en/cli-and-configuration.md"), "utf8");
    const doctorTr = readFileSync(path.join(docRoot, "docs/cli-and-configuration.md"), "utf8");
    const residualEn = "On Windows, a swap of the file for a link between the directory listing and the open can open the link target once. The identity check made after the open (device and file ID, not a link) rejects the file before any read.";
    const residualTr = "Windows'ta, dizin listelemesi ile açma arasında bir dosyanın bağlantıyla değiştirilmesi, bağlantının hedefinin bir kez açılmasına yol açabilir. Açılıştan sonra yapılan kimlik denetimi (aygıt ve dosya kimliği, bağlantı olmaması) dosyayı herhangi bir okuma yapılmadan reddeder.";
    expect(doctorEn).toContain(residualEn);
    expect(doctorTr).toContain(residualTr);
    expect(doctorEn).toContain("comes from one listing of `dist/tree-sitter`");
    expect(doctorTr).toContain("`dist/tree-sitter` dizininin tek bir listelenmesinden gelir");
    expect(changelog).toContain(residualEn);
    expect(changelog).toContain("comes from one listing of `dist/tree-sitter`");
    for (const text of [doctorEn, doctorTr, changelog]) {
      expect(text).not.toContain("between the examination and the open");
      expect(text).not.toContain("reported as changed before any open");
      expect(text).not.toContain("inceleme ile açma arasındaki");
    }
    // A call is verified only when its target is proven by uniqueness; the language order only chooses the target.
    const protocol = readFileSync(path.join(docRoot, "native/tree-sitter-worker/PROTOCOL.md"), "utf8");
    const uniquenessEn = "A call is `verified` only when its target is proven by uniqueness.";
    for (const text of [en, changelog, protocol]) expect(text).toContain(uniquenessEn);
    expect(tr).toContain("Bir çağrı yalnızca hedefi tekillikle kanıtlanabiliyorsa `verified` olur.");
    for (const text of [en, changelog, protocol]) {
      expect(text).toContain("is `verified` only when it is the only candidate of that name in the whole search, every supertype graph of the search is closed (no supertype outside the request, no cut by a hop or scan cap, no unproven binding in an incomplete request), and, in PHP, no trait `use` has an `insteadof`/`as` adaptation.");
      expect(text).toContain("`several declarations of this name are visible; overriding is not modelled`");
      expect(text).toContain("`a trait adaptation (insteadof/as) applies`");
      expect(text).toContain("The worker models access");
      expect(text).toContain("overriding, sub-interface defaults, abstract against concrete declarations or trait conflict resolution");
      expect(text).toContain("In PHP, methods and functions are matched by name at any arity (there is no overloading) and without regard to ASCII case; constructors keep the argument-count check for the existing mismatch downgrade.");
    }
    expect(tr).toContain("ancak şu üç koşul birlikte sağlanırsa `verified` olur: o isimde tüm aramadaki tek aday olması, aramadaki her üst tip grafiğinin kapalı olması (istek dışında üst tip yok, hop veya tarama sınırıyla kesilmemiş, eksik istekte kanıtlanmamış bağ yok) ve PHP'de hiçbir trait `use` ifadesinde `insteadof`/`as` uyarlaması bulunmaması.");
    expect(tr).toContain("Worker erişimi modeller: çağıranın ulaşamadığı ya da alıcı türün üye olarak taşımadığı bir bildirim aday değildir ve aramayı durdurmaz. Override'ı, alt arayüz varsayılanlarını, soyut ile somut bildirimin ayrımını ve trait çakışma çözümünü modellemez");
    expect(tr).toContain("PHP'de metot ve fonksiyonlar aşırı yükleme olmadığı için her argüman sayısında ve ASCII büyük/küçük harf ayrımı yapılmadan ada göre eşleşir; kurucular mevcut uyuşmazlık düşürmesi için argüman sayısı denetimini korur.");
    // The precision cost is stated: inherited calls of a class with a supertype outside the request are heuristic, its own members stay verified.
    expect(en).toContain("gets `heuristic` for every inherited call, but its own members stay `verified`. Example: with `Order implements Comparable`, the call `Order.label -> Entity.describe` is `heuristic`.");
    expect(tr).toContain("miras alınan her çağrı `heuristic` olur, ama sınıfın kendi üyeleri `verified` kalır. Örnek: `Order implements Comparable` ise `Order.label -> Entity.describe` çağrısı `heuristic` olur.");
    expect(changelog).toContain("gets `heuristic` for every inherited call, but its own members stay `verified`; with `Order implements Comparable`, the call `Order.label -> Entity.describe` is `heuristic`.");
    // The retired lookup-order claims are gone.
    for (const text of [en, changelog, protocol]) {
      expect(text).not.toContain("only above the declaring type does not cap");
      expect(text).not.toContain("lies between the calling type");
      expect(text).not.toContain("or at the same distance");
      expect(text).not.toContain("a class method beats a default method");
      expect(text).not.toContain("a trait beats the parent class");
    }
    expect(tr).not.toContain("yalnızca bildiren türün üstünde kalan bir kütüphane üst türü sınırlamaz");
    expect(tr).not.toContain("aynı uzaklıkta ve kazanabiliyorsa");
    // An unknown supertype caps a call in every mode, and the incomplete request covers the files the worker did not finish.
    const openChain = "a supertype outside the request, or one bound through a wildcard import in an incomplete request, may declare the name nearer";
    for (const text of [en, tr, changelog]) expect(text).toContain(openChain);
    expect(en).toContain("**Open supertype chains:**");
    expect(tr).toContain("**Açık üst tür zincirleri:**");
    expect(en).toContain("or when the worker itself ended a file it had received without its whole outline");
    expect(tr).toContain("ya da worker aldığı bir dosyayı tam anahat (outline) üretmeden bıraktıysa");
    // FILES_NOT_SENT belongs to withheld files, FILE_SKIPPED to files skipped after a restart; a withheld file turns every async incremental run into a full run.
    expect(changelog).not.toContain("or the worker skipped files after a restart, every resolution");
    for (const text of [en, tr, changelog]) expect(text).toContain("FILE_SKIPPED");
    expect(en).toContain("a file skipped after a restart gets a per-file `FILE_SKIPPED` diagnostic");
    expect(tr).toContain("Yeniden başlatmadan sonra atlanan dosya ise dosya başına bir `FILE_SKIPPED` tanılaması alır");
    expect(changelog).toContain("a file skipped after a restart gets a per-file `FILE_SKIPPED` diagnostic");
    expect(en).toContain("every asynchronous incremental run falls back to a full run of the whole workspace");
    expect(tr).toContain("her asenkron artımlı koşu çalışma alanının tamamı için tam koşuya düşer");
    expect(changelog).toContain("every asynchronous incremental run falls back to a full run of the whole workspace");
    expect(en).toContain("renaming the file ends it");
    expect(tr).toContain("dosyayı yeniden adlandırmak bunu bitirir");
    expect(en).not.toContain("or lies outside the file");
    expect(tr).not.toContain("dosya dışında bulunan bir sınıfta test okunur");
    expect(en).toContain("the PHP global-function fallback, wildcard functions and types");
    expect(tr).toContain("PHP global fonksiyon yedeği");
    for (const text of [en, tr, changelog]) expect(text).not.toMatch(/68 ?%/);
  });

  it("fixture'lar: Java, Kotlin ve PHP örnek uygulamaları README ile birlikte repoda", () => {
    for (const dir of ["fixture-java-app", "fixture-kotlin-app", "fixture-php-app"]) {
      expect(existsSync(path.join(docRoot, "examples", dir, "README.md")), dir).toBe(true);
    }
  });
});
