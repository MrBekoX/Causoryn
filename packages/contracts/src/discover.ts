import path from "node:path";

import { readBoundedTextFile, WorkspaceAccessPolicy, type PolicyDecision } from "@causoryn/workspace";

import { discoverAsyncApiContracts } from "./asyncapi-discovery.js";
import { extensionOf, looksLikeJsonApiDocument } from "./contract-spec-select.js";
import { ContractDiscoveryError, type ContractErrorCode } from "./errors.js";
import { discoverGraphqlContracts } from "./graphql-discovery.js";
import { discoverJsonSchemaContracts } from "./json-schema-discovery.js";
import { discoverOpenApiContracts } from "./openapi-discovery.js";
import { discoverProtobufContracts } from "./protobuf-discovery.js";
import { isJsonSchemaTypeKeyword } from "./schema-shape.js";
import { discoverSqlContracts } from "./sql-discovery.js";
import { parseYamlDocument } from "./yaml-document.js";
import {
  assertSpecTextPrechecks,
  convertSpecDocument,
  describeSpecParserFailure,
  describeSpecSyntaxError,
  isPlainObject,
  prepareSpecDocument,
  type PreparedSpecDocument,
} from "./parse-safety.js";
import { appendAll, compareContractCandidates, compareDiagnostics, compareStrings } from "./order.js";
import type {
  ContractCandidate,
  ContractDiagnostic,
  ContractDiscoveryResult,
  ContractFileInput,
  DiscoveryOutput,
} from "./types.js";

/**
 * Keşif orkestrasyonu — sprint-5 D1 gereği (4): "WorkspaceAccessPolicy ile
 * salt-okunur dosya erişimi (policy dışı file okunmaz)".
 *
 * - `discoverContractsFromTexts`: SAF çekirdek — fs/thread/saat okumaz.
 *   Uzantıya göre yönlendirir (.yaml/.yml → kök anahtar kokusuyla
 *   openapi/asyncapi/json-schema; .json → json-schema (kök `openapi`/`asyncapi`
 *   anahtarı varsa openapi/asyncapi okuyucusu; JSON, YAML'ın alt kümesidir); .sql → sql;
 *   .proto → protobuf; .graphql/.graphqls/.gql → graphql SDL). Tanınmayan uzantı →
 *   contracts/unsupported-spec-content diagnostic'ı (sözleşme üretilmez).
 *   Parse/şema hataları FAIL-FAST fırlatılır (açık reddi; TŞ §11 disiplini).
 * - `readContractFiles`: tek fs dokunan katman. Her aday önce
 *   WorkspaceAccessPolicy.checkFile'dan geçer (yetki → traversal → ignore →
 *   symlink → uzantı → boyut); policy reddi ContractDiscoveryError olarak
 *   yüzeye taşınır. Ek savunma katmanları (TŞ §19 sözleşmesi; CAU-02):
 *   (a) resolve edilmiş hedef, okuma ÖNCESİ kök sarmalamasına tabi tutulur;
 *   (b) okuma paylaşılan `readBoundedTextFile` ile tek fd üzerinden yapılır:
 *   kökten aşağı lstat yürüyüşü, yalnızca düzenli dosya, fstat kimliği
 *   (dev, ino) ön-lstat ve açma sonrası yeniden doğrulama ile aynı,
 *   `maxFileBytes + 1` ile sınırlı okuma; (c) fd AÇIKKEN policy kararı, fd
 *   ile doğrulanmış boyutla YENİDEN alınır ve aynı kanonik yolu vermelidir.
 *   Kimlik/tip uyuşmazlığı → contracts/file-not-authorized; bayt taşması →
 *   contracts/limit-exceeded.
 */

function sniffsAsJsonSchema(root: Record<string, unknown>): boolean {
  return (
    typeof root["$schema"] === "string" ||
    isPlainObject(root["properties"]) ||
    isPlainObject(root["$defs"]) ||
    isPlainObject(root["definitions"]) ||
    isJsonSchemaTypeKeyword(root["type"])
  );
}

