import { nodeId } from "@causoryn/domain";

import { ContractDiscoveryError } from "./errors.js";
import { isPlainObject, parseStructuredSpec, type ParsedSpec, type StructuredSpecOptions } from "./parse-safety.js";
import { compareStrings, sortUnique } from "./order.js";
import { ProjectionBudget, textUnits } from "./projection-budget.js";
import {
  bodyContent,
  compareStatusCodes,
  readableResponse,
  responseShapes,
  type ResolvedSchemaRef,
} from "./openapi-responses.js";
import {
  EMPTY_SCHEMA_SHAPE,
  lastRefSegment,
  RefCache,
  SchemaShapeCache,
  type SchemaShape,
} from "./schema-shape.js";
import type { ContractCandidate, ContractDiagnostic, DiscoveryOutput } from "./types.js";

/**
 * OpenAPI 3.x keşfi — TŞ §11: "OpenAPI (path, method, request/response)".
 * Referans: raw/context-inject/standards/openapi-openapis-org-3.1.0.md
 * (OpenAPI 3.1, JSON Schema 2020-12 ile tam uyumludur).
 *
 * Belgelenmiş sınırlar (dilim):
 * - Yalnızca `openapi: 3.x` kök alanı; 2.x (Swagger) → contracts/unsupported-spec.
 * - OpenAPI 3.0.x `paths` gerektirir; OpenAPI 3.1+ en az bir `paths`, `components`
 *   veya `webhooks` eşlemesi gerektirir (OAS 3.1.0 §Definitions).
 * - Her (path, method) çifti bir ApiContract adayıdır; `operationId` varsa
 *   qualifiedName odur, yoksa `"<METHOD> <route>"`. `webhooks` altındaki
 *   operasyonlar `route` taşımadan (`qualifiedName`: `operationId ?? "<METHOD> webhook:<name>"`)
 *   ApiContract olarak keşfedilir (HTTP rota ankrajlarıyla yanlış eşleşmez).
 * - requestBody ve response gövdesi için `application/json` (şeması varsa)
 *   tercih edilir, yoksa içerik anahtarlarından ALFABETİK ilki alınır
 *   (determinizm; bkz. openapi-responses.ts) ve seçilen medya türü adayda
 *   taşınır; `$ref` yerel "#/components/schemas/..." ise şema kimliği
 *   son segment olarak taşınır ve şema gövdesi DOSYA İÇİNDE çözümlenerek
 *   required/properties kanıtı çıkarılır (D2/D3 breaking analizi malzemesi).
 * - parameters (path/query/header) alanları bu dilimde adaya taşınmaz.
 * - $ref ile gösterilmemiş (inline) pathItem/response yapıları için kanıt
 *   satırı path/webhook anahtar satırıdır.
 * - Cost (CAU-04): line evidence comes from per-document indexes, each `$ref`
 *   string is resolved once and each schema object expanded once; the whole
 *   projection is metered by a ProjectionBudget (default
 *   MAX_PROJECTION_WORK_UNITS) and stops with contracts/limit-exceeded.
 */

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;

type HttpMethod = (typeof HTTP_METHODS)[number];

function isOpenApi31OrHigher(version: string): boolean {
  const parts = version.trim().split(".");
  if (parts[0] !== "3") return false;
  const minor = Number(parts[1]);
  return Number.isInteger(minor) && minor >= 1;
}

function resolveLocalComponentsSchema(
  ref: string,
  schemas: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!ref.startsWith("#/components/schemas/") || schemas === undefined) return undefined;
  const key = lastRefSegment(ref);
  // Güvenlik (denetim bulgusu): yalnızca KENDİ alan — "#/components/schemas/__proto__"
  // gibi işaretçiler prototip zincirine (Object.prototype) yürüyüp çözümlenmiş
  // sayılamaz (Object.hasOwn).
  if (!Object.hasOwn(schemas, key)) return undefined;
  const found = schemas[key];
  return isPlainObject(found) ? found : undefined;
}

function responseSchemaIds(
  op: Record<string, unknown>,
  refs: RefCache<ResolvedSchemaRef>,
  componentResponses: Record<string, unknown> | undefined,
): string[] {
  const responses = op["responses"];
  if (!isPlainObject(responses)) return [];
  const codes = Object.keys(responses).sort(compareStatusCodes);
  const ids: string[] = [];
  for (const code of codes) {
    const raw = responses[code];
    if (!isPlainObject(raw)) continue;
    // A local `#/components/responses/<Name>` $ref is followed one level; an
    // unreadable one contributes no id (the response shape reports it as unreadable).
    const response = readableResponse(raw, componentResponses);
    const schema = bodyContent(response)?.schema;
    if (schema === undefined) continue;
    const ref = schema["$ref"];
    if (typeof ref === "string") ids.push(refs.get(ref).id);
  }
  return sortUnique(ids, compareStrings);
}

interface PathItemProjectionContext {
  readonly workspaceId: string;
  readonly relativePath: string;
  readonly spec: ParsedSpec;
  readonly refs: RefCache<ResolvedSchemaRef>;
  readonly shapes: SchemaShapeCache;
  readonly budget: ProjectionBudget;
  readonly componentResponses: Record<string, unknown> | undefined;
  readonly contracts: ContractCandidate[];
  readonly report: (diagnostic: ContractDiagnostic) => void;
}

