/**
 * @causoryn/contracts — salt-okunur sözleşme keşfi (TŞ v2.1 §11, sprint-5 D1).
 *
 * Keşif kaynakları: OpenAPI (path/method/request-response), AsyncAPI
 * (topic/payload), SQL migration (sadeleştirilmiş parser), JSON Schema
 * (yerel $ref), protobuf (sadeleştirilmiş proto3 parser) ve GraphQL SDL
 * (elle yazılmış sınırlı lexer/parser; .graphql/.graphqls/.gql).
 * Her bulunan sözleşme → ApiContract/EventContract/SchemaContract node
 * adayı; produces/consumes kenar adayı D1 diliminde net route (openapi),
 * net topic kimliği (asyncapi) ve net isim (sql) eşleşmelerinde verified,
 * isim benzerliği heuristic'tir (TŞ §11).
 *
 * Kapsam sınırı (dürüstlük): TŞ §11'in saydığı "schema kimliği" tabanlı
 * verified kenar (ör. json-schema/protobuf SchemaContract adayının servis
 * tarafına schemaId ile bağlanması) D1'de ÜRETİLMEZ; ServiceAnchor'a schemaId
 * taşınması ve schema-id tabanlı eşleştirme D2/D3 dilimindedir (bkz.
 * match.ts kural 4, types.ts ServiceAnchor).
 *
 * D2 dilimi: compatibility.ts — iki sözleşme sürümü arasında backward-safe
 * / risk / breaking_candidate / unknown sınıflaması (saf çekirdek, belgeli
 * kural kataloğu, her bulguda kural adı + eski/yeni satır kanıtı).
 * D3 dilimi: contract-drift.ts — canonical diff sonuçlarını
 * PRODUCES/CONSUMES_CONTRACT etki grafiine bağlar; breaking_candidate /
 * risk / unknown AYRI alanlarda; K-013(7) contractChanges kaydının
 * üreticisidir ({contractId, changeKind, summary}).
 *
 * Paket LLM/embedding bağımlılığı İÇERMEZ; salt-okunur disiplin
 * WorkspaceAccessPolicy ile zorlanır; çekirdek saf ve deterministiktir.
 */

export { ContractDiscoveryError } from "./errors.js";
export type { ContractErrorCode } from "./errors.js";

export {
  MAX_SPEC_BYTES,
  MAX_SPEC_DEPTH,
  MAX_SPEC_NODES,
  MAX_TEXT_NESTING,
  assertSpecSize,
  parseStructuredSpec,
} from "./parse-safety.js";
export type { ParsedSpec } from "./parse-safety.js";

// Linear duplicate-key YAML parse (CAU-04, CWE-407), also used for the
// architecture guard's policy and baseline files (@causoryn/graph).
export { parseYamlDocument } from "./yaml-document.js";

export type {
  ContractCandidate,
  ContractCertainty,
  ContractDiagnostic,
  ContractDiscoveryResult,
  ContractEdgeCandidate,
  ContractEdgeKind,
  ContractEvidenceSpan,
  ContractFileInput,
  ContractMatchBasis,
  ContractNodeKind,
  ContractProperty,
  ContractResponseShape,
  ContractSourceKind,
  DiscoveryOutput,
  GraphqlDefinitionKind,
  ServiceAnchor,
  ServiceAnchorKind,
} from "./types.js";

export { compareContractCandidates, compareEdges, compareStrings } from "./order.js";

export { discoverOpenApiContracts } from "./openapi-discovery.js";
export { discoverAsyncApiContracts } from "./asyncapi-discovery.js";
export { discoverSqlContracts } from "./sql-discovery.js";
export { discoverJsonSchemaContracts } from "./json-schema-discovery.js";
export { discoverProtobufContracts } from "./protobuf-discovery.js";
export { discoverGraphqlContracts } from "./graphql-discovery.js";

export { scanServiceAnchors } from "./anchor-scan.js";
export { MAX_ANCHOR_ROUTE_CHARS, matchContractEdges } from "./match.js";

export {
  checkContractCompatibility,
  evaluateContractPair,
} from "./compatibility.js";
export type {
  ContractChangeKind,
  ContractCompatibilityClassification,
  ContractCompatibilityFinding,
  ContractCompatibilityReport,
  ContractPairEvaluation,
} from "./compatibility.js";

export { detectContractDrift } from "./contract-drift.js";
export type {
  ContractChangeRecord,
  ContractDriftInput,
  ContractDriftItem,
  ContractDriftResult,
  ContractEdgeImpact,
} from "./contract-drift.js";

export {
  discoverContractsFromTexts,
  readContractFileOutcome,
  readContractFiles,
} from "./discover.js";
export type { ContractFileOutcome } from "./discover.js";

// Index-time contract discovery (WP7b): the ContractIndexingPort implementation that the
// composition root injects into the indexing pipeline.
export { contractIndexingPort } from "./contract-index.js";

// Adapter endpoint anchors: shared by the index-time layer and the drift tool, so a route
// registration the adapters resolved is read, attached and labelled the same way in both.
export { endpointAnchorsOf, remainingAnchorBudget } from "./contract-index-endpoints.js";
export type { EndpointAnchors } from "./contract-index-endpoints.js";
export { matchAnchorGroups } from "./contract-index-match.js";
export type { GroupedMatch } from "./contract-index-match.js";
export { DEFAULT_CONTRACT_INDEX_LIMITS } from "./contract-index-limits.js";

// The index boundary's own rules, for callers that read spec text outside the index (verify_change): the
// identity limits and the printable-name function, so one definition decides what a contract name may be.
export { INDEX_TRUNCATED_CODE } from "./contract-index-diagnostics.js";
export { MAX_QUALIFIED_NAME_CHARS, replaceControlCharacters } from "./contract-index-names.js";
