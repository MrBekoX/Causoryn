import { Buffer } from "node:buffer";

import {
  isMap,
  isSeq,
  type Document,
  type YAMLSeq,
} from "yaml";

import { ContractDiscoveryError } from "./errors.js";
import type { ProjectionOptions } from "./projection-budget.js";
import { MAX_SPEC_BYTES, MAX_SPEC_DEPTH, MAX_SPEC_NODES, MAX_TEXT_NESTING } from "./spec-limits.js";
import { createLineLocator, YamlKeyIndex } from "./spec-index.js";
import {
  assertSpecConversionWithinBudget,
  convertSpecDocument,
  MAX_SPEC_CONVERSION_WORK,
} from "./yaml-conversion-budget.js";
import { parseYamlDocument } from "./yaml-document.js";

export {
  assertSpecConversionWithinBudget,
  convertSpecDocument,
  MAX_SPEC_CONVERSION_WORK,
};

/**
 * Syntax error of a spec text as its error code and position only. The yaml
 * library's own message quotes the offending source lines, and that text would
 * reach the agent (CONTRACT_PARSE_FAILED) and the server log; config files such
 * as appsettings.json can hold credentials on exactly those lines.
 */
export function describeSpecSyntaxError(error: unknown): string {
  const record = (error ?? {}) as { code?: unknown; linePos?: ReadonlyArray<{ line?: unknown; col?: unknown }> };
  const code = typeof record.code === "string" && /^[A-Z_]{1,64}$/.test(record.code) ? record.code : "SYNTAX_ERROR";
  const position = record.linePos?.[0];
  const where =
    position !== undefined && Number.isSafeInteger(position.line) && Number.isSafeInteger(position.col)
      ? ` at line ${String(position.line)}, column ${String(position.col)}`
      : "";
  return `${code}${where}`;
}

/**
 * Failure of the parser itself (not a reported syntax error). Its message is
 * not carried over: it may embed parser internals or input text.
 */
export function describeSpecParserFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("alias")
    ? "alias use exceeds the limit (aliases are expanded with a bound)"
    : "the parser failed on this input";
}

/**
 * Spec parse güvenliği — sprint kırmızı çizgi 6: "Spec dosyası parse
 * güvenliği: sınırsız derinlik/boyut sınırı (yaml safe-load, boyut kotası),
 * ReDoS sınırlı desenler" ve TŞ §19 (kaynak tüketimi).
 *
 * Savunma katmanları (sırayla uygulanır; hepsi deterministic reddi içerir):
 *  1. boyut kotası (UTF-8 bayt)
 *  2. ham metin süslü/köşeli parantez derinlik taraması (parser'a girmeden)
 *  3. YAML alias ref sayım kotası (billion-laughs genişlemesi parser'a
 *     girmeden kesilir)
 *  4. `yaml` paketi parseDocument (kütüphanenin kendi alias/limit
 *     korumalarıyla; hatalar toplanır → spec-yaml/spec-json-invalid),
 *     linear duplicate-key check via parseYamlDocument (CAU-04)
 *  4b. toJS() work bound before conversion (F24,
 *     assertSpecConversionWithinBudget → contracts/limit-exceeded)
 *  5. çözümlenmiş yapı üzerinde iterative (stack tabanlı) derinlik + node
 *     kotası turu — recursion yok, stack overflow ile çökme yüzeyi yok
 *
 * Bu modül fs/thread/saat okumaz; dosya okuma `discover.ts`'in işidir.
 */

/** Parser limits; defined in `spec-limits.ts`, re-exported for existing importers. */
export { MAX_SPEC_BYTES, MAX_SPEC_DEPTH, MAX_SPEC_NODES, MAX_TEXT_NESTING };

/** Ham metinde izin verilen en fazla YAML alias referansı (parser önü). */
const MAX_ALIAS_REFS = 5_000;

export function assertSpecSize(byteLength: number): void {
  if (!Number.isFinite(byteLength) || byteLength < 0) {
    throw new ContractDiscoveryError(
      "contracts/invalid-input",
      "byteLength must be a finite, non-negative number",
    );
  }
  if (byteLength > MAX_SPEC_BYTES) {
    throw new ContractDiscoveryError(
      "contracts/limit-exceeded",
      `Spec size quota exceeded: ${String(byteLength)} > ${String(MAX_SPEC_BYTES)} bytes`,
    );
  }
}

/**
 * Ham metin ön katmanları (parser'a girmeden): boyut kotası + parantez
 * derinlik taraması + alias sayımı. parseStructuredSpec VE orkestrasyon
 * yolundaki kök-kokusu (discover.ts sniffYamlRoot) BU fonksiyonu kullanmak
 * ZORUNDADIR — belgelenmiş katman sırasının (1→3) her parse yolunda
 * uygulanması için (takım denetimi bulgusu 2: sniff ön katmanları
 * atlamamalı).
 */