type SniffResult =
  | {
      readonly ok: true;
      readonly root: unknown;
      /** The parse the sniff did, handed on so the chosen reader does not parse the text again. */
      readonly prepared: PreparedSpecDocument;
    }
  | {
      readonly ok: false;
      /** Ön katman/parse reddinin açık kodu (ContractErrorCode). */
      readonly code: ContractErrorCode;
      readonly error: string;
    };

function sniffYamlRoot(text: string): SniffResult {
  // Ön katmanlar (boyut/derinlik/alias) parse'dan ÖNCE uygulanır —
  // parse-safety.ts'teki belgelenmiş katman sırası sniff yolunda da geçerlidir
  // (takım denetimi bulgusu 2). Ayrıntılı şema reddi keşif fonksiyonundadır;
  // burada yalnızca kök şekli görülür.
  try {
    assertSpecTextPrechecks(text);
  } catch (error) {
    if (error instanceof ContractDiscoveryError) {
      return { ok: false, code: error.code, error: error.message };
    }
    throw error;
  }
  try {
    // Same tree and errors as parseDocument(text), with linear duplicate-key
    // checking (CAU-04): the sniff parse runs on every YAML spec the handler sees.
    const document = parseYamlDocument(text);
    if (document.errors.length > 0) {
      const first = document.errors[0];
      return {
        ok: false,
        code: "contracts/spec-yaml-invalid",
        error: "YAML syntax error: " + describeSpecSyntaxError(first),
      };
    }
    // F24: the sniff conversion is bounded like parseStructuredSpec's.
    const root = convertSpecDocument(document);
    return { ok: true, root, prepared: { text, document, root } };
  } catch (error) {
    if (error instanceof ContractDiscoveryError) {
      return { ok: false, code: error.code, error: error.message };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      // yaml kütüphanesinin alias limiti ReferenceError'ı sniff toJS'inde
      // aşar — parse-safety ile aynı eşleme: alias → limit-exceeded.
      code: message.includes("alias") ? "contracts/limit-exceeded" : "contracts/spec-yaml-invalid",
      error: "YAML could not be parsed: " + describeSpecParserFailure(error),
    };
  }
}

/**
 * `.json` is JSON Schema unless the document announces itself as OpenAPI / AsyncAPI by a root
 * `openapi` / `asyncapi` string (JSON is YAML, so the YAML parser reads it). The text is parsed
 * once, here, and the reader gets that parse; a text that does not parse (or whose root is not a
 * mapping) fails with the very error the readers report, so no second parse is made.
 */
function discoverJsonDocument(workspaceId: string, relativePath: string, text: string): DiscoveryOutput {
  if (!looksLikeJsonApiDocument(text)) {
    return discoverJsonSchemaContracts(workspaceId, relativePath, text);
  }
  const prepared = prepareSpecDocument(relativePath, text);
  const options = { prepared };
  const root = prepared.root;
  if (isPlainObject(root)) {
    if (typeof root["openapi"] === "string") {
      return discoverOpenApiContracts(workspaceId, relativePath, text, options);
    }
    if (typeof root["asyncapi"] === "string") {
      return discoverAsyncApiContracts(workspaceId, relativePath, text, options);
    }
  }
  return discoverJsonSchemaContracts(workspaceId, relativePath, text, options);
}

