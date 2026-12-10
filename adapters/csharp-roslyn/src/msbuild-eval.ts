/**
 * Pure MSBuild XML property and item evaluation for C# SDK-style project files
 * (`.csproj` and `Directory.Build.props`).
 *
 * Evaluation is strictly static (no I/O): modeled properties are updated
 * last-definition-wins with case-insensitive names and values; simple
 * `'$(Prop)' == 'value'` / `!=` conditions are evaluated, while unsupported
 * conditions, MSBuild expressions, `<Choose>` blocks and plain `<Import>`s are
 * reported via explicit warnings.
 */
import type { XmlElement } from "./msbuild-xml.js";

/** Same assembly name rule as the worker (ProjectModel.cs AssemblyNamePattern). */
export const ASSEMBLY_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,255}$/;
/** `'$(Name)' == 'value'` / `!=`: the only MSBuild condition shape that is evaluated. */
const SIMPLE_CONDITION_PATTERN = /^'\$\(([A-Za-z_][A-Za-z0-9_]*)\)'\s*(==|!=)\s*'([^'$@%]*)'$/;

/** Properties this model reads (MSBuild names are case-insensitive). */
const MODELED_PROPERTIES: ReadonlySet<string> = new Set([
  "implicitusings",
  "usewpf",
  "usewindowsforms",
  "targetframework",
  "targetframeworks",
  "assemblyname",
  "defineconstants",
  "enabledefaultitems",
  "enabledefaultcompileitems",
  "defaultitemexcludes",
]);

/** Properties that decide which sources a project compiles. */
const COMPILE_PROPERTIES: ReadonlySet<string> = new Set(["enabledefaultitems", "enabledefaultcompileitems", "defaultitemexcludes"]);

/** Key in the property map under which a compile-set property the model could not evaluate is recorded (never a property name). */
export const COMPILE_UNCERTAIN_KEY = "!compile-uncertain";

/** Properties a `Compile` item condition may compare (`TargetFramework` only when the project does not multi-target). */
const COMPILE_CONDITION_PROPERTIES: ReadonlySet<string> = new Set([
  "implicitusings",
  "usewpf",
  "usewindowsforms",
  "assemblyname",
  "configuration",
  "targetframework",
]);

/** Properties whose value may be compared by SIMPLE_CONDITION_PATTERN. */
const CONDITION_PROPERTIES: ReadonlySet<string> = new Set([
  "implicitusings",
  "usewpf",
  "usewindowsforms",
  "assemblyname",
  "configuration",
]);

const SETTING_ELEMENTS: ReadonlySet<string> = new Set([
  "implicitusings",
  "usewpf",
  "usewindowsforms",
  "using",
]);

const MAX_SNIPPET_CHARS = 160;

/* ------------------------------------------------------------------ */
/* XML helpers                                                         */
/* ------------------------------------------------------------------ */

export function attribute(element: XmlElement, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of element.attributes) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

export function childrenNamed(element: XmlElement, name: string): XmlElement[] {
  const wanted = name.toLowerCase();
  return element.children.filter((child) => child.name.toLowerCase() === wanted);
}