export function assertSpecTextPrechecks(text: string): void {
  assertSpecSize(Buffer.byteLength(text, "utf8"));
  if (maxTextNesting(text) > MAX_TEXT_NESTING) {
    throw new ContractDiscoveryError(
      "contracts/depth-exceeded",
      `Raw text bracket nesting limit exceeded (> ${String(MAX_TEXT_NESTING)})`,
    );
  }
  if (countAliasRefs(text) > MAX_ALIAS_REFS) {
    throw new ContractDiscoveryError(
      "contracts/limit-exceeded",
      `YAML alias reference quota exceeded (> ${String(MAX_ALIAS_REFS)}) — possible alias bomb`,
    );
  }
}

/**
 * Ham metinde string literalleri atlayarak en fazla {/[ derinliğini sayar.
 * Kaçış dizisi (+ string içi parantez) nadir durumlarda yanlış sayım
 * üretebilir; tek amacı HOSTİL girdiyi parser'a Sokmamaktır — kesin sayım
 * 5. katmandaki iterative turda yapılır (yanlışlıkla fazla saymak
 * fail-closed'dur, az saymak katman 5'te yakalanır).
 */
function maxTextNesting(text: string): number {
  let depth = 0;
  let max = 0;
  let inString = false;
  let quote = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === undefined) break; // noUncheckedIndexedAccess güvencesi
    if (inString) {
      if (ch === quote) inString = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth += 1;
      if (depth > max) max = depth;
    } else if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth < 0) depth = 0;
    }
  }
  return max;
}

