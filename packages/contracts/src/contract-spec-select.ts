/**
 * Cheap content sniff that decides which inventory files are contract specs (WP7b).
 *
 * The inventory holds every allowed file, so `package.json`, `tsconfig.json`, CI YAML and lock
 * files have spec extensions too. A spec must announce itself at the root of the document; the
 * sniff is a handful of linear scans (no parse, no backtracking patterns), so a hostile file
 * costs one pass and the real parse runs only for files that pass.
 *
 * - `.proto`, `.graphql`, `.graphqls`, `.gql`: always specs (the extensions are unambiguous).
 * - `.sql`: a `CREATE TABLE` / `ALTER TABLE` statement.
 * - `.json`: a JSON Schema document (`$schema` of json-schema.org, or a `*.schema.json` name), or
 *   an OpenAPI / AsyncAPI document (a `"openapi"` / `"asyncapi"` key with a version-like string
 *   value; the discovery then routes the file by its real root key, as it does for YAML, because
 *   JSON is YAML).
 * - `.yaml` / `.yml`: a root `openapi:` / `asyncapi:` key (plain or quoted), or a root
 *   json-schema.org `$schema`. A quoted key may be indented: JSON written into a `.yaml` file.
 */

const SQL_TABLE_STATEMENT = /\b(?:create|alter)[ \t\r\n]+table\b/iu;
const JSON_SCHEMA_MARKER = /"\$schema"[ \t\r\n]*:[ \t\r\n]*"https?:\/\/json-schema\.org\//u;
const JSON_API_MARKER = /"(?:openapi|asyncapi)"[ \t\r\n]*:[ \t\r\n]*"[0-9]+\.[0-9]+/u;
const YAML_ROOT_MARKER = /^(?:(?:openapi|asyncapi)|[ \t]*["'](?:openapi|asyncapi)["'])[ \t]*:/mu;
const YAML_SCHEMA_MARKER = /^["']?\$schema["']?[ \t]*:[ \t]*["']?https?:\/\/json-schema\.org\//mu;

/** Lower-case extension of the last path segment (`/` or `\` separated); "" for none or a dotfile. */
export function extensionOf(relativePath: string): string {
  const normalized = relativePath.replaceAll("\\", "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot).toLowerCase();
}

/** True when a `.json` text announces an OpenAPI or AsyncAPI document (the real root is checked at parse). */
export function looksLikeJsonApiDocument(text: string): boolean {
  return JSON_API_MARKER.test(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

/** True when `text` (the content of `relativePath`) looks like a contract spec the discovery can read. */
export function looksLikeContractSpec(relativePath: string, text: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/");
  const extension = extensionOf(normalized);
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  switch (extension) {
    case ".proto":
    case ".graphql":
    case ".graphqls":
    case ".gql":
      return true;
    case ".sql":
      return SQL_TABLE_STATEMENT.test(body);
    case ".json":
      return (
        normalized.toLowerCase().endsWith(".schema.json") ||
        JSON_SCHEMA_MARKER.test(body) ||
        JSON_API_MARKER.test(body)
      );
    case ".yaml":
    case ".yml":
      return YAML_ROOT_MARKER.test(body) || YAML_SCHEMA_MARKER.test(body);
    default:
      return false;
  }
}
