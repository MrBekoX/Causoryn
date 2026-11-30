#!/usr/bin/env node
/**
 * build-zcode-plugin — ZCode release assets from the packed npm tarball.
 *
 * ZCode (measured on 3.18.2) refuses npm plugin sources ("recognized but not supported"), but it
 * installs a plugin from a zip source, `{ "source": "url", "type": "zip", "url", "sha256" }`,
 * and checks the zip's sha256 before extracting it. This script turns the packed
 * `causoryn-<version>.tgz` into two release assets:
 *
 * - `causoryn-zcode-plugin-<version>.zip`: exactly the tarball's files, flat (the tarball's
 *   `package/` prefix removed, so `.zcode-plugin/plugin.json` sits at the zip root), sorted by
 *   path, every entry dated 1980-01-01 00:00:00, regular files only (0644, or 0755 when the
 *   tarball marks the file executable), deflated unless storing is smaller;
 * - `causoryn-zcode-marketplace.json`: a ZCode marketplace with one `causoryn` plugin whose
 *   source is that zip's GitHub release URL pinned by its sha256.
 *
 * Building twice from the same tarball gives byte-identical files (same Node.js zlib). The
 * build fails closed, before anything is written, on anything ZCode would refuse (symlink or
 * other non-file entries, unsafe paths, more than 20 000 entries, a file over 50 MiB, more than
 * 500 MiB extracted, a zip over 200 MiB) and on a tarball whose name, `package.json` and
 * `.zcode-plugin/plugin.json` do not agree on the package name and version.
 *
 * Node.js built-ins only. The tarball is data: it is parsed, never extracted or executed.
 *
 * Usage: node scripts/build-zcode-plugin.mjs --tarball <causoryn-<v>.tgz> --out-dir <dir>
 *                                            [--base-url <https URL ending in />]
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync, gunzipSync } from "node:zlib";

const MiB = 1024 * 1024;

/** ZCode 3.18.2 plugin zip limits (zcode.cjs `l1n`/`dya`) and its 10 MiB marketplace fetch limit. */
export const ZCODE_LIMITS = Object.freeze({
  maxDownloadBytes: 200 * MiB,
  maxExtractedBytes: 500 * MiB,
  maxEntries: 20_000,
  maxFileBytes: 50 * MiB,
  maxMarketplaceBytes: 10 * MiB,
});

export const PACKAGE_NAME = "causoryn";
export const RELEASE_DOWNLOAD_BASE = "https://github.com/MrBekoX/Causoryn/releases/download/";
export const ZCODE_MARKETPLACE_FILE_NAME = "causoryn-zcode-marketplace.json";
const OWNER = Object.freeze({ name: "Causoryn Contributors", url: "https://github.com/MrBekoX/Causoryn" });

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const TARBALL_NAME = /^causoryn-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tgz$/;
const TAR_ROOT = "package/";
const BLOCK = 512;
/** 1980-01-01 00:00:00, the earliest MS-DOS timestamp. */
const DOS_DATE = (0 << 9) | (1 << 5) | 1;
const DOS_TIME = 0;
const UTF8_NAMES_FLAG = 0x0800;
const VERSION_MADE_BY_UNIX = (3 << 8) | 20;
const VERSION_NEEDED = 20;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/i;

export function zcodeZipName(version) {
  return `causoryn-zcode-plugin-${version}.zip`;
}

function fail(message) {
  throw new Error(`[build-zcode-plugin] ${message}`);
}

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function resolveLimits(overrides) {
  const limits = { ...ZCODE_LIMITS, ...(overrides ?? {}) };
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 0) fail(`limit ${key} must be a non-negative integer`);
  }
  return limits;
}

// ---------------------------------------------------------------------------
// Tarball reading (gzip + ustar/pax as written by npm pack)
// ---------------------------------------------------------------------------

const utf8 = new TextDecoder("utf-8", { fatal: true });

function cString(bytes) {
  const end = bytes.indexOf(0);
  return end < 0 ? bytes : bytes.subarray(0, end);
}

function decodeUtf8(bytes, what) {
  try {
    return utf8.decode(bytes);
  } catch {
    return fail(`${what} is not valid UTF-8`);
  }
}

function decodeName(bytes, what) {
  return decodeUtf8(cString(bytes), what);
}

function parseOctal(field, what) {
  if ((field[0] & 0x80) !== 0) fail(`${what}: base-256 numeric fields are not supported`);
  const text = field.toString("latin1").replace(/\0.*$/s, "").trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) fail(`${what}: invalid octal field ${JSON.stringify(text)}`);
  return Number.parseInt(text, 8);
}

