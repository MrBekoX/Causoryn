import {
  canonicalJson,
  sha256Hex,
  utf8Encode,
  type JsonValue,
  type SnapshotNodeInput,
} from "@causoryn/domain";

import { tokenizeBraceSource } from "./brace-tokenizer.js";

const VOLATILE_INTERFACE_ATTR_KEYS = new Set([
  "sourceHash",
  "startLine",
  "endLine",
  "line",
  "column",
  "relativePath",
  // WP9c: the cyclomatic value follows the function body, not the public interface; a body edit
  // must not invalidate the files that depend on this one (early cutoff).
  "cyclomatic",
]);

function stripVolatileAttributes(
  attributes: Readonly<Record<string, unknown>> | undefined,
): JsonValue {
  if (attributes === undefined) return {};
  const out: Record<string, JsonValue> = {};
  for (const key of Object.keys(attributes).sort()) {
    if (VOLATILE_INTERFACE_ATTR_KEYS.has(key)) continue;
    const value = attributes[key];
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      out[key] = value;
    } else if (Array.isArray(value) || typeof value === "object") {
      try {
        out[key] = JSON.parse(JSON.stringify(value)) as JsonValue;
      } catch {
        // Ignore non-serializable attribute values in interface fingerprint.
      }
    }
  }
  return out;
}

interface InterfaceBraceFrame {
  readonly kind: "type-like" | "class" | "body";
  readonly insideHeader: boolean;
}

/**
 * Extracts a deterministic, comment-free, body-stripped declaration surface for
 * TS/JS/Go/Rust/C# files in O(n) time so early cutoff ignores comment/whitespace/body
 * edits while detecting every exported signature, type, class member, or re-export change.
 * Tracks `parenDepth` and `angleDepth` so object types inside generic type arguments
 * (`class Foo extends Bar<{ a: number }>`) or parameter lists (`function f(x: { a: number })`)
 * never prematurely clear `currentDeclKeyword` or trigger body skipping.
 */
function extractBraceLanguageInterfaceSurface(
  content: string,
  language = "typescript",
): string {
  const isJsTs = language === "typescript" || language === "javascript";
  const tokens = tokenizeBraceSource(content, { isJsTs });
  const out: string[] = [];
  const braceStack: InterfaceBraceFrame[] = [];
  const parenAngleStack: number[] = [];
  let angleDepth = 0;
  let headerBraceCount = 0;
  let skipBodyDepth = 0;
  let currentDeclKeyword = "";

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (skipBodyDepth > 0) {
      if (tok === "{") {
        skipBodyDepth += 1;
      } else if (tok === "}") {
        skipBodyDepth -= 1;
        if (skipBodyDepth === 0) {
          braceStack.pop();
          out.push("}");
        }
      }
      continue;
    }

    if (tok === "(") {
      parenAngleStack.push(angleDepth);
    } else if (tok === ")") {
      if (parenAngleStack.length > 0) {
        angleDepth = parenAngleStack.pop()!;
      }
    } else if (tok === "<") {
      angleDepth += 1;
    } else if (tok === ">") {
      if (angleDepth > 0) {
        angleDepth -= 1;
      }
    }

    const inHeaderContext =
      parenAngleStack.length > 0 || angleDepth > 0 || headerBraceCount > 0;
    const enclosingKind = braceStack[braceStack.length - 1]?.kind;

    if (!inHeaderContext && enclosingKind !== "type-like") {
      if (
        tok === "interface" ||
        tok === "type" ||
        tok === "enum" ||
        tok === "namespace" ||
        tok === "struct" ||
        tok === "trait" ||
        tok === "class" ||
        tok === "function" ||
        tok === "func" ||
        tok === "fn"
      ) {
        currentDeclKeyword = tok;
      } else if (tok === "const" || tok === "let" || tok === "var") {
        currentDeclKeyword = "";
      }
    }

    if (tok === ";" && parenAngleStack.length === 0 && headerBraceCount === 0) {
      currentDeclKeyword = "";
      angleDepth = 0;
    }

    if (tok === "{") {
      const prev = tokens[i - 1] ?? "";
      const insideHeader = inHeaderContext;
      let kind: "type-like" | "class" | "body";
      if (insideHeader) {
        kind = "type-like";
      } else if (
        prev === "export" ||
        prev === "import" ||
        prev === ":" ||
        prev === "=" ||
        prev === "|" ||
        prev === "&" ||
        currentDeclKeyword === "interface" ||
        currentDeclKeyword === "type" ||
        currentDeclKeyword === "enum" ||
        currentDeclKeyword === "namespace" ||
        currentDeclKeyword === "struct" ||
        currentDeclKeyword === "trait"
      ) {
        kind = "type-like";
      } else if (currentDeclKeyword === "class") {
        kind = "class";
      } else if (enclosingKind === "class" && prev !== "=>") {
        kind = "body";
      } else {
        kind = "body";
      }

      braceStack.push({ kind, insideHeader });
      if (insideHeader) {
        headerBraceCount += 1;
      } else if (currentDeclKeyword !== "type") {
        currentDeclKeyword = "";
      }
      out.push("{");
      if (kind === "body") {
        skipBodyDepth = 1;
      }
      continue;
    }

    if (tok === "}") {
      const popped = braceStack.pop();
      if (popped?.insideHeader) {
        headerBraceCount = Math.max(0, headerBraceCount - 1);
      } else if (currentDeclKeyword !== "type") {
        currentDeclKeyword = "";
      }
      out.push("}");
      continue;
    }

    out.push(tok);
  }

  return out.join(" ");
}

