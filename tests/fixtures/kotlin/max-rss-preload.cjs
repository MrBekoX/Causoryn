// Preloaded into the worker child by the limits test (`node --require`): when the process exits it
// writes the peak resident set size to stderr, so the test can read the child's memory ceiling.
process.on("exit", () => {
  process.stderr.write(`test: maxrss ${String(process.resourceUsage().maxRSS)}\n`);
});