function verifyHeaderChecksum(header, offset) {
  const recorded = parseOctal(header.subarray(148, 156), `tar header checksum at offset ${String(offset)}`);
  let sum = 0;
  for (let i = 0; i < BLOCK; i += 1) sum += i >= 148 && i < 156 ? 0x20 : header[i];
  if (sum !== recorded) fail(`tar header checksum mismatch at offset ${String(offset)}`);
}

/** Parses pax extended header records (`<length> <key>=<value>\n`, length in bytes). */
function parsePax(data, offset) {
  const malformed = () => fail(`malformed pax record at offset ${String(offset)}`);
  const records = {};
  let pos = 0;
  while (pos < data.length && data[pos] !== 0) {
    const space = data.indexOf(0x20, pos);
    if (space < 0) malformed();
    const lengthText = data.subarray(pos, space).toString("latin1");
    if (!/^\d+$/.test(lengthText)) malformed();
    const length = Number.parseInt(lengthText, 10);
    if (length <= space - pos + 1 || pos + length > data.length || data[pos + length - 1] !== 0x0a) malformed();
    const body = decodeUtf8(data.subarray(space + 1, pos + length - 1), `pax record at offset ${String(offset)}`);
    const eq = body.indexOf("=");
    if (eq <= 0 || body.includes("\0")) malformed();
    records[body.slice(0, eq)] = body.slice(eq + 1);
    pos += length;
  }
  return records;
}

