/**
 * ZCode release zip + marketplace manifest builder (`scripts/build-zcode-plugin.mjs`).
 *
 * ZCode 3.18.2 rejects npm plugin sources, but installs a `{ "source": "url", "type": "zip" }`
 * source whose sha256 it checks before extracting. The release therefore ships the packed npm
 * tarball's files again as `causoryn-zcode-plugin-<v>.zip` plus a ZCode-only marketplace
 * manifest that pins that zip by its sha256. These tests cover the builder contract:
 *
 * - the zip holds exactly the tarball's files (flat: `package/` removed), sorted, with fixed
 *   timestamps, regular-file modes only, and parses back to byte-identical contents;
 * - two builds from the same tarball are byte-identical (zip and manifest);
 * - the manifest pins the zip's sha256 and release URL, and its name/version agree with
 *   packages/causoryn/package.json and packages/causoryn/.zcode-plugin/plugin.json;
 * - anything ZCode would refuse (symlinks, unsafe paths, more than 20 000 entries, a file over
 *   50 MiB, more than 500 MiB extracted, a zip over 200 MiB) stops the build (fail closed).
 *
 * Fixture tarballs are written here in the ustar format npm pack produces (with pax headers for
 * long names), and the zip is read back with a small reader below; no unzip/tar binary is used.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, gzipSync, inflateRawSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.dirname(THIS_DIR);
const BUILDER_PATH = path.join(REPO_ROOT, "scripts", "build-zcode-plugin.mjs");
const MiB = 1024 * 1024;

interface ZcodeLimits {
  readonly maxDownloadBytes: number;
  readonly maxExtractedBytes: number;
  readonly maxEntries: number;
  readonly maxFileBytes: number;
  readonly maxMarketplaceBytes: number;
}

interface BuildResult {
  readonly version: string;
  readonly zipName: string;
  readonly zip: Buffer;
  readonly zipSha256: string;
  readonly zipUrl: string;
  readonly marketplaceName: string;
  readonly marketplace: Buffer;
  readonly marketplaceSha256: string;
  readonly files: readonly string[];
}

interface BuilderModule {
  readonly ZCODE_LIMITS: ZcodeLimits;
  readonly RELEASE_DOWNLOAD_BASE: string;
  readonly ZCODE_MARKETPLACE_FILE_NAME: string;
  readonly buildZcodePluginArtifacts: (options: {
    readonly tarball: Buffer;
    readonly tarballName: string;
    readonly baseUrl?: string;
    readonly limits?: Partial<ZcodeLimits>;
  }) => BuildResult;
}

async function loadBuilder(): Promise<BuilderModule> {
  return (await import(new URL("../scripts/build-zcode-plugin.mjs", import.meta.url).href)) as BuilderModule;
}

function sha256Hex(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

// ---------------------------------------------------------------------------
// Fixture tarballs (ustar + pax, as npm pack writes them)
// ---------------------------------------------------------------------------

interface TarEntry {
  readonly name: string;
  readonly data?: Buffer | string;
  /** ustar typeflag: "0" file (default), "1" hard link, "2" symlink, "5" directory. */
  readonly type?: string;
  readonly linkname?: string;
  readonly mode?: number;
  /** Store the name only in a pax `path` record (as tar does for names over 100 bytes). */
  readonly pax?: boolean;
  /** Corrupt the header checksum. */
  readonly badChecksum?: boolean;
}

