import { createSnapshot, type SnapshotGraph, type SnapshotNodeInput } from "@causoryn/domain";
import { describe, expect, it } from "vitest";

import {
  serializeArchitectureHtml,
  serializeArchitectureMermaid,
  serializeInteractiveArchitectureHtml,
} from "../src/architecture-export.js";

/**
 * Export colours of the Java, Kotlin and PHP modules: the SVG accent of a module card, the legend
 * dots of the HTML exports and the Mermaid class of a module. Each language has its own colour,
 * distinct from every other language's, so a module is recognisable in all three renderings.
 */

const CREATED_AT = "2026-12-06T10:00:00.000Z";

const COLOURS = {
  java: "#0ea5e9",
  kotlin: "#c026d3",
  php: "#4f46e5",
} as const;

const OTHER_COLOURS = ["#3b82f6", "#eab308", "#8b5cf6", "#10b981", "#06b6d4", "#f97316", "#ec4899", "#6366f1", "#64748b"];

function symbol(kind: SnapshotNodeInput["kind"], qualifiedName: string, relativePath: string, language: string): SnapshotNodeInput {
  return {
    kind,
    qualifiedName,
    language,
    location: { relativePath, startLine: 1, endLine: 10, sourceHash: `sha256:${relativePath}` },
    attributes: {},
  };
}

function polyglot(): SnapshotGraph {
  const nodes = [
    symbol("Class", "shop.orders.Orders", "src/jvm/orders/Orders.java", "java"),
    symbol("Class", "shop.cart.Cart", "src/kt/cart/Cart.kt", "kotlin"),
    symbol("Class", "Shop\\Checkout", "src/php/checkout/Checkout.php", "php"),
  ];
  return createSnapshot({
    workspaceId: "ws_jvm_php_export",
    revision: { id: "rev-1", sequence: 1 },
    configHash: "cfg",
    analyzerFingerprint: "fp4|java-worker@0.1.0",
    state: "ready",
    createdAt: CREATED_AT,
    nodes,
    edges: [],
  });
}

describe("distinct export colours for the three languages", () => {
  it("uses three colours that no other language uses", () => {
    const values = Object.values(COLOURS);
    expect(new Set(values).size).toBe(3);
    for (const colour of values) expect(OTHER_COLOURS).not.toContain(colour);
  });
});

describe("SVG module accent", () => {
  it("paints the card of each language with its own accent", () => {
    const html = serializeArchitectureHtml(polyglot());
    for (const [language, colour] of Object.entries(COLOURS)) {
      expect(html, language).toContain(colour);
    }
  });
});

describe("legend", () => {
  it("lists Java, Kotlin and PHP with their dots in the static export", () => {
    const html = serializeArchitectureHtml(polyglot());
    expect(html).toContain(`<span class="leg-dot" style="background:${COLOURS.java}"></span>Java</span>`);
    expect(html).toContain(`<span class="leg-dot" style="background:${COLOURS.kotlin}"></span>Kotlin</span>`);
    expect(html).toContain(`<span class="leg-dot" style="background:${COLOURS.php}"></span>PHP</span>`);
  });

  it("lists them in the interactive export too, after the Rust entry", () => {
    const html = serializeInteractiveArchitectureHtml(polyglot());
    const rust = html.indexOf("</span>Rust</span>");
    const java = html.indexOf("</span>Java</span>");
    const kotlin = html.indexOf("</span>Kotlin</span>");
    const php = html.indexOf("</span>PHP</span>");
    expect(rust).toBeGreaterThan(-1);
    expect(java).toBeGreaterThan(rust);
    expect(kotlin).toBeGreaterThan(java);
    expect(php).toBeGreaterThan(kotlin);
  });
});

describe("Mermaid module class", () => {
  it("defines one class per language with the language colour as its stroke", () => {
    const mermaid = serializeArchitectureMermaid(polyglot());
    expect(mermaid).toMatch(new RegExp(`classDef javaMod [^\\n]*stroke:${COLOURS.java}`, "u"));
    expect(mermaid).toMatch(new RegExp(`classDef kotlinMod [^\\n]*stroke:${COLOURS.kotlin}`, "u"));
    expect(mermaid).toMatch(new RegExp(`classDef phpMod [^\\n]*stroke:${COLOURS.php}`, "u"));
  });

  it("assigns each module the class of its primary language, not the fallback class", () => {
    const mermaid = serializeArchitectureMermaid(polyglot());
    const classOf = (needle: string): string | undefined =>
      mermaid
        .split("\n")
        .find((line) => line.includes(needle))
        ?.match(/:::(\w+)\s*$/u)?.[1];
    expect(classOf("· java\"]")).toBe("javaMod");
    expect(classOf("· kotlin\"]")).toBe("kotlinMod");
    expect(classOf("· php\"]")).toBe("phpMod");
    expect(mermaid).not.toContain(":::otherMod");
  });
});
