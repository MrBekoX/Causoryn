/**
 * Escaping for values interpolated into a stderr log line.
 *
 * A value that holds a line break (a directory name, an MCP root URI, a
 * `sandboxCwd`, an error message) would otherwise end the log line and start
 * one the value chose, for example a forged "[causoryn] bound workspace via …"
 * line. Control characters (C0 U+0000–U+001F, DEL U+007F, C1 U+0080–U+009F,
 * U+0085 NEL included), the line and paragraph separators U+2028 / U+2029 and
 * the bidirectional formatting controls, which reorder what a terminal or log
 * viewer shows (LRM / RLM U+200E / U+200F, ALM U+061C, the embeddings and
 * overrides U+202A–U+202E, the isolates U+2066–U+2069), are written as
 * escapes: `\n`, `\r`, `\t`, otherwise `\uXXXX`. Everything else, backslashes
 * included, is kept as it is, so a Windows path keeps its spelling and log
 * readers that parse a path out of a line still find it.
 */

const LOG_UNSAFE_CHARACTER =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

const SHORT_ESCAPES: Readonly<Record<string, string>> = {
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
};

/** `value` as text with every control character, U+2028/U+2029 and bidi control escaped (see the module comment). */
export function escapeLogValue(value: unknown): string {
  return String(value).replace(
    LOG_UNSAFE_CHARACTER,
    (character) =>
      SHORT_ESCAPES[character] ?? `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * Template tag for a log line: the literal parts are kept, every interpolated
 * value goes through `escapeLogValue`, so the line stays one line whatever the
 * values hold.
 */
export function logLine(strings: TemplateStringsArray, ...values: readonly unknown[]): string {
  let line = strings[0] ?? "";
  values.forEach((value, index) => {
    line += escapeLogValue(value) + (strings[index + 1] ?? "");
  });
  return line;
}
