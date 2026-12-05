import { invalidReport, parseNonNegativeInt, type CoverageBuilder, type FileAccumulator } from "./coverage-builder.js";
import { forEachLine } from "./coverage-text.js";

/**
 * lcov tracefile parser (geninfo(1) "TRACEFILE FORMAT"): `TN:<test>` precedes `SF:<file>`,
 * `DA:<line>,<count>[,<checksum>]` per instrumented line, `end_of_record` closes a section.
 * Function (`FN*`), branch (`BRDA`), summary (`LF`/`LH`) and other records are not needed for
 * line coverage and are skipped. A non-empty `TN` is the only test identity lcov records.
 */

export function parseLcov(text: string, builder: CoverageBuilder): void {
  let testName = "";
  let currentTest: string | undefined;
  let file: FileAccumulator | undefined;
  let inSection = false;
  let sawSection = false;

  forEachLine(text, (line) => {
    if (line.startsWith("TN:")) {
      testName = line.slice(3);
    } else if (line.startsWith("SF:") || line.startsWith("KF:")) {
      sawSection = true;
      inSection = true;
      currentTest = builder.testName(testName);
      file = builder.openFile(line.slice(3).trim());
    } else if (line.startsWith("DA:")) {
      if (!inSection) {
        builder.countMalformed();
        return;
      }
      if (file === undefined) return; // section of an ignored file
      const rest = line.slice(3);
      const comma = rest.indexOf(",");
      if (comma === -1) {
        builder.countMalformed();
        return;
      }
      const next = rest.indexOf(",", comma + 1);
      const lineNumber = parseNonNegativeInt(rest.slice(0, comma));
      const count = parseNonNegativeInt(next === -1 ? rest.slice(comma + 1) : rest.slice(comma + 1, next));
      if (count < 0) {
        builder.countMalformed();
        return;
      }
      builder.addLine(file, lineNumber, count, currentTest);
    } else if (line === "end_of_record") {
      file = undefined;
      inSection = false;
      testName = "";
      currentTest = undefined;
    }
  });

  if (!sawSection) {
    throw invalidReport("lcov report contains no SF records (is the declared format correct?)");
  }
}