export function conditionOf(element: XmlElement): string | null {
  const raw = attribute(element, "Condition");
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/** Project-file text quoted in a warning: control characters flattened, length capped. */
export function snippet(value: string): string {
  const flat = value.replace(/[\u0000-\u001f\u007f]+/g, " ");
  return flat.length > MAX_SNIPPET_CHARS ? `${flat.slice(0, MAX_SNIPPET_CHARS)}...` : flat;
}

export function isUnevaluated(value: string): boolean {
  return value.includes("$(") || value.includes("@(") || value.includes("%(");
}

export function splitItemList(value: string): string[] {
  return value
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function containsSettingElement(element: XmlElement, depth = 0): string | null {
  if (depth > 64) return null;
  for (const child of element.children) {
    const name = child.name.toLowerCase();
    if (SETTING_ELEMENTS.has(name)) return child.name;
    const nested = containsSettingElement(child, depth + 1);
    if (nested !== null) return nested;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* MSBuild evaluation (properties + Using / ProjectReference items)    */
/* ------------------------------------------------------------------ */

export type UsingOperation =
  | { readonly kind: "include"; readonly specs: readonly string[]; readonly alias: string | undefined; readonly isStatic: boolean; readonly source: string }
  | { readonly kind: "remove"; readonly specs: readonly string[] };

export interface ParsedFile {
  readonly relativePath: string;
  readonly root: XmlElement;
}

/** One literal `Compile` item (`Include` with an optional `Exclude`, or `Remove`) of a project file, in document order. */
export interface CompileOperation {
  readonly kind: "include" | "remove";
  readonly specs: readonly string[];
  readonly excludes: readonly string[];
}

export interface FileItems {
  readonly usingOperations: readonly UsingOperation[];
  readonly projectReferences: readonly string[];
  readonly compileOperations: readonly CompileOperation[];
  /** `Compile` items (and `Choose` blocks holding them) the model could not evaluate, one reason each. */
  readonly compileIssues: readonly string[];
}

/**
 * true/false for a `'$(P)' == 'v'` condition on a modeled property, null when the
 * condition is outside the evaluated subset. MSBuild compares case-insensitively.
 */
function evaluateCondition(condition: string, properties: ReadonlyMap<string, string>): boolean | null {
  const match = SIMPLE_CONDITION_PATTERN.exec(condition);
  if (match === null) return null;
  const name = (match[1] ?? "").toLowerCase();
  if (!CONDITION_PROPERTIES.has(name)) return null;
  const current = (properties.get(name) ?? "").trim().toLowerCase();
  const expected = (match[3] ?? "").trim().toLowerCase();
  return match[2] === "==" ? current === expected : current !== expected;
}

/** Condition of a `Compile` item: a comparison of a modeled property; null when it cannot be evaluated. */
function evaluateCompileCondition(condition: string, properties: ReadonlyMap<string, string>): boolean | null {
  const match = SIMPLE_CONDITION_PATTERN.exec(condition);
  const name = (match?.[1] ?? "").toLowerCase();
  if (match === null || !COMPILE_CONDITION_PROPERTIES.has(name)) return null;
  if (name === "targetframework" && (properties.get("targetframeworks") ?? "").trim().length > 0) return null;
  const current = (properties.get(name) ?? "").trim().toLowerCase();
  const expected = (match[3] ?? "").trim().toLowerCase();
  return match[2] === "==" ? current === expected : current !== expected;
}

export function evaluateProperties(
  file: ParsedFile,
  label: string,
  properties: Map<string, string>,
  warnings: string[],
): void {
  for (const group of childrenNamed(file.root, "PropertyGroup")) {
    const groupCondition = conditionOf(group);
    for (const property of group.children) {
      const name = property.name.toLowerCase();
      if (!MODELED_PROPERTIES.has(name)) continue;
      const elementCondition = conditionOf(property);
      const conditions = [groupCondition, elementCondition].filter((c): c is string => c !== null);
      let applies = true;
      for (const condition of conditions) {
        const result = evaluateCondition(condition, properties);
        if (result === null) {
          warnings.push(
            `${label}: <${property.name}> in ${file.relativePath} is set under a condition that is not evaluated (${snippet(condition)}); the setting was ignored`,
          );
          if (COMPILE_PROPERTIES.has(name)) {
            properties.set(COMPILE_UNCERTAIN_KEY, `<${property.name}> of ${file.relativePath} is set under a condition that is not evaluated`);
          }
          applies = false;
          break;
        }
        if (!result) {
          applies = false;
          break;
        }
      }
      if (!applies) continue;
      let value = property.text.trim();
      if (name === "defineconstants") {
        // `$(DefineConstants);FOO` appends to the value the SDK (or an earlier file) set.
        value = value.replace(/\$\(DefineConstants\)/gi, properties.get("defineconstants") ?? "");
      }
      if (name === "defaultitemexcludes") {
        // The SDK appends its own excludes after the project body, so `$(DefaultItemExcludes);x` starts from an empty value.
        value = value.replace(/\$\(DefaultItemExcludes\)/gi, properties.get("defaultitemexcludes") ?? "");
      }
      if (isUnevaluated(value)) {
        warnings.push(
          `${label}: <${property.name}> in ${file.relativePath} uses an MSBuild expression that is not evaluated (${snippet(value)}); the setting was ignored`,
        );
        if (COMPILE_PROPERTIES.has(name)) {
          properties.set(COMPILE_UNCERTAIN_KEY, `<${property.name}> of ${file.relativePath} uses an MSBuild expression that is not evaluated`);
        }
        continue;
      }
      properties.set(name, value);
    }
  }
}

function metadataValue(
  item: XmlElement,
  name: string,
  file: ParsedFile,
  label: string,
  warnings: string[],
): { readonly value: string | undefined; readonly ok: boolean } {
  const fromAttribute = attribute(item, name);
  if (fromAttribute !== undefined) return { value: fromAttribute, ok: true };
  const child = childrenNamed(item, name)[0];
  if (child === undefined) return { value: undefined, ok: true };
  if (conditionOf(child) !== null) {
    warnings.push(
      `${label}: <${name}> metadata of a Using item in ${file.relativePath} is conditional and not evaluated; the item was skipped`,
    );
    return { value: undefined, ok: false };
  }
  return { value: child.text, ok: true };
}

export function collectItems(
  file: ParsedFile,
  label: string,
  warnings: string[],
  properties: ReadonlyMap<string, string> = new Map(),
): FileItems {
  const usingOperations: UsingOperation[] = [];
  const projectReferences: string[] = [];
  const compileOperations: CompileOperation[] = [];
  const compileIssues: string[] = [];
  for (const group of childrenNamed(file.root, "ItemGroup")) {
    const groupCondition = conditionOf(group);
    for (const item of group.children) {
      const kind = item.name.toLowerCase();
      if (kind === "compile") {
        collectCompileItem(item, groupCondition, file, properties, compileOperations, compileIssues);
        continue;
      }
      if (kind === "projectreference") {
        // Conditional references are kept: a wider reference set only widens
        // symbol resolution, it never invents a symbol.
        const include = attribute(item, "Include");
        if (include === undefined) continue;
        for (const spec of splitItemList(include)) {
          if (isUnevaluated(spec) || spec.includes("*") || spec.includes("?")) {
            warnings.push(
              `${label}: ProjectReference '${snippet(spec)}' in ${file.relativePath} uses an MSBuild expression or wildcard that is not evaluated; skipped`,
            );
            continue;
          }
          projectReferences.push(spec);
        }
        continue;
      }
      if (kind !== "using") continue;

      const condition = groupCondition ?? conditionOf(item);
      if (condition !== null) {
        warnings.push(
          `${label}: a Using item in ${file.relativePath} is conditional (${snippet(condition)}) and not evaluated; the item was skipped`,
        );
        continue;
      }
      if (attribute(item, "Update") !== undefined) {
        warnings.push(`${label}: Using Update items are not modeled (${file.relativePath}); the item was skipped`);
        continue;
      }
      const include = attribute(item, "Include");
      const remove = attribute(item, "Remove");
      const raw = include ?? remove;
      if (raw === undefined) continue;
      const specs = splitItemList(raw);
      if (specs.some(isUnevaluated)) {
        warnings.push(
          `${label}: a Using item in ${file.relativePath} uses an MSBuild expression that is not evaluated (${snippet(raw)}); the item was skipped`,
        );
        continue;
      }
      if (include === undefined) {
        usingOperations.push({ kind: "remove", specs });
        continue;
      }
      const alias = metadataValue(item, "Alias", file, label, warnings);
      const isStatic = metadataValue(item, "Static", file, label, warnings);
      if (!alias.ok || !isStatic.ok) continue;
      const aliasText = alias.value?.trim();
      usingOperations.push({
        kind: "include",
        specs,
        alias: aliasText === undefined || aliasText.length === 0 ? undefined : aliasText,
        isStatic: (isStatic.value ?? "").trim().toLowerCase() === "true",
        source: file.relativePath,
      });
    }
  }

  for (const choose of childrenNamed(file.root, "Choose")) {
    const setting = containsSettingElement(choose);
    if (setting !== null) {
      warnings.push(
        `${label}: a <Choose> block in ${file.relativePath} contains <${setting}>; conditional blocks are not evaluated and the setting was ignored`,
      );
      break;
    }
  }
  for (const choose of childrenNamed(file.root, "Choose")) {
    if (containsElement(choose, "compile")) {
      compileIssues.push(`a <Choose> block in ${file.relativePath} contains Compile items; conditional blocks are not evaluated`);
    }
  }
  for (const reason of compileIssues) {
    warnings.push(`${label}: ${reason}`);
  }
  return { usingOperations, projectReferences, compileOperations, compileIssues };
}

function containsElement(element: XmlElement, lowerName: string, depth = 0): boolean {
  if (depth > 64) return false;
  return element.children.some((child) => child.name.toLowerCase() === lowerName || containsElement(child, lowerName, depth + 1));
}

/** One `Compile` item: literal `Include`/`Exclude`/`Remove` lists under an evaluable condition; anything else is an issue. */
function collectCompileItem(
  item: XmlElement,
  groupCondition: string | null,
  file: ParsedFile,
  properties: ReadonlyMap<string, string>,
  operations: CompileOperation[],
  issues: string[],
): void {
  for (const condition of [groupCondition, conditionOf(item)]) {
    if (condition === null) continue;
    const result = evaluateCompileCondition(condition, properties);
    if (result === null) {
      issues.push(`a Compile item in ${file.relativePath} is conditional (${snippet(condition)}) and the condition is not evaluated`);
      return;
    }
    if (!result) return;
  }
  const include = attribute(item, "Include");
  const remove = attribute(item, "Remove");
  const exclude = attribute(item, "Exclude");
  const raw = [include, remove, exclude].filter((value): value is string => value !== undefined);
  if (raw.some((value) => isUnevaluated(value))) {
    issues.push(`a Compile item in ${file.relativePath} uses an MSBuild expression that is not evaluated (${snippet(raw.join(" | "))})`);
    return;
  }
  const excludes = exclude === undefined ? [] : splitItemList(exclude);
  if (include !== undefined) operations.push({ kind: "include", specs: splitItemList(include), excludes });
  if (remove !== undefined) operations.push({ kind: "remove", specs: splitItemList(remove), excludes: [] });
}

export function projectSdks(root: XmlElement): string[] {
  const names: string[] = [];
  const add = (raw: string | undefined): void => {
    if (raw === undefined) return;
    for (const part of raw.split(";")) {
      const name = (part.split("/")[0] ?? "").trim();
      if (name.length > 0 && !names.some((existing) => existing.toLowerCase() === name.toLowerCase())) {
        names.push(name);
      }
    }
  };
  add(attribute(root, "Sdk"));
  for (const sdk of childrenNamed(root, "Sdk")) add(attribute(sdk, "Name"));
  for (const imported of childrenNamed(root, "Import")) add(attribute(imported, "Sdk"));
  return names;
}

export function hasPlainImports(root: XmlElement): boolean {
  return childrenNamed(root, "Import").some((element) => attribute(element, "Sdk") === undefined);
}
