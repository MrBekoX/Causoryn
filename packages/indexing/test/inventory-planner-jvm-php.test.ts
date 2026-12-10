import { describe, expect, it } from "vitest";

import type { InventoryEntry } from "../src/inventory.js";
import {
  countLanguageEntries,
  isIndexRelevantFile,
  isJavaSourcePath,
  isKotlinSourcePath,
  isLanguageSource,
  isPhpSourcePath,
  partitionPreparedRun,
} from "../src/inventory-planner.js";

/**
 * Language detection of the three tree-sitter languages: `.java`, `.kt` and `.kts` (but never a
 * Gradle build script) and `.php`, matched case-insensitively. Template and legacy PHP extensions
 * are not analyzed.
 */

function entry(relativePath: string): InventoryEntry {
  return { relativePath, sizeBytes: 1, contentHash: `hash:${relativePath}`, content: "x" };
}

function paths(entries: readonly InventoryEntry[]): string[] {
  return entries.map((item) => item.relativePath);
}

describe("extension mapping of the tree-sitter languages", () => {
  it("maps .java, .kt, .kts and .php, ignoring the letter case", () => {
    const prepared = partitionPreparedRun("/root", [
      entry("a/Main.java"),
      entry("a/Upper.JAVA"),
      entry("b/App.kt"),
      entry("b/Upper.KT"),
      entry("b/script.kts"),
      entry("b/Upper.KtS"),
      entry("c/index.php"),
      entry("c/Upper.PHP"),
    ]);
    expect(paths(prepared.javaEntries)).toEqual(["a/Main.java", "a/Upper.JAVA"]);
    expect(paths(prepared.kotlinEntries)).toEqual(["b/App.kt", "b/Upper.KT", "b/script.kts", "b/Upper.KtS"]);
    expect(paths(prepared.phpEntries)).toEqual(["c/index.php", "c/Upper.PHP"]);
  });

  it("keeps Gradle Kotlin build scripts out of the Kotlin set, whatever their letter case", () => {
    const prepared = partitionPreparedRun("/root", [
      entry("build.gradle.kts"),
      entry("app/build.gradle.kts"),
      entry("settings.gradle.kts"),
      entry("Build.Gradle.KTS"),
      entry("app/Other.GRADLE.kts"),
      entry("buildSrc/src/main/kotlin/Plugin.kt"),
      entry("tools/deploy.kts"),
      entry("gradle.kts"),
    ]);
    expect(paths(prepared.kotlinEntries)).toEqual(["buildSrc/src/main/kotlin/Plugin.kt", "tools/deploy.kts", "gradle.kts"]);
    expect(isKotlinSourcePath("app/build.gradle.kts")).toBe(false);
    expect(isKotlinSourcePath("tools/deploy.kts")).toBe(true);
  });

  it("ignores template and legacy PHP extensions and look-alike names", () => {
    const prepared = partitionPreparedRun("/root", [
      entry("view.phtml"),
      entry("legacy.inc"),
      entry("old.php3"),
      entry("old.php4"),
      entry("old.php5"),
      entry("old.php6"),
      entry("old.php7"),
      entry("Main.java.txt"),
      entry("notes.kt.md"),
      entry("README.md"),
    ]);
    expect(prepared.javaEntries).toEqual([]);
    expect(prepared.kotlinEntries).toEqual([]);
    expect(prepared.phpEntries).toEqual([]);
    expect(isPhpSourcePath("view.phtml")).toBe(false);
    expect(isPhpSourcePath("src/Order.php")).toBe(true);
    expect(isJavaSourcePath("src/Order.java")).toBe(true);
    expect(isJavaSourcePath("src/Order.class")).toBe(false);
  });

  it("does not move a file of one language into another language's set", () => {
    const prepared = partitionPreparedRun("/root", [
      entry("a.java"),
      entry("a.kt"),
      entry("a.php"),
      entry("a.py"),
      entry("a.rs"),
      entry("a.go"),
      entry("a.cs"),
      entry("a.ts"),
    ]);
    expect(paths(prepared.javaEntries)).toEqual(["a.java"]);
    expect(paths(prepared.kotlinEntries)).toEqual(["a.kt"]);
    expect(paths(prepared.phpEntries)).toEqual(["a.php"]);
    expect(paths(prepared.pyEntries)).toEqual(["a.py"]);
    expect(paths(prepared.rsEntries)).toEqual(["a.rs"]);
    expect(paths(prepared.goEntries)).toEqual(["a.go"]);
    expect(paths(prepared.csEntries)).toEqual(["a.cs"]);
    expect(paths(prepared.tsEntries)).toEqual(["a.ts"]);
  });
});

describe("language counting and index relevance", () => {
  it("counts the three new sets in countLanguageEntries", () => {
    const prepared = partitionPreparedRun("/root", [entry("a.java"), entry("b.kt"), entry("c.php"), entry("d.md")]);
    expect(countLanguageEntries(prepared)).toBe(3);
  });

  it("treats the new extensions as language sources", () => {
    for (const extension of [".java", ".kt", ".kts", ".php"]) {
      expect(isLanguageSource(extension), extension).toBe(true);
    }
    for (const extension of [".phtml", ".inc", ".php3", ".php7", ".class", ".jar"]) {
      expect(isLanguageSource(extension), extension).toBe(false);
    }
  });

  it("makes a path-aware decision for Kotlin build scripts", () => {
    expect(isLanguageSource(".kts", "tools/deploy.kts")).toBe(true);
    expect(isLanguageSource(".kts", "build.gradle.kts")).toBe(false);
    expect(isLanguageSource(".java", "src/A.java")).toBe(true);
  });

  it("triggers re-indexing for a changed source of the new languages and for their manifests", () => {
    for (const relativePath of ["src/A.java", "src/B.kt", "src/c.kts", "src/D.php", "pom.xml", "build.gradle.kts", "settings.gradle", "composer.json"]) {
      expect(isIndexRelevantFile(relativePath), relativePath).toBe(true);
    }
    for (const relativePath of ["src/view.phtml", "src/legacy.inc", "src/A.class", "README.md"]) {
      expect(isIndexRelevantFile(relativePath), relativePath).toBe(false);
    }
  });
});