/** Ham metindeki YAML alias referanslarını (`*ad`) sayar. */
function countAliasRefs(text: string): number {
  const matches = text.match(/\*[^\s#, [\]{}]+/g);
  return matches === null ? 0 : matches.length;
}

/** Iterative DFS: derinlik ve node kotaları; recursion yok. */
function checkStructureQuotas(root: unknown): void {
  let nodes = 0;
  const stack: Array<{ readonly value: unknown; readonly depth: number }> = [
    { value: root, depth: 1 },
  ];
  while (stack.length > 0) {
    const item = stack.pop();
    if (item === undefined) break; // noUncheckedIndexedAccess güvencesi
    nodes += 1;
    if (nodes > MAX_SPEC_NODES) {
      throw new ContractDiscoveryError(
        "contracts/limit-exceeded",
        `Spec node quota exceeded (> ${String(MAX_SPEC_NODES)}) — possible alias bomb`,
      );
    }
    if (item.depth > MAX_SPEC_DEPTH) {
      throw new ContractDiscoveryError(
        "contracts/depth-exceeded",
        `Spec depth limit exceeded (> ${String(MAX_SPEC_DEPTH)})`,
      );
    }
    const { value, depth } = item;
    if (Array.isArray(value)) {
      for (const child of value) {
        stack.push({ value: child, depth: depth + 1 });
      }
    } else if (value !== null && typeof value === "object") {
      for (const child of Object.values(value as Record<string, unknown>)) {
        stack.push({ value: child, depth: depth + 1 });
      }
    }
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Line of the key node at `segments` (CAU-04): map keys are found through the
 * document's YamlKeyIndex and the offset is turned into a line by the
 * document's line locator, so a lookup no longer scans the map or the text.
 */
function keyNodeLine(
  node: unknown,
  segments: readonly (string | number)[],
  keys: YamlKeyIndex,
  lineAt: (offset: number) => number,
): number | undefined {
  let current: unknown = node;
  let keyNode: unknown;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (segment === undefined) return undefined;
    if (isMap(current)) {
      const item = keys.find(current, segment);
      if (item === undefined) return undefined;
      keyNode = item.key;
      current = item.value;
    } else if (isSeq(current)) {
      const seq = current as YAMLSeq;
      const index = typeof segment === "number" ? segment : Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= seq.items.length) {
        return undefined;
      }
      const child = seq.items[index];
      keyNode = child;
      current = child;
    } else {
      return undefined;
    }
  }
  if (
    keyNode !== undefined &&
    keyNode !== null &&
    typeof keyNode === "object" &&
    "range" in keyNode
  ) {
    const range = (keyNode as { range?: readonly number[] }).range;
    if (range !== undefined && range.length > 0) {
      return lineAt(range[0] ?? 0);
    }
  }
  return undefined;
}

/** Çözümlenmiş spec: kök eşleme + anahtar-yol → satır çözümleyici. */
export interface ParsedSpec {
  readonly root: Record<string, unknown>;
  readonly text: string;
  /**
   * Verilen anahtar yolunun (örn. ["paths", "/orders"]) KAYNAK METİNDEKİ
   * satırı (1 tabanlı); yol bulunamazsa undefined. YAML ve JSON belgelerinde
   * çalışır (`yaml` parseDocument konum aralıkları her ikisinde de vardır).
   * Lookups use per-document key and line indexes (CAU-04); with a projection
   * budget, each segment costs 1 work unit and each map's first index build
   * costs 1 unit per entry.
   */
  lineOf(...segments: Array<string | number>): number | undefined;
}

function syntaxErrorCode(relativePath: string): "contracts/spec-json-invalid" | "contracts/spec-yaml-invalid" {
  const lower = relativePath.toLowerCase();
  return lower.endsWith(".json")
    ? "contracts/spec-json-invalid"
    : "contracts/spec-yaml-invalid";
}

/**
 * A spec text that already passed the prechecks, the YAML parse and the conversion. The discovery
 * sniff does all three to decide which reader a file belongs to; handing the result on lets the
 * reader skip a second identical parse of the same text (WP7b review R2-SEC-2).
 */
export interface PreparedSpecDocument {
  /** The exact text that was parsed; a reader only reuses the result for this very text. */
  readonly text: string;
  /** The parsed document without syntax errors. */
  readonly document: Document.Parsed;
  /** `convertSpecDocument(document)`. */
  readonly root: unknown;
}

/** Options of the spec readers: the projection budget plus an optional already-parsed document. */
export interface StructuredSpecOptions extends ProjectionOptions {
  readonly prepared?: PreparedSpecDocument;
}

/**
 * The prechecks, the YAML/JSON parse and the conversion of one spec text, failing with the codes
 * and messages every reader reports: a syntax error is `contracts/spec-json-invalid` for `.json`
 * and `contracts/spec-yaml-invalid` otherwise, an alias bomb `contracts/limit-exceeded`. Discovery
 * calls it once per file and hands the result to the reader (`StructuredSpecOptions.prepared`).
 */
export function prepareSpecDocument(relativePath: string, text: string): PreparedSpecDocument {
  assertSpecTextPrechecks(text);
  try {
    // Same document and errors as yaml's parseDocument(text), with a linear
    // duplicate-key check (CAU-04; see yaml-document.ts).
    const document = parseYamlDocument(text);
    if (document.errors.length > 0) {
      const first = document.errors[0];
      throw new ContractDiscoveryError(
        syntaxErrorCode(relativePath),
        `Spec YAML/JSON syntax error: ${describeSpecSyntaxError(first)}`,
      );
    }
    // toJS() alias'ları genişletir; kütüphane alias bombası sınırını
    // ReferenceError ile aşar — ContractDiscoveryError'a çevrilir. F24: its
    // work is bounded first (contracts/limit-exceeded).
    return { text, document, root: convertSpecDocument(document) };
  } catch (error) {
    if (error instanceof ContractDiscoveryError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new ContractDiscoveryError(
      message.includes("alias") ? "contracts/limit-exceeded" : syntaxErrorCode(relativePath),
      `Spec could not be parsed: ${describeSpecParserFailure(error)}`,
    );
  }
}

/**
 * Spec metnini güvenlik katmanlarından geçirip çözümler. Söz dizimi hatası
 * → contracts/spec-json-invalid (.json) / contracts/spec-yaml-invalid
 * (diğer); kök eşleme değilse → contracts/spec-invalid.
 * `options.budget` (optional) meters the lineOf lookups (CAU-04).
 * `options.prepared` (optional) is the result of an earlier `prepareSpecDocument` (or the
 * discovery sniff) of the SAME text; it replaces the prechecks, parse and conversion (the quota
 * and root checks below still run).
 */
export function parseStructuredSpec(
  relativePath: string,
  text: string,
  options: StructuredSpecOptions = {},
): ParsedSpec {
  if (typeof relativePath !== "string" || relativePath.trim().length === 0) {
    throw new ContractDiscoveryError("contracts/invalid-input", "relativePath must not be empty");
  }
  if (typeof text !== "string") {
    throw new ContractDiscoveryError("contracts/invalid-input", "text must be a string");
  }

  const prepared =
    options.prepared !== undefined && options.prepared.text === text
      ? options.prepared
      : prepareSpecDocument(relativePath, text);
  const { document, root } = prepared;
  checkStructureQuotas(root);

  if (!isPlainObject(root)) {
    throw new ContractDiscoveryError(
      "contracts/spec-invalid",
      `Spec root must be a mapping (object); received: ${Array.isArray(root) ? "array" : typeof root}`,
    );
  }

  const budget = options.budget;
  const keys = new YamlKeyIndex(budget === undefined ? undefined : (entries) => { budget.charge(entries); });
  let lineLocator: ((offset: number) => number) | undefined;
  const lineAt = (offset: number): number => {
    lineLocator ??= createLineLocator(text);
    return lineLocator(offset);
  };

  return {
    root,
    text,
    lineOf: (...segments: Array<string | number>) => {
      if (segments.length === 0) return undefined;
      budget?.charge(segments.length);
      return keyNodeLine(document.contents, segments, keys, lineAt);
    },
  };
}