function gunzipTarball(tarball, limits) {
  if (tarball.length < 2 || tarball[0] !== 0x1f || tarball[1] !== 0x8b) fail("the tarball is not gzip-compressed (npm pack output expected)");
  // Bound the decompressed size so a gzip bomb is refused while decompressing: file data plus
  // generous tar header overhead (header, pax header and its data, padding) per allowed entry.
  const maxOutputLength = limits.maxExtractedBytes + (limits.maxEntries + 2) * 4 * 1024;
  try {
    return gunzipSync(tarball, { maxOutputLength });
  } catch (error) {
    if (error instanceof RangeError || error?.code === "ERR_BUFFER_TOO_LARGE") {
      return fail(`tarball exceeds ${String(maxOutputLength)} bytes while decompressing (ZCode extracted size and entry limits)`);
    }
    return fail(`cannot decompress the tarball: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Validates a package-relative path for a ZCode zip: ZCode refuses NUL, backslashes, absolute
 * and drive-letter paths, and empty, `.` or `..` segments; names Windows cannot create
 * (reserved device names, `<>:"|?*`, control characters, a trailing dot or space) are refused
 * as well, because the zip must extract on every host ZCode runs on.
 */
function assertSafeRelativePath(relative, original) {
  const unsafe = (why) => fail(`unsafe path ${JSON.stringify(original)}: ${why}`);
  if (relative === "") unsafe("empty");
  if (/[\u0000-\u001f\u007f]/.test(relative)) unsafe("control character");
  if (relative.includes("\\")) unsafe("backslash");
  if (/[<>:"|?*]/.test(relative)) unsafe('one of <>:"|?* (drive letters and NTFS streams included)');
  if (relative.startsWith("/")) unsafe("absolute");
  for (const segment of relative.split("/")) {
    if (segment === "" || segment === "." || segment === "..") unsafe("empty, '.' or '..' segment");
    if (/[. ]$/.test(segment)) unsafe("segment ends with a dot or space");
    if (WINDOWS_RESERVED_NAME.test(segment)) unsafe("Windows reserved device name");
  }
}

/**
 * Reads the regular files of an npm tarball. Only regular files (and directory records, which
 * are skipped) under `package/` are accepted; links, devices, FIFOs and any other entry type
 * stop the build. Returns `{ path, data, executable }` with `path` relative to `package/`.
 */
export function readNpmTarball(tarball, limitOverrides) {
  const limits = resolveLimits(limitOverrides);
  const tar = gunzipTarball(tarball, limits);
  const files = [];
  const seen = new Map();
  const directories = new Set();
  let extracted = 0;
  let pending = {};
  let offset = 0;
  let ended = false;

  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) {
      ended = true;
      break;
    }
    verifyHeaderChecksum(header, offset);
    const type = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
    let size = parseOctal(header.subarray(124, 136), `tar entry size at offset ${String(offset)}`);
    if (typeof pending.size === "string") {
      if (!/^\d+$/.test(pending.size)) fail(`invalid pax size at offset ${String(offset)}`);
      size = Number.parseInt(pending.size, 10);
    }
    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + Math.ceil(size / BLOCK) * BLOCK;
    if (!Number.isSafeInteger(size) || dataEnd > tar.length) fail(`tarball is truncated (entry at offset ${String(offset)})`);
    const data = tar.subarray(dataStart, dataStart + size);

    if (type === "x") {
      pending = { ...pending, ...parsePax(data, offset) };
      offset = dataEnd;
      continue;
    }
    if (type === "L") {
      pending = { ...pending, path: decodeName(data, `GNU long name at offset ${String(offset)}`) };
      offset = dataEnd;
      continue;
    }
    if (type === "g") fail("pax global headers are not supported");
    if (type === "1" || type === "2" || type === "K") fail(`tar link entries are not supported (ZCode refuses links) at offset ${String(offset)}`);
    if (type !== "0" && type !== "5") fail(`unsupported tar entry type ${JSON.stringify(type)} at offset ${String(offset)}`);

    let name;
    if (typeof pending.path === "string") {
      name = pending.path;
    } else {
      name = decodeName(header.subarray(0, 100), `tar entry name at offset ${String(offset)}`);
      const magic = header.subarray(257, 263).toString("latin1");
      const prefix = magic === "ustar\0" ? decodeName(header.subarray(345, 500), "ustar prefix") : "";
      if (prefix !== "") name = `${prefix}/${name}`;
    }
    pending = {};
    offset = dataEnd;

    if (!name.startsWith(TAR_ROOT)) fail(`tar entry ${JSON.stringify(name)} is not under ${TAR_ROOT}`);
    let relative = name.slice(TAR_ROOT.length);
    if (type === "5") {
      relative = relative.replace(/\/+$/, "");
      if (relative !== "") {
        assertSafeRelativePath(relative, name);
        directories.add(relative.toLowerCase());
      }
      continue;
    }
    assertSafeRelativePath(relative, name);
    if (/\.map$/i.test(relative)) fail(`source map ${JSON.stringify(relative)} must not be shipped (.map files are excluded from the package)`);

    const mode = parseOctal(header.subarray(100, 108), `mode of ${relative}`);
    if ((mode & ~0o777) !== 0) fail(`${relative} has an unsupported mode ${mode.toString(8)} (setuid/setgid/sticky bits)`);

    const key = relative.normalize("NFC").toLowerCase();
    if (seen.has(key)) fail(`duplicate path ${JSON.stringify(relative)} (also ${JSON.stringify(seen.get(key))}; paths are compared case-insensitively)`);
    seen.set(key, relative);

    if (files.length + 1 > limits.maxEntries) {
      fail(`the zip would have more than ${String(limits.maxEntries)} entries (ZCode's entry limit is ${String(limits.maxEntries)})`);
    }
    if (size > limits.maxFileBytes) {
      fail(`${relative} is ${String(size)} bytes; ZCode's single file limit is ${String(limits.maxFileBytes / MiB)} MiB (${String(limits.maxFileBytes)} bytes)`);
    }
    extracted += size;
    if (extracted > limits.maxExtractedBytes) {
      fail(`extracted content exceeds ZCode's limit of ${String(limits.maxExtractedBytes)} bytes`);
    }
    files.push({ path: relative, data: Buffer.from(data), executable: (mode & 0o111) !== 0 });
  }
  if (!ended) fail("tarball is truncated (no end-of-archive block)");

  // A file may not also be a directory of another entry (`a` and `a/b`).
  const fileKeys = new Set(files.map((f) => f.path.normalize("NFC").toLowerCase()));
  for (const file of files) {
    const segments = file.path.normalize("NFC").toLowerCase().split("/");
    for (let i = 1; i < segments.length; i += 1) {
      const parent = segments.slice(0, i).join("/");
      if (fileKeys.has(parent)) fail(`path conflict: ${JSON.stringify(file.path)} is inside a file entry`);
    }
  }
  for (const dir of directories) {
    if (fileKeys.has(dir)) fail(`path conflict: ${JSON.stringify(dir)} is both a file and a directory`);
  }
  return files;
}

// ---------------------------------------------------------------------------
// Deterministic zip writer
// ---------------------------------------------------------------------------

function compareUtf8(a, b) {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/**
 * Writes a classic (non-ZIP64) zip: sorted entries, no directory records, no extra fields or
 * comments, fixed timestamp, Unix regular-file modes, deflate (level 9) unless storing is smaller.
 */
export function writeDeterministicZip(files) {
  const sorted = [...files].sort((a, b) => compareUtf8(a.path, b.path));
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const file of sorted) {
    const name = Buffer.from(file.path, "utf8");
    const crc = crc32(file.data) >>> 0;
    const deflated = deflateRawSync(file.data, { level: 9 });
    const useDeflate = deflated.length < file.data.length;
    const body = useDeflate ? deflated : file.data;
    const method = useDeflate ? 8 : 0;
    if (offset > 0xffffffff || body.length > 0xffffffff || file.data.length > 0xffffffff) fail("zip too large for the classic zip format");

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(VERSION_NEEDED, 4);
    local.writeUInt16LE(UTF8_NAMES_FLAG, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(VERSION_MADE_BY_UNIX, 4);
    central.writeUInt16LE(VERSION_NEEDED, 6);
    central.writeUInt16LE(UTF8_NAMES_FLAG, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(file.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    // extra length, comment length, disk number start, internal attributes: all 0
    const mode = 0o100000 | (file.executable ? 0o755 : 0o644);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + body.length;
  }
  if (sorted.length > 0xffff) fail("too many entries for the classic zip format");
  const directory = Buffer.concat(centrals);
  if (offset > 0xffffffff || directory.length > 0xffffffff) fail("zip too large for the classic zip format");
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(sorted.length, 8);
  end.writeUInt16LE(sorted.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return { zip: Buffer.concat([...locals, directory, end]), paths: sorted.map((f) => f.path) };
}

// ---------------------------------------------------------------------------
// Manifest checks and marketplace
// ---------------------------------------------------------------------------

function parseJsonFile(files, relative) {
  const file = files.find((f) => f.path === relative);
  if (file === undefined) fail(`the tarball has no package/${relative}`);
  let value;
  try {
    value = JSON.parse(file.data.toString("utf8"));
  } catch (error) {
    return fail(`package/${relative} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`package/${relative} must be a JSON object`);
  return value;
}

function checkIdentity(files, version) {
  const pkg = parseJsonFile(files, "package.json");
  if (pkg.name !== PACKAGE_NAME) fail(`package.json name must be ${PACKAGE_NAME} (got ${JSON.stringify(pkg.name)})`);
  if (pkg.version !== version) fail(`package.json version ${JSON.stringify(pkg.version)} does not match the tarball version ${version}`);

  const plugin = parseJsonFile(files, ".zcode-plugin/plugin.json");
  // ZCode installs a zip plugin only when its manifest name equals the marketplace entry name.
  if (plugin.name !== PACKAGE_NAME) fail(`.zcode-plugin/plugin.json name must be ${PACKAGE_NAME} (got ${JSON.stringify(plugin.name)})`);
  if (plugin.version !== version) fail(`.zcode-plugin/plugin.json version ${JSON.stringify(plugin.version)} does not match the tarball version ${version}`);
  if (typeof plugin.description !== "string" || plugin.description.length === 0) fail(".zcode-plugin/plugin.json needs a description");
  for (const [serverName, server] of Object.entries(plugin.mcpServers ?? {})) {
    const args = Array.isArray(server?.args) ? server.args : [];
    const at = args.indexOf("--expected-version");
    if (at >= 0 && args[at + 1] !== version) {
      fail(`.zcode-plugin/plugin.json mcpServers.${serverName} pins --expected-version ${JSON.stringify(args[at + 1])}, not ${version}`);
    }
  }
  return plugin;
}

function normalizeBaseUrl(baseUrl, version) {
  const raw = baseUrl ?? `${RELEASE_DOWNLOAD_BASE}v${version}/`;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return fail(`invalid base URL ${JSON.stringify(raw)}`);
  }
  const host = url.hostname.toLowerCase();
  const loopback = host === "localhost" || host === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(host);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    fail(`base URL must be https (plain http only on a loopback host, as ZCode requires): ${raw}`);
  }
  if (url.username || url.password || url.search || url.hash || !url.pathname.endsWith("/") || url.toString() !== raw) {
    fail(`base URL must be a plain URL ending in "/" without credentials, query or fragment: ${raw}`);
  }
  return raw;
}

function stringRecord(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const entries = Object.entries(value).filter(([, v]) => typeof v === "string");
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function buildMarketplace(plugin, version, zipUrl, zipSha256) {
  const entry = { name: PACKAGE_NAME, source: { source: "url", type: "zip", url: zipUrl, sha256: zipSha256 } };
  entry.description = plugin.description;
  const i18n = stringRecord(plugin.description_i18n);
  if (i18n !== undefined) entry.description_i18n = i18n;
  entry.version = version;
  const author = stringRecord(plugin.author);
  if (author !== undefined) entry.author = author;
  for (const key of ["homepage", "repository", "license"]) {
    if (typeof plugin[key] === "string") entry[key] = plugin[key];
  }
  entry.category = "developer-tools";
  if (Array.isArray(plugin.keywords) && plugin.keywords.every((k) => typeof k === "string")) entry.keywords = [...plugin.keywords];
  const manifest = {
    name: PACKAGE_NAME,
    owner: { ...OWNER },
    metadata: {
      description:
        "Causoryn plugin marketplace for ZCode (GLM): installs the causoryn plugin from the GitHub release zip, pinned by its sha256.",
      version,
    },
    plugins: [entry],
  };
  return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

/**
 * Builds the zip and the marketplace manifest in memory. Throws (and returns nothing) when the
 * tarball is not a consistent causoryn package that ZCode can install.
 *
 * @param {{ tarball: Buffer, tarballName: string, baseUrl?: string, limits?: Partial<typeof ZCODE_LIMITS> }} options
 */
export function buildZcodePluginArtifacts(options) {
  const limits = resolveLimits(options.limits);
  const match = TARBALL_NAME.exec(options.tarballName ?? "");
  if (match === null) fail(`tarball file name must be causoryn-<version>.tgz (got ${JSON.stringify(options.tarballName)})`);
  const version = match[1];
  if (!SEMVER.test(version)) fail(`invalid version ${version}`);
  const baseUrl = normalizeBaseUrl(options.baseUrl, version);

  const files = readNpmTarball(options.tarball, limits);
  const plugin = checkIdentity(files, version);

  const { zip, paths } = writeDeterministicZip(files);
  if (zip.length > limits.maxDownloadBytes) fail(`zip is ${String(zip.length)} bytes; ZCode's download limit is ${String(limits.maxDownloadBytes)} bytes`);
  const zipName = zcodeZipName(version);
  const zipUrl = `${baseUrl}${zipName}`;
  const zipSha256 = sha256Hex(zip);
  const marketplace = buildMarketplace(plugin, version, zipUrl, zipSha256);
  if (marketplace.length > limits.maxMarketplaceBytes) fail(`marketplace manifest exceeds ZCode's ${String(limits.maxMarketplaceBytes)} byte limit`);

  return {
    version,
    zipName,
    zip,
    zipSha256,
    zipUrl,
    marketplaceName: ZCODE_MARKETPLACE_FILE_NAME,
    marketplace,
    marketplaceSha256: sha256Hex(marketplace),
    files: paths,
  };
}

/**
 * Reads the tarball, builds both assets and writes them into `outDir` (created if missing).
 * Nothing is written when the build is refused; each file is written to a temporary name first
 * and then renamed into place.
 */
export function writeZcodePluginArtifacts(options) {
  const tarballPath = path.resolve(options.tarballPath);
  const result = buildZcodePluginArtifacts({
    tarball: readFileSync(tarballPath),
    tarballName: path.basename(tarballPath),
    baseUrl: options.baseUrl,
    limits: options.limits,
  });
  const outDir = path.resolve(options.outDir);
  mkdirSync(outDir, { recursive: true });
  const outputs = [
    [path.join(outDir, result.zipName), result.zip],
    [path.join(outDir, result.marketplaceName), result.marketplace],
  ];
  const temps = [];
  try {
    for (const [target, bytes] of outputs) {
      const temp = `${target}.tmp-${String(process.pid)}`;
      temps.push(temp);
      writeFileSync(temp, bytes, { flag: "wx" });
    }
    outputs.forEach(([target], i) => renameSync(temps[i], target));
  } catch (error) {
    for (const temp of temps) rmSync(temp, { force: true });
    throw error;
  }
  return { ...result, zipPath: outputs[0][0], marketplacePath: outputs[1][0] };
}

function parseCliArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--tarball" || flag === "--out-dir" || flag === "--base-url") {
      if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
      options[flag === "--tarball" ? "tarballPath" : flag === "--out-dir" ? "outDir" : "baseUrl"] = value;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${String(flag)}`);
    }
  }
  if (!options.tarballPath) throw new Error("Missing required --tarball <causoryn-<version>.tgz>");
  if (!options.outDir) throw new Error("Missing required --out-dir <dir>");
  return options;
}

const isMainModule = typeof process.argv[1] === "string" && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  try {
    const res = writeZcodePluginArtifacts(parseCliArgs(process.argv.slice(2)));
    console.log(
      `[build-zcode-plugin] ok — ${res.zipName} (${String(res.files.length)} files, ${String(res.zip.length)} bytes, sha256 ${res.zipSha256}) + ${res.marketplaceName} -> ${res.zipUrl}`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
