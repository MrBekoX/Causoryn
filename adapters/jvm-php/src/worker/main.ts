/**
 * Entry point of the tree-sitter worker process: `<bundle> --language <java|kotlin|php>`. It reads
 * no environment variable and no flag for its limits; the fixed protocol limits apply.
 */
import { runWorker } from "./protocol.js";

process.exitCode = await runWorker(process.argv.slice(2), process.stdin, process.stdout, process.stderr);
