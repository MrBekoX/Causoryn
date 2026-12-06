/**
 * Deterministic generated sources for the live, memory and calibration tests: valid, ordinary code
 * of each language, in one large file or in many small ones.
 */
import type { TreeSitterLanguage } from "@causoryn/domain";

export const EXTENSIONS: Readonly<Record<TreeSitterLanguage, string>> = { java: "java", kotlin: "kt", php: "php" };

function header(language: TreeSitterLanguage, group: number): string {
  if (language === "java") return `package gen.p${String(group)};\n\n`;
  if (language === "kotlin") return `package gen.p${String(group)}\n\n`;
  return `<?php\n\nnamespace Gen\\P${String(group)};\n\n`;
}

/** One class with `methods` methods, each with a branch so that facts and complexity are non-trivial. */
function classText(language: TreeSitterLanguage, index: number, methods: number): string {
  const parts: string[] = [];
  for (let method = 0; method < methods; method += 1) {
    const m = String(method);
    if (language === "java") {
      parts.push(`  int m${m}(int x) { if (x > ${m}) { return x - ${m}; } return x + ${m}; }\n`);
    } else if (language === "kotlin") {
      parts.push(`  fun m${m}(x: Int): Int { return if (x > ${m}) x - ${m} else x + ${m} }\n`);
    } else {
      parts.push(`  public function m${m}($x) { if ($x > ${m}) { return $x - ${m}; } return $x + ${m}; }\n`);
    }
  }
  return `class C${String(index)} {\n${parts.join("")}}\n\n`;
}

/** A single source file of at least `bytes` bytes (ASCII, so characters equal bytes). */
export function generateLargeFile(language: TreeSitterLanguage, bytes: number, group = 0): string {
  const chunks: string[] = [header(language, group)];
  let size = chunks[0]?.length ?? 0;
  for (let index = 0; size < bytes; index += 1) {
    const text = classText(language, index, 20);
    chunks.push(text);
    size += text.length;
  }
  return chunks.join("");
}

/** `count` small files, each with one class of a few methods, spread over packages. */
export function generateSmallFiles(
  language: TreeSitterLanguage,
  count: number,
): { path: string; content: string }[] {
  const files: { path: string; content: string }[] = [];
  for (let index = 0; index < count; index += 1) {
    const group = index % 50;
    files.push({
      path: `src/p${String(group)}/C${String(index)}.${EXTENSIONS[language]}`,
      content: header(language, group) + classText(language, index, 3),
    });
  }
  return files;
}