function octal(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, "0")}\0`;
}

function tarHeader(name: string, size: number, type: string, mode: number, linkname = "", badChecksum = false): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, "utf8");
  header.write(octal(mode, 8), 100, "latin1");
  header.write(octal(0, 8), 108, "latin1");
  header.write(octal(0, 8), 116, "latin1");
  header.write(octal(size, 12), 124, "latin1");
  header.write(octal(499162500, 12), 136, "latin1");
  header.write("        ", 148, "latin1");
  header.write(type, 156, "latin1");
  header.write(linkname, 157, 100, "utf8");
  header.write("ustar\u000000", 257, "latin1");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${(badChecksum ? sum + 1 : sum).toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return header;
}

function padBlock(data: Buffer): Buffer {
  const rest = data.length % 512;
  return rest === 0 ? data : Buffer.concat([data, Buffer.alloc(512 - rest, 0)]);
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (String(length).length + Buffer.byteLength(body) !== length) length += 1;
  return `${String(length)}${body}`;
}

function makeTar(entries: readonly TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? "", "utf8");
    const type = entry.type ?? "0";
    const size = type === "0" ? data.length : 0;
    let headerName = entry.name;
    if (entry.pax === true || Buffer.byteLength(entry.name) > 100) {
      const pax = Buffer.from(paxRecord("path", entry.name), "utf8");
      parts.push(tarHeader("PaxHeader/entry", pax.length, "x", 0o644), padBlock(pax));
      headerName = entry.name.slice(-90).replace(/^\/+/, "");
    }
    parts.push(tarHeader(headerName, size, type, entry.mode ?? 0o644, entry.linkname ?? "", entry.badChecksum === true));
    if (size > 0) parts.push(padBlock(data));
  }
  parts.push(Buffer.alloc(1024, 0));
  return Buffer.concat(parts);
}

function makeTgz(entries: readonly TarEntry[]): Buffer {
  return gzipSync(makeTar(entries));
}

function packageJson(version: string, name = "causoryn"): string {
  return `${JSON.stringify({ name, version, description: "fixture" }, null, 2)}\n`;
}

function zcodePluginJson(version: string, overrides: { readonly name?: string; readonly expectedVersion?: string } = {}): string {
  return `${JSON.stringify(
    {
      name: overrides.name ?? "causoryn",
      version,
      description: "Fixture ZCode plugin.",
      description_i18n: { en: "Fixture ZCode plugin.", tr: "Fikstur ZCode plugin'i." },
      author: { name: "Causoryn Contributors", url: "https://github.com/MrBekoX/Causoryn" },
      homepage: "https://github.com/MrBekoX/Causoryn#readme",
      repository: "https://github.com/MrBekoX/Causoryn",
      license: "MIT",
      keywords: ["mcp", "zcode"],
      skills: "skills",
      mcpServers: {
        causoryn: {
          type: "stdio",
          command: "node",
          args: [
            "${ZCODE_PLUGIN_ROOT}/scripts/plugin-mcp-launcher.mjs",
            "--expected-version",
            overrides.expectedVersion ?? version,
            "--allow-cwd",
          ],
          cwd: "${ZCODE_PLUGIN_ROOT}",
        },
      },
    },
    null,
    2,
  )}\n`;
}

const LONG_PATH = `package/dist/typescript-lib/${"deeply-nested-directory/".repeat(4)}lib.es2023.intl.d.ts`;

/** A small but representative package: nested paths, a binary file, a long (pax) name, unsorted order. */
function baseEntries(version: string): TarEntry[] {
  return [
    { name: "package/scripts/causoryn.mjs", data: "#!/usr/bin/env node\nconsole.log('x');\n", mode: 0o755 },
    { name: "package/package.json", data: packageJson(version) },
    { name: "package/.zcode-plugin/plugin.json", data: zcodePluginJson(version) },
    { name: "package/dist/mcp-server.mjs", data: "export const answer = 42;\n".repeat(400) },
    { name: "package/native/roslyn-worker/Causoryn.RoslynWorker.dll", data: Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 7919) % 256)) },
    { name: LONG_PATH, data: "declare const x: number;\n" },
    { name: "package/README.md", data: "# Causoryn\n" },
    { name: "package/skills/causoryn/SKILL.md", data: "---\nname: causoryn\n---\n" },
    { name: "package/dist/empty.txt", data: "" },
  ];
}

// ---------------------------------------------------------------------------
// Zip reader (central directory + local headers, crc32 checked)
// ---------------------------------------------------------------------------

interface ZipEntry {
  readonly name: string;
  readonly data: Buffer;
  readonly method: number;
  readonly flags: number;
  readonly versionMadeBy: number;
  readonly externalAttributes: number;
  readonly dosTime: number;
  readonly dosDate: number;
}

function readZip(zip: Buffer): ZipEntry[] {
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i -= 1) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  expect(eocd, "end of central directory record").toBeGreaterThanOrEqual(0);
  expect(zip.readUInt16LE(eocd + 20), "no zip comment").toBe(0);
  expect(eocd + 22, "nothing after the end record").toBe(zip.length);
  const count = zip.readUInt16LE(eocd + 10);
  expect(zip.readUInt16LE(eocd + 8)).toBe(count);
  const cdSize = zip.readUInt32LE(eocd + 12);
  const cdOffset = zip.readUInt32LE(eocd + 16);
  expect(cdOffset + cdSize).toBe(eocd);

  const entries: ZipEntry[] = [];
  let p = cdOffset;
  let expectedLocal = 0;
  for (let n = 0; n < count; n += 1) {
    expect(zip.readUInt32LE(p), "central directory signature").toBe(0x02014b50);
    const versionMadeBy = zip.readUInt16LE(p + 4);
    const flags = zip.readUInt16LE(p + 8);
    const method = zip.readUInt16LE(p + 10);
    const dosTime = zip.readUInt16LE(p + 12);
    const dosDate = zip.readUInt16LE(p + 14);
    const crc = zip.readUInt32LE(p + 16);
    const compressedSize = zip.readUInt32LE(p + 20);
    const size = zip.readUInt32LE(p + 24);
    const nameLength = zip.readUInt16LE(p + 28);
    const extraLength = zip.readUInt16LE(p + 30);
    const commentLength = zip.readUInt16LE(p + 32);
    const externalAttributes = zip.readUInt32LE(p + 38);
    const localOffset = zip.readUInt32LE(p + 42);
    const name = zip.subarray(p + 46, p + 46 + nameLength).toString("utf8");
    expect(extraLength + commentLength, `${name}: no extra fields or comments`).toBe(0);
    expect(localOffset, `${name}: local headers are contiguous`).toBe(expectedLocal);

    expect(zip.readUInt32LE(localOffset), `${name}: local header signature`).toBe(0x04034b50);
    expect(zip.readUInt16LE(localOffset + 6)).toBe(flags);
    expect(zip.readUInt16LE(localOffset + 8)).toBe(method);
    expect(zip.readUInt16LE(localOffset + 10)).toBe(dosTime);
    expect(zip.readUInt16LE(localOffset + 12)).toBe(dosDate);
    expect(zip.readUInt32LE(localOffset + 14)).toBe(crc);
    expect(zip.readUInt32LE(localOffset + 18)).toBe(compressedSize);
    expect(zip.readUInt32LE(localOffset + 22)).toBe(size);
    const localNameLength = zip.readUInt16LE(localOffset + 26);
    const localExtraLength = zip.readUInt16LE(localOffset + 28);
    expect(zip.subarray(localOffset + 30, localOffset + 30 + localNameLength).toString("utf8")).toBe(name);
    expect(localExtraLength).toBe(0);
    const dataStart = localOffset + 30 + localNameLength;
    const raw = zip.subarray(dataStart, dataStart + compressedSize);
    expect([0, 8], `${name}: stored or deflated`).toContain(method);
    const data = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    expect(data.length, `${name}: uncompressed size`).toBe(size);
    expect(crc32(data) >>> 0, `${name}: crc32`).toBe(crc);
    entries.push({ name, data, method, flags, versionMadeBy, externalAttributes, dosTime, dosDate });
    expectedLocal = dataStart + compressedSize;
    p += 46 + nameLength + extraLength + commentLength;
  }
  expect(expectedLocal, "central directory follows the last entry").toBe(cdOffset);
  expect(p).toBe(eocd);
  return entries;
}

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const DEFAULT_URL = (version: string): string =>
  `https://github.com/MrBekoX/Causoryn/releases/download/v${version}/causoryn-zcode-plugin-${version}.zip`;

