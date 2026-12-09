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

export interface FileItems {
  readonly usingOperations: readonly UsingOperation[];
  readonly projectReferences: readonly string[];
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
      if (isUnevaluated(value)) {
        warnings.push(
          `${label}: <${property.name}> in ${file.relativePath} uses an MSBuild expression that is not evaluated (${snippet(value)}); the setting was ignored`,
        );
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

export function collectItems(file: ParsedFile, label: string, warnings: string[]): FileItems {
  const usingOperations: UsingOperation[] = [];
  const projectReferences: string[] = [];
  for (const group of childrenNamed(file.root, "ItemGroup")) {
    const groupCondition = conditionOf(group);
    for (const item of group.children) {
      const kind = item.name.toLowerCase();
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
  return { usingOperations, projectReferences };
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
