import { describe, expect, it } from "vitest";
import { buildIndexedAdapters } from "@causoryn/indexing";
import {
  DEFAULT_INDEXED_ADAPTERS,
  createDefaultIndexingAdapters,
} from "../src/composition/create-default-adapters.js";

/**
 * The composition root wires the real Java, Kotlin and PHP adapters. Its capability rows must be
 * the rows the indexing side builds from the same ports, so `get_capabilities` and the indexing
 * fingerprint never describe different adapters.
 */

const JVM_PHP_ROWS = [
  {
    language: "java",
    analyzerId: "java-worker",
    version: "0.1.0",
    levels: { astParse: "L1", symbolResolution: "L2", frameworkLinkers: "spring-jaxrs-route-annotations (L3)" },
    source: "adapters/jvm-php",
  },
  {
    language: "kotlin",
    analyzerId: "kotlin-worker",
    version: "0.1.0",
    levels: { astParse: "L1", symbolResolution: "L2", frameworkLinkers: "spring-route-annotations (L3)" },
    source: "adapters/jvm-php",
  },
  {
    language: "php",
    analyzerId: "php-worker",
    version: "0.1.0",
    levels: { astParse: "L1", symbolResolution: "L2", frameworkLinkers: "laravel-symfony-route-pattern (L3)" },
    source: "adapters/jvm-php",
  },
] as const;

describe("the default adapter set with Java, Kotlin and PHP", () => {
  it("lists eight capability rows in the documented order", () => {
    expect(DEFAULT_INDEXED_ADAPTERS.map((row) => row.language)).toEqual([
      "typescript",
      "csharp",
      "python",
      "go",
      "rust",
      "java",
      "kotlin",
      "php",
    ]);
    expect(DEFAULT_INDEXED_ADAPTERS.slice(5)).toEqual(JVM_PHP_ROWS);
  });

  it("equals the rows the indexing side builds from the same ports, exactly", () => {
    const adapters = createDefaultIndexingAdapters();
    expect(DEFAULT_INDEXED_ADAPTERS).toEqual(buildIndexedAdapters(adapters));
    expect(adapters.indexedAdapters).toBe(DEFAULT_INDEXED_ADAPTERS);
  });

  it("wires the real tree-sitter ports for the three languages", () => {
    const adapters = createDefaultIndexingAdapters();
    for (const language of ["java", "kotlin", "php"] as const) {
      const port = adapters[language];
      expect(port.language).toBe(language);
      expect(port.analyzerId).toBe(`${language}-worker`);
      expect(port.version).toBe("0.1.0");
      expect(port.defaultRequestTimeoutMs).toBeGreaterThan(0);
      expect(port.defaultResponseMaxChars).toBeGreaterThan(0);
      expect(typeof port.analyzeWorkspace).toBe("function");
    }
  });
});