describe("scripts/build-zcode-plugin.mjs — ZCode release zip and marketplace manifest", () => {
  it("exists and uses only Node.js built-ins", () => {
    expect(existsSync(BUILDER_PATH), "scripts/build-zcode-plugin.mjs must exist").toBe(true);
    const source = readFileSync(BUILDER_PATH, "utf8");
    const specifiers = [...source.matchAll(/\bfrom\s+["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g)].map(
      (m) => m[1] ?? m[2] ?? "",
    );
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      expect(specifier, "only node: built-ins").toMatch(/^node:/);
    }
  });

  it("defaults to the ZCode 3.18.2 zip limits and the GitHub release download URL", async () => {
    const mod = await loadBuilder();
    expect(mod.ZCODE_LIMITS).toEqual({
      maxDownloadBytes: 200 * MiB,
      maxExtractedBytes: 500 * MiB,
      maxEntries: 20_000,
      maxFileBytes: 50 * MiB,
      maxMarketplaceBytes: 10 * MiB,
    });
    expect(mod.RELEASE_DOWNLOAD_BASE).toBe("https://github.com/MrBekoX/Causoryn/releases/download/");
    expect(mod.ZCODE_MARKETPLACE_FILE_NAME).toBe("causoryn-zcode-marketplace.json");
  });

  it("writes exactly the tarball's files (flat, sorted, fixed timestamps, regular files) and they parse back byte-identical", async () => {
    const mod = await loadBuilder();
    const entries = baseEntries("1.2.3");
    const result = mod.buildZcodePluginArtifacts({ tarball: makeTgz(entries), tarballName: "causoryn-1.2.3.tgz" });
    expect(result.version).toBe("1.2.3");
    expect(result.zipName).toBe("causoryn-zcode-plugin-1.2.3.zip");

    const zipEntries = readZip(result.zip);
    const expectedNames = entries.map((e) => e.name.slice("package/".length)).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    expect(zipEntries.map((e) => e.name)).toEqual(expectedNames);
    expect(result.files).toEqual(expectedNames);
    expect(zipEntries.some((e) => e.name === LONG_PATH.slice("package/".length))).toBe(true);

    const byName = new Map(entries.map((e) => [e.name.slice("package/".length), e]));
    for (const entry of zipEntries) {
      const source = byName.get(entry.name);
      const expected = Buffer.isBuffer(source?.data) ? source.data : Buffer.from(source?.data ?? "", "utf8");
      expect(entry.data.equals(expected), `${entry.name}: same bytes as in the tarball`).toBe(true);
      // 1980-01-01 00:00:00 for every entry; UTF-8 names; never encrypted.
      expect(entry.dosDate).toBe(0x0021);
      expect(entry.dosTime).toBe(0);
      expect(entry.flags).toBe(0x0800);
      // Unix "made by", regular file with 0644/0755 permissions (ZCode refuses symlinks and other types).
      expect(entry.versionMadeBy >> 8).toBe(3);
      const mode = entry.externalAttributes >>> 16;
      expect(mode & 0o170000).toBe(0o100000);
      expect(mode & 0o777).toBe(entry.name === "scripts/causoryn.mjs" ? 0o755 : 0o644);
      expect(entry.name.endsWith("/"), "no directory entries").toBe(false);
    }
    // The large repetitive file is deflated; nothing is stored larger than its deflated form would be.
    expect(zipEntries.find((e) => e.name === "dist/mcp-server.mjs")?.method).toBe(8);
  });

  it("is deterministic: two builds from the same tarball give byte-identical zip and manifest", async () => {
    const mod = await loadBuilder();
    const tgz = makeTgz(baseEntries("1.2.3"));
    const first = mod.buildZcodePluginArtifacts({ tarball: tgz, tarballName: "causoryn-1.2.3.tgz" });
    const second = mod.buildZcodePluginArtifacts({ tarball: Buffer.from(tgz), tarballName: "causoryn-1.2.3.tgz" });
    expect(first.zip.equals(second.zip)).toBe(true);
    expect(first.marketplace.equals(second.marketplace)).toBe(true);
    expect(first.zipSha256).toBe(second.zipSha256);

    // Tar member order does not change the output.
    const reversed = mod.buildZcodePluginArtifacts({
      tarball: makeTgz([...baseEntries("1.2.3")].reverse()),
      tarballName: "causoryn-1.2.3.tgz",
    });
    expect(reversed.zip.equals(first.zip)).toBe(true);
  });

  it("writes a ZCode marketplace whose single causoryn entry pins the zip's release URL and sha256", async () => {
    const mod = await loadBuilder();
    const result = mod.buildZcodePluginArtifacts({ tarball: makeTgz(baseEntries("1.2.3")), tarballName: "causoryn-1.2.3.tgz" });
    expect(result.zipSha256).toBe(sha256Hex(result.zip));
    expect(result.marketplaceSha256).toBe(sha256Hex(result.marketplace));
    expect(result.marketplaceName).toBe("causoryn-zcode-marketplace.json");
    expect(result.zipUrl).toBe(DEFAULT_URL("1.2.3"));

    const text = result.marketplace.toString("utf8");
    expect(text.endsWith("}\n")).toBe(true);
    expect(text).not.toContain("\r");
    const manifest = JSON.parse(text) as Record<string, unknown>;
    expect(manifest["name"]).toBe("causoryn");
    expect(manifest["owner"]).toEqual({ name: "Causoryn Contributors", url: "https://github.com/MrBekoX/Causoryn" });
    const plugins = manifest["plugins"] as Array<Record<string, unknown>>;
    expect(plugins).toHaveLength(1);
    const plugin = plugins[0]!;
    expect(plugin["name"]).toBe("causoryn");
    expect(plugin["version"]).toBe("1.2.3");
    expect(plugin["source"]).toEqual({
      source: "url",
      type: "zip",
      url: DEFAULT_URL("1.2.3"),
      sha256: result.zipSha256,
    });
    expect(plugin["description"]).toBe("Fixture ZCode plugin.");
    expect(plugin["description_i18n"]).toEqual({ en: "Fixture ZCode plugin.", tr: "Fikstur ZCode plugin'i." });
    expect(plugin["license"]).toBe("MIT");
    // ZCode's marketplace id rule (^[a-z0-9][a-z0-9._-]{0,127}$) and its 10 MiB manifest fetch limit.
    expect(manifest["name"]).toMatch(/^[a-z0-9][a-z0-9._-]{0,127}$/);
    expect(result.marketplace.length).toBeLessThan(10 * MiB);

    // A prerelease points at its own tag.
    const pre = mod.buildZcodePluginArtifacts({ tarball: makeTgz(baseEntries("1.2.3-rc.1")), tarballName: "causoryn-1.2.3-rc.1.tgz" });
    expect(pre.zipName).toBe("causoryn-zcode-plugin-1.2.3-rc.1.zip");
    expect(pre.zipUrl).toBe(DEFAULT_URL("1.2.3-rc.1"));
  });

  it("agrees with packages/causoryn/package.json, its .zcode-plugin/plugin.json and the existing marketplace owner", async () => {
    const mod = await loadBuilder();
    const pkgText = readFileSync(path.join(REPO_ROOT, "packages", "causoryn", "package.json"), "utf8");
    const pluginText = readFileSync(path.join(REPO_ROOT, "packages", "causoryn", ".zcode-plugin", "plugin.json"), "utf8");
    const pkg = JSON.parse(pkgText) as { name: string; version: string };
    const plugin = JSON.parse(pluginText) as { name: string; version: string; description: string };
    expect(plugin.name).toBe(pkg.name);
    expect(plugin.version).toBe(pkg.version);

    const result = mod.buildZcodePluginArtifacts({
      tarball: makeTgz([
        { name: "package/package.json", data: pkgText },
        { name: "package/.zcode-plugin/plugin.json", data: pluginText },
        { name: "package/README.md", data: "# Causoryn\n" },
      ]),
      tarballName: `causoryn-${pkg.version}.tgz`,
    });
    const manifest = JSON.parse(result.marketplace.toString("utf8")) as {
      name: string;
      owner: unknown;
      plugins: Array<{ name: string; version: string; description: string; source: { url: string } }>;
    };
    expect(manifest.plugins[0]?.name).toBe(plugin.name);
    expect(manifest.plugins[0]?.version).toBe(pkg.version);
    expect(manifest.plugins[0]?.description).toBe(plugin.description);
    expect(manifest.plugins[0]?.source.url).toBe(DEFAULT_URL(pkg.version));
    const claudeMarketplace = JSON.parse(readFileSync(path.join(REPO_ROOT, ".claude-plugin", "marketplace.json"), "utf8")) as {
      owner: unknown;
    };
    expect(manifest.owner).toEqual(claudeMarketplace.owner);
  });

  it("refuses name/version mismatches between the tarball name, package.json and .zcode-plugin/plugin.json", async () => {
    const mod = await loadBuilder();
    const build = (entries: TarEntry[], tarballName = "causoryn-1.2.3.tgz"): (() => BuildResult) => () =>
      mod.buildZcodePluginArtifacts({ tarball: makeTgz(entries), tarballName });
    const withFile = (name: string, data: string): TarEntry[] =>
      baseEntries("1.2.3").map((e) => (e.name === name ? { ...e, data } : e));

    expect(build(baseEntries("1.2.3"), "causoryn-1.2.4.tgz")).toThrow(/version/i);
    expect(build(baseEntries("1.2.3"), "other-1.2.3.tgz")).toThrow(/causoryn-<version>\.tgz/);
    expect(build(withFile("package/package.json", packageJson("1.2.3", "not-causoryn")))).toThrow(/package\.json/);
    expect(build(withFile("package/.zcode-plugin/plugin.json", zcodePluginJson("1.2.4")))).toThrow(/plugin\.json/);
    expect(build(withFile("package/.zcode-plugin/plugin.json", zcodePluginJson("1.2.3", { name: "causoryn-dev" })))).toThrow(
      /plugin\.json/,
    );
    expect(build(withFile("package/.zcode-plugin/plugin.json", zcodePluginJson("1.2.3", { expectedVersion: "1.2.2" })))).toThrow(
      /--expected-version/,
    );
    expect(build(baseEntries("1.2.3").filter((e) => e.name !== "package/.zcode-plugin/plugin.json"))).toThrow(
      /\.zcode-plugin\/plugin\.json/,
    );
    expect(build(withFile("package/package.json", "{ not json"))).toThrow(/package\.json/);
  });

  it("refuses tar entries ZCode would reject or that are not plain package files (fail closed)", async () => {
    const mod = await loadBuilder();
    const build = (extra: TarEntry[]): (() => BuildResult) => () =>
      mod.buildZcodePluginArtifacts({ tarball: makeTgz([...baseEntries("1.2.3"), ...extra]), tarballName: "causoryn-1.2.3.tgz" });

    expect(build([{ name: "package/dist/link", type: "2", linkname: "../../etc/passwd" }])).toThrow(/link/i);
    expect(build([{ name: "package/dist/hard", type: "1", linkname: "package/README.md" }])).toThrow(/link/i);
    expect(build([{ name: "package/dist/fifo", type: "6" }])).toThrow(/unsupported tar entry type/i);
    expect(build([{ name: "package/../evil.txt", data: "x" }])).toThrow(/unsafe/i);
    expect(build([{ name: "package/dist/./x.txt", data: "x" }])).toThrow(/unsafe/i);
    expect(build([{ name: "outside.txt", data: "x" }])).toThrow(/package\//);
    expect(build([{ name: "package/dist\\win.txt", data: "x" }])).toThrow(/unsafe/i);
    expect(build([{ name: "package/C:/x.txt", data: "x" }])).toThrow(/unsafe/i);
    expect(build([{ name: "package/dist/a\u0001b.txt", data: "x" }])).toThrow(/unsafe/i);
    expect(build([{ name: "package/README.md", data: "again" }])).toThrow(/duplicate/i);
    expect(build([{ name: "package/readme.MD", data: "case" }])).toThrow(/duplicate/i);
    expect(build([{ name: "package/README.md/inner.txt", data: "x" }])).toThrow(/conflict/i);
    expect(build([{ name: "package/dist/mcp-server.mjs.map", data: "{}" }])).toThrow(/\.map/);
    expect(build([{ name: "package/dist/x.txt", data: "x", badChecksum: true }])).toThrow(/checksum/i);
    expect(build([{ name: "package/dist/x.txt", data: "x", mode: 0o104755 }])).toThrow(/mode/i);
  });

  it("refuses a truncated or non-gzip tarball", async () => {
    const mod = await loadBuilder();
    const tar = makeTar(baseEntries("1.2.3"));
    const truncated = gzipSync(tar.subarray(0, tar.length - 1024 - 700));
    expect(() => mod.buildZcodePluginArtifacts({ tarball: truncated, tarballName: "causoryn-1.2.3.tgz" })).toThrow(/truncated/i);
    expect(() => mod.buildZcodePluginArtifacts({ tarball: tar, tarballName: "causoryn-1.2.3.tgz" })).toThrow(/gzip/i);
  });

  it("enforces the ZCode entry-count limit (20 000) with the real default", async () => {
    const mod = await loadBuilder();
    const files = Array.from({ length: 19_998 }, (_, i) => ({ name: `package/f/${String(i).padStart(5, "0")}.txt`, data: "" }));
    const manifests = baseEntries("1.2.3").filter(
      (e) => e.name === "package/package.json" || e.name === "package/.zcode-plugin/plugin.json",
    );
    const atLimit = [...manifests, ...files];
    expect(atLimit).toHaveLength(20_000);
    const ok = mod.buildZcodePluginArtifacts({ tarball: makeTgz(atLimit), tarballName: "causoryn-1.2.3.tgz" });
    expect(ok.files).toHaveLength(20_000);
    expect(() =>
      mod.buildZcodePluginArtifacts({
        tarball: makeTgz([...atLimit, { name: "package/f/one-more.txt", data: "" }]),
        tarballName: "causoryn-1.2.3.tgz",
      }),
    ).toThrow(/20000 entries|20 000 entries|entry limit/i);
  }, 120_000);

  it("enforces the ZCode single-file limit (50 MiB) with the real default", async () => {
    const mod = await loadBuilder();
    const big = Buffer.alloc(50 * MiB + 1, 0x61);
    expect(() =>
      mod.buildZcodePluginArtifacts({
        tarball: makeTgz([...baseEntries("1.2.3"), { name: "package/dist/big.bin", data: big }]),
        tarballName: "causoryn-1.2.3.tgz",
      }),
    ).toThrow(/single file limit|50 MiB/i);
  }, 120_000);

  it("enforces the extracted-size and zip-size limits (injected small limits)", async () => {
    const mod = await loadBuilder();
    const tgz = makeTgz(baseEntries("1.2.3"));
    const full = mod.buildZcodePluginArtifacts({ tarball: tgz, tarballName: "causoryn-1.2.3.tgz" });
    const extracted = readZip(full.zip).reduce((sum, e) => sum + e.data.length, 0);
    expect(
      mod.buildZcodePluginArtifacts({ tarball: tgz, tarballName: "causoryn-1.2.3.tgz", limits: { maxExtractedBytes: extracted } }).zipSha256,
    ).toBe(full.zipSha256);
    expect(() =>
      mod.buildZcodePluginArtifacts({ tarball: tgz, tarballName: "causoryn-1.2.3.tgz", limits: { maxExtractedBytes: extracted - 1 } }),
    ).toThrow(/extracted/i);
    expect(
      mod.buildZcodePluginArtifacts({ tarball: tgz, tarballName: "causoryn-1.2.3.tgz", limits: { maxDownloadBytes: full.zip.length } }).zipSha256,
    ).toBe(full.zipSha256);
    expect(() =>
      mod.buildZcodePluginArtifacts({ tarball: tgz, tarballName: "causoryn-1.2.3.tgz", limits: { maxDownloadBytes: full.zip.length - 1 } }),
    ).toThrow(/download/i);
    expect(() =>
      mod.buildZcodePluginArtifacts({ tarball: tgz, tarballName: "causoryn-1.2.3.tgz", limits: { maxMarketplaceBytes: 16 } }),
    ).toThrow(/marketplace/i);
    // A gzip bomb is refused while decompressing, before any tar header is parsed.
    expect(() =>
      mod.buildZcodePluginArtifacts({
        tarball: gzipSync(Buffer.alloc(2 * MiB, 0)),
        tarballName: "causoryn-1.2.3.tgz",
        limits: { maxExtractedBytes: 1024, maxEntries: 1 },
      }),
    ).toThrow(/decompress/i);
  });

  it("accepts an HTTPS base URL or plain HTTP on a loopback host only (ZCode's zip source rule)", async () => {
    const mod = await loadBuilder();
    const tgz = makeTgz(baseEntries("1.2.3"));
    const urlFor = (baseUrl: string): string => mod.buildZcodePluginArtifacts({ tarball: tgz, tarballName: "causoryn-1.2.3.tgz", baseUrl }).zipUrl;
    expect(urlFor("http://127.0.0.1:47700/r/")).toBe("http://127.0.0.1:47700/r/causoryn-zcode-plugin-1.2.3.zip");
    expect(urlFor("https://example.org/causoryn/v1.2.3/")).toBe("https://example.org/causoryn/v1.2.3/causoryn-zcode-plugin-1.2.3.zip");
    for (const bad of [
      "http://example.org/r/",
      "ftp://127.0.0.1/r/",
      "https://example.org/r",
      "https://user:pw@example.org/r/",
      "https://example.org/r/?x=1",
      "not a url",
    ]) {
      expect(() => mod.buildZcodePluginArtifacts({ tarball: tgz, tarballName: "causoryn-1.2.3.tgz", baseUrl: bad }), bad).toThrow(/base URL/i);
    }
  });

  it("CLI writes both files next to each other and writes nothing when the build is refused", () => {
    const work = tempDir("causoryn-zcode-cli-");
    const tgzPath = path.join(work, "causoryn-1.2.3.tgz");
    writeFileSync(tgzPath, makeTgz(baseEntries("1.2.3")));
    const outDir = path.join(work, "out");
    const run = (args: string[]): ReturnType<typeof spawnSync> =>
      spawnSync(process.execPath, [BUILDER_PATH, ...args], { encoding: "utf8", shell: false, timeout: 60_000 });

    const ok = run(["--tarball", tgzPath, "--out-dir", outDir]);
    expect(ok.status, String(ok.stderr)).toBe(0);
    expect(readdirSync(outDir).sort()).toEqual(["causoryn-zcode-marketplace.json", "causoryn-zcode-plugin-1.2.3.zip"]);
    const zip = readFileSync(path.join(outDir, "causoryn-zcode-plugin-1.2.3.zip"));
    const manifest = JSON.parse(readFileSync(path.join(outDir, "causoryn-zcode-marketplace.json"), "utf8")) as {
      plugins: Array<{ source: { sha256: string } }>;
    };
    expect(manifest.plugins[0]?.source.sha256).toBe(sha256Hex(zip));

    // Second run: byte-identical files.
    const again = run(["--tarball", tgzPath, "--out-dir", outDir]);
    expect(again.status, String(again.stderr)).toBe(0);
    expect(readFileSync(path.join(outDir, "causoryn-zcode-plugin-1.2.3.zip")).equals(zip)).toBe(true);

    // Refused build: non-zero exit, message on stderr, nothing written.
    const badTgz = path.join(work, "causoryn-1.2.4.tgz");
    writeFileSync(badTgz, makeTgz(baseEntries("1.2.3")));
    const badOut = path.join(work, "bad-out");
    const refused = run(["--tarball", badTgz, "--out-dir", badOut]);
    expect(refused.status).not.toBe(0);
    expect(String(refused.stderr)).toMatch(/version/i);
    expect(existsSync(badOut) ? readdirSync(badOut) : []).toEqual([]);

    const unknown = run(["--tarball", tgzPath, "--out-dir", outDir, "--bogus"]);
    expect(unknown.status).not.toBe(0);
    expect(String(unknown.stderr)).toMatch(/Unknown argument/);
  });
});