export function discoverContractsFromTexts(
  workspaceId: string,
  files: readonly ContractFileInput[],
): ContractDiscoveryResult {
  if (typeof workspaceId !== "string" || workspaceId.trim().length === 0) {
    throw new ContractDiscoveryError("contracts/invalid-input", "workspaceId must not be empty");
  }

  const contracts: ContractCandidate[] = [];
  const diagnostics: ContractDiagnostic[] = [];

  // Determinizm: girdi sırasından bağımsız işlem sırası (kanonik yol sırası).
  const sorted = [...files].sort((a, b) => compareStrings(a.relativePath, b.relativePath));

  for (const file of sorted) {
    if (typeof file.relativePath !== "string" || file.relativePath.trim().length === 0) {
      throw new ContractDiscoveryError(
        "contracts/invalid-input",
        "relativePath must not be empty (invalid entry in the file list)",
      );
    }
    const extension = extensionOf(file.relativePath);
    let output: DiscoveryOutput;

    if (extension === ".yaml" || extension === ".yml") {
      const sniff = sniffYamlRoot(file.text);
      if (!sniff.ok) {
        // Ön katman kotası veya YAML sözdizimi: keşif fonksiyonuna
        // bırakmadan AÇIK reddi ver (katman sırası korunur).
        throw new ContractDiscoveryError(sniff.code, file.relativePath + ": " + sniff.error);
      }
      if (!isPlainObject(sniff.root)) {
        throw new ContractDiscoveryError(
          "contracts/spec-invalid",
          file.relativePath + ": YAML root is not a mapping (object)",
        );
      }
      const options = { prepared: sniff.prepared };
      if (typeof sniff.root["openapi"] === "string") {
        output = discoverOpenApiContracts(workspaceId, file.relativePath, file.text, options);
      } else if (typeof sniff.root["asyncapi"] === "string") {
        output = discoverAsyncApiContracts(workspaceId, file.relativePath, file.text, options);
      } else if (sniffsAsJsonSchema(sniff.root)) {
        output = discoverJsonSchemaContracts(workspaceId, file.relativePath, file.text, options);
      } else {
        diagnostics.push({
          relativePath: file.relativePath,
          code: "contracts/unsupported-spec-content",
          message: "YAML root has no openapi/asyncapi/JSON Schema marker; no contract produced",
          line: 1,
        });
        continue;
      }
    } else if (extension === ".json") {
      output = discoverJsonDocument(workspaceId, file.relativePath, file.text);
    } else if (extension === ".sql") {
      output = discoverSqlContracts(workspaceId, file.relativePath, file.text);
    } else if (extension === ".proto") {
      output = discoverProtobufContracts(workspaceId, file.relativePath, file.text);
    } else if (extension === ".graphql" || extension === ".graphqls" || extension === ".gql") {
      output = discoverGraphqlContracts(workspaceId, file.relativePath, file.text);
    } else {
      diagnostics.push({
        relativePath: file.relativePath,
        code: "contracts/unsupported-spec-content",
        message: "Unsupported spec extension: " + (extension === "" ? "(no extension)" : extension),
        line: 1,
      });
      continue;
    }

    appendAll(contracts, output.contracts);
    appendAll(diagnostics, output.diagnostics);
  }

  return {
    workspaceId,
    contracts: [...contracts].sort(compareContractCandidates),
    diagnostics: [...diagnostics].sort(compareDiagnostics),
    analyzerId: "contracts-discovery",
    analyzerVersion: "0.1.0",
  };
}

/** Why one spec file could not be read; the error is exactly what `readContractFiles` throws for it. */
type SpecReadRefusal = "missing" | "denied" | "too-large" | "unreadable";

type SpecReadResult =
  | { readonly status: "ok"; readonly file: ContractFileInput }
  | { readonly status: "refused"; readonly refusal: SpecReadRefusal; readonly error: ContractDiscoveryError };

function refused(refusal: SpecReadRefusal, error: ContractDiscoveryError): SpecReadResult {
  return { status: "refused", refusal, error };
}

/**
 * The one reader behind `readContractFiles` and `readContractFileOutcome`: policy decision, root
 * confinement and the descriptor-bound bounded read for a single spec path. A refusal is returned,
 * never thrown, so each caller decides what it means.
 */
