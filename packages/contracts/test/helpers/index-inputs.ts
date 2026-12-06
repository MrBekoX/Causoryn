import { contractIndexingPort } from "../../src/index.js";
import type {
  ContractIndexInput,
  ContractIndexResult,
  ContractIndexSourceFile,
  ContractIndexSpecFile,
  ContractIndexSymbol,
} from "@causoryn/domain/ports";

/** Small builders for index-time contract tests that need inline specs and sources (WP7b). */

export function hashOf(relativePath: string): string {
  return `hash:${relativePath}`;
}

export function specFile(relativePath: string, text: string): ContractIndexSpecFile {
  return { relativePath, text, contentHash: hashOf(relativePath) };
}

export function sourceFile(relativePath: string, text: string): ContractIndexSourceFile {
  return { relativePath, text, contentHash: hashOf(relativePath) };
}

/** A `File` symbol that covers the whole of `text` (the attach point of every anchor in it). */
export function fileSymbol(relativePath: string, text: string): ContractIndexSymbol {
  return {
    ref: { kind: "File", qualifiedName: relativePath, relativePath },
    startLine: 1,
    endLine: text.split(/\r?\n/u).length,
  };
}

export const ASYNC_ORDER_CREATED = [
  "asyncapi: 2.6.0",
  "info: { title: Orders, version: '1.0.0' }",
  "channels:",
  "  order-created-v1:",
  "    publish:",
  "      operationId: orderCreated",
  "      message:",
  "        payload: { type: object }",
  "",
].join("\n");

export const OPENAPI_ORDERS = [
  "openapi: 3.1.0",
  "info: { title: Orders, version: '1.0.0' }",
  "paths:",
  "  /orders/{id}:",
  "    get:",
  "      operationId: getOrder",
  "      responses:",
  '        "200": { description: ok }',
  "",
].join("\n");

export function indexOf(input: {
  readonly specs: readonly ContractIndexSpecFile[];
  readonly sources?: readonly ContractIndexSourceFile[];
  readonly symbols?: readonly ContractIndexSymbol[];
  readonly limits?: ContractIndexInput["limits"];
  readonly logRaw?: (message: string) => void;
}): ContractIndexResult {
  const sources = input.sources ?? [];
  return contractIndexingPort.indexContracts({
    workspaceId: "ws-test",
    specFiles: input.specs,
    sourceFiles: sources,
    symbols: input.symbols ?? sources.map((source) => fileSymbol(source.relativePath, source.text)),
    ...(input.limits === undefined ? {} : { limits: input.limits }),
    ...(input.logRaw === undefined ? {} : { logRaw: input.logRaw }),
  });
}
