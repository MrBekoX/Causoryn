import { invalidReport, parseNonNegativeInt, type CoverageBuilder, type FileAccumulator } from "./coverage-builder.js";
import { isAbsoluteReportPath } from "./coverage-paths.js";
import { scanXml } from "./coverage-xml.js";

/**
 * Cobertura XML parser (coverage-04.dtd): `coverage(sources?, packages)`,
 * `class@filename(methods, lines)`, `line@number,hits`. Only the class-level `<lines>` are read:
 * method-level `<lines>` repeat the same lines and would double-count. A relative class
 * `filename` is relative to a `<source>`:
 * - exactly one source, inside the workspace root: it is applied as the prefix;
 * - every source outside the workspace root: the relative classes are ignored with the usual
 *   "outside the workspace" diagnostic (as lcov does for absolute paths outside);
 * - anything else (several sources, an absolute source without a root): path mapping falls back
 *   to suffix matching against the snapshot.
 * An absolute class `filename` is never joined with a source: it goes through the workspace-root
 * check as it stands. Cobertura records no test identity.
 */

const MAX_SOURCE_CHARS = 1024;

type SourcePlacement =
  | { readonly mode: "prefix"; readonly directory: string }
  | { readonly mode: "outside" }
  | { readonly mode: "suffix" };

export function parseCobertura(text: string, builder: CoverageBuilder): void {
  const stack: string[] = [];
  const sources: string[] = [];
  let sourceText: string | undefined;
  let classFile: FileAccumulator | undefined;
  let placement: SourcePlacement | undefined;

  const resolvePlacement = (): SourcePlacement => {
    if (placement === undefined) {
      const kinds = sources.filter((source) => source.length > 0).map((source) => builder.relativeDirectory(source));
      const sole = sources.length === 1 ? kinds[0] : undefined;
      if (kinds.length > 0 && kinds.every((kind) => kind.kind === "outside")) placement = { mode: "outside" };
      else if (sole?.kind === "inside") placement = { mode: "prefix", directory: sole.directory };
      else placement = { mode: "suffix" };
    }
    return placement;
  };

  scanXml(
    text,
    {
      start(name, attributes, depth) {
        if (depth === 0 && name !== "coverage") {
          throw invalidReport("cobertura report root element must be <coverage>");
        }
        stack.push(name);
        const parent = stack[stack.length - 2];
        const grandparent = stack[stack.length - 3];
        if (name === "source" && parent === "sources") {
          sourceText = "";
        } else if (name === "class" && parent === "classes") {
          const filename = attributes.get("filename");
          if (filename === undefined) {
            builder.countMalformed();
            classFile = undefined;
          } else {
            const where = resolvePlacement();
            if (where.mode === "outside" && !isAbsoluteReportPath(filename)) {
              builder.rejectOutside();
              classFile = undefined;
            } else {
              classFile = builder.openFile(filename, where.mode === "prefix" ? where.directory : undefined);
            }
          }
        } else if (name === "line" && parent === "lines" && grandparent === "class") {
          const line = parseNonNegativeInt(attributes.get("number") ?? "");
          const hits = parseNonNegativeInt(attributes.get("hits") ?? "");
          if (line < 1 || hits < 0) builder.countMalformed();
          else if (classFile !== undefined) builder.addLine(classFile, line, hits);
        }
      },
      end(name) {
        stack.pop();
        if (name === "source" && sourceText !== undefined) {
          sources.push(sourceText.trim());
          sourceText = undefined;
        } else if (name === "class") {
          classFile = undefined;
        }
      },
      text(chunk) {
        if (sourceText !== undefined && sourceText.length < MAX_SOURCE_CHARS) sourceText += chunk;
      },
    },
    builder.limits,
  );

  if (builder.fileRecords === 0) {
    throw invalidReport("cobertura report contains no class elements (is the declared format correct?)");
  }
}
