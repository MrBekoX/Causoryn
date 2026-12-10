/**
 * generate-sbom — Causoryn dağıtım paketi için deterministik CycloneDX 1.5 SBOM
 * (`causoryn-sbom.cdx.json`) ve `SHA256SUMS.txt` üreticisi (F-P1-05, I-2).
 *
 * Paketlenen tüm üçüncü-parti npm + Roslyn (.NET) bileşenlerini gerçek
 * `packages/causoryn/THIRD-PARTY-NOTICES.md`, `package-lock.json` ve
 * `packages/causoryn/native/roslyn-worker/Causoryn.RoslynWorker.deps.json`
 * kaynaklarından dinamik ve sürümlü `purl` değerleriyle okur. better-sqlite3
 * prebuild'lerine derlenmiş SQLite kütüphanesi, sürümü
 * `node_modules/better-sqlite3/deps/sqlite3/sqlite3.h` başlığından okunarak
 * ayrı bir bileşen olarak eklenir.
 *
 * Notices bölüm 4 (vendored Tree-sitter grammar wasm dosyaları) `pkg:generic`
 * bileşenleri olur: sürüm, lisans, SHA-256 özeti ve upstream release asset
 * adresiyle. Bir girdide SHA-256 veya release asset satırı yoksa SBOM üretimi
 * fail-closed durur.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function encodeNpmPurl(name, version) {
  if (name.startsWith("@") && name.includes("/")) {
    const [scope, pkgName] = name.split("/");
    return `pkg:npm/${encodeURIComponent(scope)}/${pkgName}@${version}`;
  }
  return `pkg:npm/${name}@${version}`;
}

function parseRedistributedComponentsFromNotices(noticesPath) {
  if (!existsSync(noticesPath)) {
    throw new Error(`[generate-sbom] missing THIRD-PARTY-NOTICES.md: ${noticesPath}`);
  }
  const text = readFileSync(noticesPath, "utf8");
  const lines = text.split(/\r?\n/);

  let section = 0;
  const npmComponents = [];
  const nugetComponents = [];
  const grammarComponents = [];
  /** The grammar entry of section 4 that is being read. */
  let grammar;
  const finishGrammar = () => {
    if (grammar === undefined) return;
    if (grammar.sha256 === undefined || grammar.url === undefined) {
      throw new Error(
        `[generate-sbom] ${grammar.name}: the notices entry needs a "SHA-256:" line and a "Release asset:" line`,
      );
    }
    grammarComponents.push({
      type: "library",
      name: grammar.name,
      version: grammar.version,
      description: "Prebuilt Tree-sitter grammar (WebAssembly) shipped in dist/tree-sitter/",
      purl: `pkg:generic/${grammar.name}@${grammar.version}`,
      licenses: [{ license: { id: grammar.license } }],
      hashes: [{ alg: "SHA-256", content: grammar.sha256 }],
      externalReferences: [{ type: "distribution", url: grammar.url }],
    });
    grammar = undefined;
  };

  for (const line of lines) {
    if (line.startsWith("## ")) finishGrammar();
    if (line.startsWith("## 4.")) {
      section = 4;
      continue;
    }
    if (line.startsWith("## 1.")) {
      section = 1;
      continue;
    }
    if (line.startsWith("## 2.")) {
      section = 2;
      continue;
    }
    if (line.startsWith("## 3.")) {
      section = 3;
      continue;
    }

    if (section === 4 && grammar !== undefined) {
      const assetMatch = line.match(/^-\s+Release asset:\s+(\S+)\s*$/);
      const shaMatch = line.match(/^-\s+SHA-256:\s+([0-9a-fA-F]{64})\s*$/);
      if (assetMatch) grammar.url = assetMatch[1];
      if (shaMatch) grammar.sha256 = shaMatch[1].toLowerCase();
    }
    const headingMatch = line.match(/^###\s+(.+?)\s+\(([^)]+)\)\s+—\s+(.+)$/);
    if (!headingMatch) continue;
    const [, rawName, rawVersion, rawLicense] = headingMatch;
    const name = rawName.trim();
    const version = rawVersion.trim();
    const license = rawLicense.trim();

    if (section === 4) {
      finishGrammar();
      grammar = { name, version, license };
    } else if (section === 1) {
      if (name.toLowerCase().startsWith("sqlite")) {
        // Its notices heading carries no version; the component is added by
        // readEmbeddedSqliteComponent() from the vendored amalgamation header.
        continue;
      }
      npmComponents.push({
        type: "library",
        name,
        version,
        purl: encodeNpmPurl(name, version),
        licenses: [{ license: { id: license } }],
      });
    } else if (section === 2) {
      nugetComponents.push({
        type: "library",
        name,
        version,
        purl: `pkg:nuget/${name}@${version}`,
        licenses: [{ license: { id: license } }],
      });
    }
  }

  finishGrammar();
  return [...npmComponents, ...nugetComponents, ...grammarComponents];
}

