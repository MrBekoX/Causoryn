// Starts the built worker bundle inside this process with the production command line and, when the
// process exits, writes the peak resident set size (kilobytes) as the last line of stderr. The test
// that spawns it reads that line: Node reports the peak itself, so no sampling from outside is needed
// and the measure is the same on every platform.
import { writeSync } from "node:fs";
import { pathToFileURL } from "node:url";

const bundle = process.argv[2];
if (bundle === undefined) {
  throw new Error("missing bundle path");
}
process.argv = [process.argv[0], bundle, "--language", "php"];
process.on("exit", () => {
  writeSync(2, `MAX_RSS_KB=${process.resourceUsage().maxRSS}\n`);
});
await import(pathToFileURL(bundle).href);