function projectPathItems(
  section: "paths" | "webhooks",
  items: Record<string, unknown>,
  ctx: PathItemProjectionContext,
): void {
  const isWebhook = section === "webhooks";
  for (const [key, itemRaw] of Object.entries(items)) {
    const itemLine = ctx.spec.lineOf(section, key) ?? 1;
    if (!isPlainObject(itemRaw)) {
      ctx.report({
        relativePath: ctx.relativePath,
        code: isWebhook ? "contracts/openapi-webhook-item-invalid" : "contracts/openapi-path-item-invalid",
        message: `${section}["${key}"] is not a mapping; pathItem ignored`,
        line: itemLine,
      });
      continue;
    }
    const item = itemRaw;
    let recognizedMethod = false;

    for (const method of HTTP_METHODS) {
      const opRaw = item[method];
      if (!isPlainObject(opRaw)) continue;
      recognizedMethod = true;

      const operationId =
        typeof opRaw["operationId"] === "string" && opRaw["operationId"].trim().length > 0
          ? opRaw["operationId"]
          : undefined;
      const upperMethod = method.toUpperCase() as Uppercase<HttpMethod>;
      const qualifiedName = operationId ?? (isWebhook ? `${upperMethod} webhook:${key}` : `${upperMethod} ${key}`);

      const requestContent = bodyContent(
        isPlainObject(opRaw["requestBody"]) ? (opRaw["requestBody"] as Record<string, unknown>) : undefined,
      );
      const requestSchema = requestContent?.schema;
      const requestMediaType = requestContent?.mediaType;
      let requestSchemaId: string | undefined;
      const resolvedRefs: string[] = [];
      let certainty: ContractCandidate["certainty"] = "full";
      const opDiagnostics: string[] = [];

      let shape: SchemaShape = EMPTY_SCHEMA_SHAPE;
      if (requestSchema !== undefined) {
        const refRaw = requestSchema["$ref"];
        const resolved = typeof refRaw === "string" ? ctx.refs.get(refRaw) : undefined;
        requestSchemaId = resolved?.id;
        // A resolved local $ref reads the component's shape (expanded once per
        // document); otherwise the request schema object itself is read.
        shape = ctx.shapes.shapeOf(resolved?.target ?? requestSchema);
        if (typeof refRaw === "string") {
          if (resolved?.target !== undefined) {
            // Çözümlenen yerel ref kanıt olarak yazılır (json-schema keşfiyle
            // tutarlı kanıt taşıma — takım denetimi bulgusu 5).
            resolvedRefs.push(refRaw);
          } else if (refRaw.startsWith("#/")) {
            ctx.report({
              relativePath: ctx.relativePath,
              code: "contracts/openapi-ref-unresolved",
              message: `requestBody $ref could not be resolved within the file: ${refRaw}`,
              line: itemLine,
            });
            certainty = "partial";
            opDiagnostics.push("openapi: local request $ref could not be resolved — no request body evidence");
          }
          // Dış $ref (http vb.): şema kimliği son segment olarak taşınır;
          // gövde kanıtı çıkarılmaz (salt-okunur yerel keşif dilimi — belgeli).
        }
      }

      const responseIds = responseSchemaIds(opRaw, ctx.refs, ctx.componentResponses);
      const responseBodies = responseShapes(opRaw, ctx.refs, ctx.shapes, ctx.budget, ctx.componentResponses);
      const route = isWebhook ? undefined : key;
      // Emitted representation is charged per candidate, even when the shape is
      // shared: elements plus text by length (name and qualifiedName both carry it).
      let emitUnits =
        1 +
        shape.emitUnits +
        responseIds.length +
        textUnits(
          qualifiedName,
          qualifiedName,
          route,
          ctx.relativePath,
          requestSchemaId,
          requestMediaType,
          ...resolvedRefs,
          ...opDiagnostics,
        );
      for (const id of responseIds) emitUnits += textUnits(id);
      ctx.budget.charge(emitUnits);
      const contract: ContractCandidate = {
        contractId: nodeId({
          workspaceId: ctx.workspaceId,
          kind: "ApiContract",
          qualifiedName,
          relativePath: ctx.relativePath,
        }),
        sourceKind: "openapi",
        nodeKind: "ApiContract",
        name: qualifiedName,
        qualifiedName,
        method: upperMethod,
        ...(route === undefined ? {} : { route }),
        responseSchemaIds: responseIds,
        ...(responseBodies.length === 0 ? {} : { responses: responseBodies }),
        properties: [...shape.properties],
        requiredPropertyNames: [...shape.required],
        resolvedRefs: sortUnique(resolvedRefs, compareStrings),
        certainty,
        evidence: { relativePath: ctx.relativePath, startLine: itemLine, endLine: itemLine },
        diagnostics: opDiagnostics,
        ...(requestSchemaId === undefined ? {} : { requestSchemaId }),
        ...(requestMediaType === undefined ? {} : { requestMediaType }),
      };
      ctx.contracts.push(contract);
    }

    if (!recognizedMethod) {
      ctx.report({
        relativePath: ctx.relativePath,
        code: isWebhook ? "contracts/openapi-webhook-no-operations" : "contracts/openapi-path-no-operations",
        message: `${section}["${key}"] has no recognized HTTP method (parameters-only or $ref pathItems are not discovered by this parser)`,
        line: itemLine,
      });
    }
  }
}

