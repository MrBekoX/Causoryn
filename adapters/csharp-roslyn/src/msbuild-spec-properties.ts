/**
 * Properties of a project file that only `Compile` specs read: the literal value of an unconditional property, or the
 * fact that its value is unknown (set under a condition, by an expression, inside `<Choose>` or in a followed `<Import>`).
 */
import { attribute, childrenNamed, conditionOf, isUnevaluated, type ImportResolver, type ParsedFile, type XmlElement } from "./msbuild-xml.js";

export const MAX_IMPORT_DEPTH = 8;

/** Keys under which an unconditional literal project property (not modeled otherwise) or a property of unknown value is recorded for `Compile` specs. */
const LITERAL_PROPERTY_PREFIX = "!literal:";
const OPAQUE_PROPERTY_PREFIX = "!opaque:";

/** Records a property the model does not read: its literal value when it is set unconditionally, otherwise that its value is unknown. */
export function recordSpecProperty(property: XmlElement, groupCondition: string | null, properties: Map<string, string>): void {
  const key = property.name.toLowerCase();
  const value = property.text.trim();
  if (groupCondition === null && conditionOf(property) === null && !isUnevaluated(value)) {
    properties.set(LITERAL_PROPERTY_PREFIX + key, value);
  } else {
    properties.set(OPAQUE_PROPERTY_PREFIX + key, "1");
  }
}

/** Substitutes `$(Name)` of an unconditional literal project property in a `Compile` spec; any other expression stays. */
export function expandLiteralProperties(spec: string, properties: ReadonlyMap<string, string>): string {
  return spec.replace(/\$\(([A-Za-z_][A-Za-z0-9_]*)\)/g, (whole: string, name: string) => {
    const key = name.toLowerCase();
    if (properties.has(OPAQUE_PROPERTY_PREFIX + key)) return whole;
    return properties.get(LITERAL_PROPERTY_PREFIX + key) ?? whole;
  });
}

/**
 * Marks every property that a `PropertyGroup` below `element` sets as of unknown value. The groups that stand directly in
 * `element` count only when `own` is set: a file's own top-level groups are read by the property model, those of
 * `<Choose>`, `<When>`, `<Otherwise>` and of a followed import are not.
 */
function markPropertyGroupsOpaque(element: XmlElement, properties: Map<string, string>, own: boolean, depth = 0): void {
  if (depth > 16) return;
  for (const child of element.children) {
    const name = child.name.toLowerCase();
    if (name === "propertygroup") {
      if (!own) continue;
      for (const property of child.children) properties.set(OPAQUE_PROPERTY_PREFIX + property.name.toLowerCase(), "1");
    } else if (["choose", "when", "otherwise"].includes(name)) {
      markPropertyGroupsOpaque(child, properties, true, depth + 1);
    }
  }
}

/**
 * A property that a `<Choose>` block of the file, or a followed `<Import>` (at any depth), sets may end up with another
 * value than the project's unconditional one: it is no longer expanded in `Compile` specs, so such a spec keeps the cap.
 */
export function markOverriddenProperties(
  file: ParsedFile,
  properties: Map<string, string>,
  resolveImport: ImportResolver | undefined,
  depth = 0,
  seen: ReadonlySet<string> = new Set([file.relativePath]),
): void {
  markPropertyGroupsOpaque(file.root, properties, depth > 0);
  if (resolveImport === undefined) return;
  for (const element of childrenNamed(file.root, "Import")) {
    const project = attribute(element, "Project");
    if (attribute(element, "Sdk") !== undefined || project === undefined) continue;
    const resolved = resolveImport(file, project, conditionOf(element));
    if (!("file" in resolved)) continue;
    const imported = resolved.file;
    if (depth < MAX_IMPORT_DEPTH && !seen.has(imported.relativePath)) {
      markOverriddenProperties(imported, properties, resolveImport, depth + 1, new Set([...seen, imported.relativePath]));
    }
  }
}