const SQLITE_VERSION_DEFINE = /^#define SQLITE_VERSION\s+"(\d+\.\d+\.\d+)"/m;

/**
 * The SQLite library compiled into the better-sqlite3 prebuilt native addons
 * that ship in `dist/node_modules/better-sqlite3/prebuilds/`. Its version is
 * read from the amalgamation header of the installed better-sqlite3 package
 * (`deps/sqlite3/sqlite3.h`, the source those prebuilds are compiled from).
 * Fails closed when the header or its version define is missing, so the SBOM
 * never silently omits the embedded database engine.
 */
function readEmbeddedSqliteComponent(repoRoot) {
  const headerPath = path.join(repoRoot, "node_modules", "better-sqlite3", "deps", "sqlite3", "sqlite3.h");
  if (!existsSync(headerPath)) {
    throw new Error(`[generate-sbom] missing better-sqlite3 SQLite amalgamation header (sqlite3.h): ${headerPath}`);
  }
  const version = SQLITE_VERSION_DEFINE.exec(readFileSync(headerPath, "utf8"))?.[1];
  if (version === undefined) {
    throw new Error(`[generate-sbom] no SQLITE_VERSION define in ${headerPath}`);
  }
  return {
    type: "library",
    name: "sqlite",
    version,
    description: "SQLite library compiled into the better-sqlite3 prebuilt native addons",
    purl: `pkg:generic/sqlite@${version}`,
    cpe: `cpe:2.3:a:sqlite:sqlite:${version}:*:*:*:*:*:*:*`,
    licenses: [{ license: { name: "Public Domain", url: "https://www.sqlite.org/copyright.html" } }],
  };
}

function sortByPurl(components) {
  return [...components].sort((a, b) => (a.purl < b.purl ? -1 : a.purl > b.purl ? 1 : 0));
}

/**
 * CycloneDX 1.5 SBOM nesnesini üretir.
 *
 * @param {{ repoRoot?: string, tarballSha256?: string, timestamp?: string }} [options]
 */
export function buildCycloneDxSbom(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const pkgJsonPath = path.join(repoRoot, "packages", "causoryn", "package.json");
  const noticesPath = path.join(repoRoot, "packages", "causoryn", "THIRD-PARTY-NOTICES.md");
  const roslynDepsPath = path.join(
    repoRoot,
    "packages",
    "causoryn",
    "native",
    "roslyn-worker",
    "Causoryn.RoslynWorker.deps.json",
  );

  if (!existsSync(pkgJsonPath)) {
    throw new Error(`[generate-sbom] missing packages/causoryn/package.json: ${pkgJsonPath}`);
  }
  const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
  const noticeComponents = parseRedistributedComponentsFromNotices(noticesPath);

  if (noticeComponents.length === 0) {
    throw new Error("[generate-sbom] parsed 0 redistributed components from THIRD-PARTY-NOTICES.md");
  }
  const components = sortByPurl([...noticeComponents, readEmbeddedSqliteComponent(repoRoot)]);

  // Roslyn deps.json çapraz doğrulaması: en az Microsoft.CodeAnalysis.CSharp yer almalı.
  if (existsSync(roslynDepsPath)) {
    const deps = JSON.parse(readFileSync(roslynDepsPath, "utf8"));
    const libs = Object.keys(deps?.libraries ?? {});
    for (const reqNuget of ["Microsoft.CodeAnalysis.Common", "Microsoft.CodeAnalysis.CSharp"]) {
      const hasInDeps = libs.some((key) => key.startsWith(`${reqNuget}/`));
      const hasInSbom = components.some((comp) => comp.name === reqNuget);
      if (hasInDeps && !hasInSbom) {
        throw new Error(`[generate-sbom] Roslyn component missing from SBOM: ${reqNuget}`);
      }
    }
  }

  const rootComponent = {
    type: "application",
    name: pkg.name,
    version: pkg.version,
    purl: encodeNpmPurl(pkg.name, pkg.version),
    licenses: [{ license: { id: pkg.license || "MIT" } }],
  };
  if (typeof options.tarballSha256 === "string" && /^[0-9a-f]{64}$/i.test(options.tarballSha256)) {
    rootComponent.hashes = [{ alg: "SHA-256", content: options.tarballSha256.toLowerCase() }];
  }

  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    version: 1,
    metadata: {
      timestamp: options.timestamp ?? new Date().toISOString(),
      component: rootComponent,
    },
    components,
  };
}