export function discoverOpenApiContracts(
  workspaceId: string,
  relativePath: string,
  text: string,
  options: StructuredSpecOptions = {},
): DiscoveryOutput {
  if (typeof workspaceId !== "string" || workspaceId.trim().length === 0) {
    throw new ContractDiscoveryError("contracts/invalid-input", "workspaceId must not be empty");
  }
  const budget = options.budget ?? new ProjectionBudget();
  const spec = parseStructuredSpec(relativePath, text, { ...options, budget });
  const root = spec.root;

  const version = root["openapi"];
  if (typeof version !== "string" || version.trim().length === 0) {
    if (typeof root["swagger"] === "string") {
      throw new ContractDiscoveryError(
        "contracts/unsupported-spec",
        `OpenAPI 2.x (Swagger) is not supported; received version: ${String(root["swagger"])}`,
      );
    }
    throw new ContractDiscoveryError(
      "contracts/spec-invalid",
      "OpenAPI document must have a string 'openapi' field",
    );
  }
  if (!version.startsWith("3.")) {
    throw new ContractDiscoveryError(
      "contracts/unsupported-spec",
      `Only OpenAPI 3.x is discovered; received version: ${version} (OpenAPI 2.x/Swagger is not supported)`,
    );
  }

  const rawPaths = root["paths"];
  const rawComponents = root["components"];
  const rawWebhooks = root["webhooks"];
  if (isOpenApi31OrHigher(version)) {
    if (rawPaths !== undefined && !isPlainObject(rawPaths)) {
      throw new ContractDiscoveryError("contracts/spec-invalid", "OpenAPI 'paths' field must be a mapping");
    }
    if (rawComponents !== undefined && !isPlainObject(rawComponents)) {
      throw new ContractDiscoveryError("contracts/spec-invalid", "OpenAPI 'components' field must be a mapping");
    }
    if (rawWebhooks !== undefined && !isPlainObject(rawWebhooks)) {
      throw new ContractDiscoveryError("contracts/spec-invalid", "OpenAPI 'webhooks' field must be a mapping");
    }
    if (!isPlainObject(rawPaths) && !isPlainObject(rawComponents) && !isPlainObject(rawWebhooks)) {
      throw new ContractDiscoveryError(
        "contracts/spec-invalid",
        "OpenAPI 3.1 document must have at least one of 'paths', 'components', or 'webhooks' mappings",
      );
    }
  } else if (!isPlainObject(rawPaths)) {
    throw new ContractDiscoveryError(
      "contracts/spec-invalid",
      "OpenAPI document must have a 'paths' mapping",
    );
  }

  const paths = isPlainObject(rawPaths) ? (rawPaths as Record<string, unknown>) : undefined;
  const webhooks = isPlainObject(rawWebhooks) ? (rawWebhooks as Record<string, unknown>) : undefined;
  const components = isPlainObject(rawComponents) ? (rawComponents as Record<string, unknown>) : undefined;
  const schemas =
    components !== undefined && isPlainObject(components["schemas"])
      ? (components["schemas"] as Record<string, unknown>)
      : undefined;
  const componentResponses =
    components !== undefined && isPlainObject(components["responses"])
      ? (components["responses"] as Record<string, unknown>)
      : undefined;
  const refs = new RefCache<ResolvedSchemaRef>(budget, (ref) => ({
    id: lastRefSegment(ref),
    target: resolveLocalComponentsSchema(ref, schemas),
  }));
  const shapes = new SchemaShapeCache(budget);

  const contracts: ContractCandidate[] = [];
  const diagnostics: ContractDiagnostic[] = [];
  /** Diagnostics are emitted output too: 1 unit each plus their text (messages quote routes/refs). */
  const report = (diagnostic: ContractDiagnostic): void => {
    budget.charge(1 + textUnits(diagnostic.message, diagnostic.relativePath));
    diagnostics.push(diagnostic);
  };

  const ctx: PathItemProjectionContext = {
    workspaceId,
    relativePath,
    spec,
    refs,
    shapes,
    budget,
    componentResponses,
    contracts,
    report,
  };
  if (paths !== undefined) projectPathItems("paths", paths, ctx);
  if (webhooks !== undefined) projectPathItems("webhooks", webhooks, ctx);

  contracts.sort(compareCandidatesByEvidence);
  return { contracts, diagnostics };
}

function compareCandidatesByEvidence(a: ContractCandidate, b: ContractCandidate): number {
  return (
    compareStrings(a.qualifiedName, b.qualifiedName) ||
    compareStrings(a.evidence.relativePath, b.evidence.relativePath) ||
    a.evidence.startLine - b.evidence.startLine
  );
}