async function readSpecFile(
  root: string,
  policy: WorkspaceAccessPolicy,
  candidate: string,
): Promise<SpecReadResult> {
  const decision = policy.checkFile(root, candidate);
  if (!decision.allowed) {
    const overLimit = decision.code === "workspace/limit-exceeded";
    return refused(
      overLimit ? "too-large" : "denied",
      new ContractDiscoveryError(
        overLimit ? "contracts/limit-exceeded" : "contracts/file-not-authorized",
        "Read-only spec access denied (" + candidate + "): " + decision.reason +
          (decision.rule === undefined ? "" : " [rule: " + decision.rule + "]"),
      ),
    );
  }

  // (a) okuma öncesi resolve + kök sınırı doğrulaması
  const target = path.resolve(decision.canonicalRoot, decision.relativePath);
  if (target !== decision.canonicalRoot && !target.startsWith(decision.canonicalRoot + path.sep)) {
    return refused(
      "denied",
      new ContractDiscoveryError("contracts/file-not-authorized", "Spec file resolved outside the root: " + candidate),
    );
  }

  // (b)+(c) fd'ye bağlı okuma; policy kararı fd açıkken yeniden alınır.
  const maxBytes = policy.config.maxFileBytes;
  const post: { decision?: PolicyDecision } = {};
  const read = await readBoundedTextFile(target, maxBytes, {
    root: decision.canonicalRoot,
    authorize: (opened) => {
      const postDecision = policy.checkFile(root, candidate, opened.bytes);
      post.decision = postDecision;
      return postDecision.allowed && postDecision.relativePath === decision.relativePath;
    },
  });
  if (read.status === "too-large") {
    return refused(
      "too-large",
      new ContractDiscoveryError(
        "contracts/limit-exceeded",
        "Spec file exceeds the maxFileBytes limit (" + String(read.bytes) + " > " + String(maxBytes) +
          " bytes): " + candidate,
      ),
    );
  }
  if (read.status === "rejected") {
    const postDecision = post.decision;
    const overLimit = postDecision?.allowed === false && postDecision.code === "workspace/limit-exceeded";
    const refusal: SpecReadRefusal = overLimit
      ? "too-large"
      : read.reason === "not-found"
        ? "missing"
        : read.reason === "read-failed"
          ? "unreadable"
          : "denied";
    return refused(
      refusal,
      new ContractDiscoveryError(
        overLimit ? "contracts/limit-exceeded" : "contracts/file-not-authorized",
        "Spec file could not be read through a verified descriptor (" + read.reason + "): " + candidate,
      ),
    );
  }
  return { status: "ok", file: { relativePath: decision.relativePath, text: read.text } };
}

export async function readContractFiles(
  root: string,
  policy: WorkspaceAccessPolicy,
  relativePaths: readonly string[],
): Promise<ContractFileInput[]> {
  const files: ContractFileInput[] = [];
  const sorted = [...relativePaths].sort(compareStrings);

  for (const candidate of sorted) {
    const result = await readSpecFile(root, policy, candidate);
    if (result.status === "refused") throw result.error;
    files.push(result.file);
  }
  return files;
}

/**
 * What one spec read came to, for callers that must keep going when a file cannot be read (the
 * contracts check of verify_change). `missing` is a path that does not exist (a deleted spec);
 * `unavailable` is a refusal: the policy said no (`denied`), the file is over the byte limit
 * (`too-large`) or it could not be read (`unreadable`). Same checks and same descriptor-bound read
 * as `readContractFiles`; nothing about a refusal beyond its class is returned, so no path or parser
 * text from the file can leak through it.
 */
export type ContractFileOutcome =
  | { readonly status: "ok"; readonly file: ContractFileInput }
  | { readonly status: "missing" }
  | { readonly status: "unavailable"; readonly reason: "denied" | "too-large" | "unreadable" };

export async function readContractFileOutcome(
  root: string,
  policy: WorkspaceAccessPolicy,
  relativePath: string,
): Promise<ContractFileOutcome> {
  const result = await readSpecFile(root, policy, relativePath);
  if (result.status === "ok") return result;
  return result.refusal === "missing"
    ? { status: "missing" }
    : { status: "unavailable", reason: result.refusal };
}