/**
 * Extracts a deterministic comment-free, body-stripped signature surface for Python
 * files (module-level and class-level `def`/`async def`/`class`/`__all__` headers).
 */
function extractPythonInterfaceSurface(content: string): string {
  const lines = content.split(/\r?\n/);
  const headers: string[] = [];
  for (const rawLine of lines) {
    // Strip inline # comments outside quotes linearly
    let stripped = "";
    let inQuote: string | null = null;
    for (let i = 0; i < rawLine.length; i += 1) {
      const ch = rawLine[i]!;
      if (inQuote !== null) {
        stripped += ch;
        if (ch === "\\" && i + 1 < rawLine.length) {
          stripped += rawLine[i + 1]!;
          i += 1;
        } else if (ch === inQuote) {
          inQuote = null;
        }
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
        stripped += ch;
      } else if (ch === "#") {
        break;
      } else {
        stripped += ch;
      }
    }
    const trimmed = stripped.trim();
    if (trimmed.length === 0) continue;
    const isTopLevel = rawLine[0] !== " " && rawLine[0] !== "\t";
    if (
      isTopLevel ||
      trimmed.startsWith("def ") ||
      trimmed.startsWith("async def ") ||
      trimmed.startsWith("class ") ||
      trimmed.startsWith("@")
    ) {
      if (
        isTopLevel &&
        (trimmed.startsWith('"""') || trimmed.startsWith("'''"))
      ) {
        continue;
      }
      headers.push(trimmed);
    }
  }
  return headers.join("\n");
}

/**
 * Computes the deterministic early-cutoff `publicInterfaceHash` for a single file
 * (Mokhov et al., ICFP 2018): combines extracted non-File symbol descriptors with
 * the body-stripped, comment-stripped declaration surface.
 */
export function computePublicInterfaceHash(
  language: string,
  content: string,
  fileNodes: readonly SnapshotNodeInput[],
): string {
  const symbolDescriptors: JsonValue[] = fileNodes
    .filter((node) => node.kind !== "File")
    .map((node) => [
      node.kind,
      node.qualifiedName,
      stripVolatileAttributes(node.attributes),
    ])
    .sort((a, b) => {
      const ka = canonicalJson(a);
      const kb = canonicalJson(b);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });

  const surface =
    language === "python"
      ? extractPythonInterfaceSurface(content)
      : extractBraceLanguageInterfaceSurface(content, language);

  return sha256Hex(
    utf8Encode(canonicalJson([language, symbolDescriptors, surface])),
  );
}
