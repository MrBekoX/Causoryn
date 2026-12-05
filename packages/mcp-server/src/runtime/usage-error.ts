/** Thrown for an invalid CLI flag, environment variable or startup setting (exit code 2). */
export class McpCliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpCliUsageError";
  }
}