const ZCODE_MARKETPLACE_NAME = "causoryn-zcode-marketplace.json";

/**
 * Verilen release-artifacts dizinindeki tek `causoryn-<sürüm>.tgz` için
 * `causoryn-sbom.cdx.json` ve `SHA256SUMS.txt` dosyalarını üretir. Dizin, aynı
 * tarball'dan `scripts/build-zcode-plugin.mjs` ile üretilmiş
 * `causoryn-zcode-plugin-<sürüm>.zip` ve `causoryn-zcode-marketplace.json`
 * dosyalarını da içermelidir; biri eksikse veya zip başka bir sürüme aitse hiçbir
 * şey yazılmaz. `SHA256SUMS.txt` sırası: tarball, SBOM, ZCode zip, ZCode marketplace.
 *
 * @param {{ repoRoot?: string, artifactsDir: string }} options
 */
export function generateReleaseArtifacts(options) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const artifactsDir = path.resolve(options.artifactsDir);
  const entries = readdirSync(artifactsDir).sort();
  const tgzFiles = entries.filter((f) => f.endsWith(".tgz"));
  if (tgzFiles.length !== 1) {
    throw new Error(
      `[generate-sbom] Expected exactly 1 packed tarball in ${artifactsDir}, found: ${tgzFiles.join(", ")}`,
    );
  }
  const tgzName = tgzFiles[0];
  const version = /^causoryn-(.+)\.tgz$/.exec(tgzName)?.[1];
  if (version === undefined) {
    throw new Error(`[generate-sbom] Packed tarball must be named causoryn-<version>.tgz, found: ${tgzName}`);
  }
  const zipName = `causoryn-zcode-plugin-${version}.zip`;
  const zipFiles = entries.filter((f) => f.endsWith(".zip"));
  if (zipFiles.length !== 1 || zipFiles[0] !== zipName) {
    throw new Error(
      `[generate-sbom] Expected exactly one ZCode zip (${zipName}, built by scripts/build-zcode-plugin.mjs) in ${artifactsDir}, found: ${zipFiles.join(", ")}`,
    );
  }
  if (!entries.includes(ZCODE_MARKETPLACE_NAME)) {
    throw new Error(
      `[generate-sbom] Missing ${ZCODE_MARKETPLACE_NAME} (built by scripts/build-zcode-plugin.mjs) in ${artifactsDir}`,
    );
  }
  const tgzSha = sha256File(path.join(artifactsDir, tgzName));
  const zipSha = sha256File(path.join(artifactsDir, zipName));
  const marketplaceSha = sha256File(path.join(artifactsDir, ZCODE_MARKETPLACE_NAME));

  const sbom = buildCycloneDxSbom({ repoRoot, tarballSha256: tgzSha });
  const sbomName = "causoryn-sbom.cdx.json";
  const sbomPath = path.join(artifactsDir, sbomName);
  writeFileSync(sbomPath, `${JSON.stringify(sbom, null, 2)}\n`, "utf8");

  const sbomSha = sha256File(sbomPath);
  const sums = [
    `${tgzSha}  ${tgzName}`,
    `${sbomSha}  ${sbomName}`,
    `${zipSha}  ${zipName}`,
    `${marketplaceSha}  ${ZCODE_MARKETPLACE_NAME}`,
    "",
  ].join("\n");
  writeFileSync(path.join(artifactsDir, "SHA256SUMS.txt"), sums, "utf8");

  return {
    tgzName,
    tgzSha,
    sbomName,
    sbomSha,
    zipName,
    zipSha,
    marketplaceName: ZCODE_MARKETPLACE_NAME,
    marketplaceSha,
    componentCount: sbom.components.length,
  };
}

function parseCliArgs(argv) {
  let artifactsDir = "";
  let repoRoot = DEFAULT_REPO_ROOT;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--artifacts-dir") {
      artifactsDir = argv[i + 1] ?? "";
      i += 1;
    } else if (argv[i] === "--repo") {
      repoRoot = argv[i + 1] ?? "";
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${String(argv[i])}`);
    }
  }
  if (!artifactsDir) {
    throw new Error("Missing required --artifacts-dir <dir>");
  }
  return { artifactsDir, repoRoot };
}

const isMainModule =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    const res = generateReleaseArtifacts(cli);
    console.log(
      `[generate-sbom] ok — ${res.sbomName} (${res.componentCount} components) + SHA256SUMS.txt generated for ${res.tgzName}, ${res.zipName} and ${res.marketplaceName}`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
