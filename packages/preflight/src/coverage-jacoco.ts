import { invalidReport, parseNonNegativeInt, type CoverageBuilder, type FileAccumulator } from "./coverage-builder.js";
import { scanXml } from "./coverage-xml.js";

/**
 * JaCoCo XML parser (report.dtd, public id "-//JACOCO//DTD Report 1.1//EN"): `package@name`
 * (VM notation "com/acme"), `sourcefile@name`, `line@nr,mi,ci,mb,cb`. The report names no
 * source root, so `<package>/<sourcefile>` is mapped onto the snapshot by suffix matching.
 * A line counts as reached when it has covered instructions (`ci`); the stored hit value is
 * that instruction count, not an execution count. JaCoCo records no test identity.
 */

export function parseJacoco(text: string, builder: CoverageBuilder): void {
  const stack: string[] = [];
  let packageName = "";
  let file: FileAccumulator | undefined;

  scanXml(
    text,
    {
      start(name, attributes, depth) {
        if (depth === 0 && name !== "report") {
          throw invalidReport("jacoco report root element must be <report>");
        }
        stack.push(name);
        if (name === "package") {
          packageName = attributes.get("name") ?? "";
        } else if (name === "sourcefile") {
          const fileName = attributes.get("name");
          if (fileName === undefined) {
            builder.countMalformed();
            file = undefined;
          } else {
            file = builder.openFile(packageName.length === 0 ? fileName : `${packageName}/${fileName}`);
          }
        } else if (name === "line" && stack[stack.length - 2] === "sourcefile") {
          const nr = parseNonNegativeInt(attributes.get("nr") ?? "");
          const covered = parseNonNegativeInt(attributes.get("ci") ?? "");
          const missed = parseNonNegativeInt(attributes.get("mi") ?? "");
          if (nr < 1 || covered < 0 || missed < 0) builder.countMalformed();
          else if (file !== undefined) builder.addLine(file, nr, covered);
        }
      },
      end(name) {
        stack.pop();
        if (name === "sourcefile") file = undefined;
        else if (name === "package") packageName = "";
      },
    },
    builder.limits,
  );

  if (builder.fileRecords === 0) {
    throw invalidReport("jacoco report contains no sourcefile elements (is the declared format correct?)");
  }
}
