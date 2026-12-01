/**
 * Dependency-free, fail-closed TOML validator and surgical
 * `[mcp_servers.causoryn]` patcher for Codex `config.toml` (`K-021`).
 */
import { insertMissingOwnedKeys } from "./owned-keys.js";
import {
  forEachSectionAssignment,
  parseTomlDocument,
  splitSectionUnits,
  type TomlSection,
} from "./toml-lexer.js";
import {
  CAUSORYN_ENV_TABLE,
  CAUSORYN_TABLE,
  envField,
  formatTomlBasicString,
  formatTomlKey,
  parseTomlEnvValue,
  parseTomlInlineEnvTable,
  parseTomlNumber,
  parseTomlSimpleKey,
  parseTomlStringArray,
  setEnvEntry,
  splitTomlKeyPath,
  tomlValueError,
  unescapeTomlString,
  UNREPORTED_SITE,
} from "./toml-values.js";
import type { CodexMcpServerSpec, ParsedCodexMcpServer } from "./types.js";

export { formatTomlBasicString };

const DEFAULT_STARTUP_TIMEOUT_SEC = 30;

export function validateTomlStructure(rawToml: string): void {
  parseTomlDocument(rawToml);
}

/**
 * Keys of `[mcp_servers.causoryn]` that Causoryn writes, in the order of a
 * fresh table. Every other key of an existing table is kept verbatim.
 */
const CAUSORYN_OWNED_TABLE_KEYS = ["command", "args", "startup_timeout_sec"] as const;

type CausorynOwnedTableKey = (typeof CAUSORYN_OWNED_TABLE_KEYS)[number];

function specStartupTimeoutSec(spec: CodexMcpServerSpec): number {
  return spec.startupTimeoutSec ?? DEFAULT_STARTUP_TIMEOUT_SEC;
}

function renderOwnedTableLine(key: CausorynOwnedTableKey, spec: CodexMcpServerSpec): string {
  switch (key) {
    case "command":
      return `command = ${formatTomlBasicString(spec.command)}`;
    case "args":
      return `args = [${spec.args.map((arg) => formatTomlBasicString(arg)).join(", ")}]`;
    case "startup_timeout_sec":
      return `startup_timeout_sec = ${String(specStartupTimeoutSec(spec))}`;
  }
}

function ownedTableKeyOf(rawKey: string | null): CausorynOwnedTableKey | "env" | null {
  if (rawKey === null) return null;
  const first = splitTomlKeyPath(rawKey)?.[0];
  if (first === "env") return "env";
  return (CAUSORYN_OWNED_TABLE_KEYS as readonly string[]).includes(first ?? "")
    ? (first as CausorynOwnedTableKey)
    : null;
}

function ownedTableValueUnchanged(
  key: CausorynOwnedTableKey,
  rawValue: string,
  spec: CodexMcpServerSpec,
): boolean {
  try {
    switch (key) {
      case "command":
        return unescapeTomlString(rawValue, UNREPORTED_SITE) === spec.command;
      case "args": {
        const existing = parseTomlStringArray(rawValue, UNREPORTED_SITE);
        return existing.length === spec.args.length && existing.every((arg, i) => arg === spec.args[i]);
      }
      case "startup_timeout_sec":
        return parseTomlNumber(rawValue) === specStartupTimeoutSec(spec);
    }
  } catch {
    return false;
  }
}

function rewriteCausorynMainTableLines(section: TomlSection, spec: CodexMcpServerSpec): string[] {
  interface BodyItem {
    readonly owned: CausorynOwnedTableKey | null;
    readonly lines: readonly string[];
  }
  const items: BodyItem[] = [];
  const seen = new Set<CausorynOwnedTableKey>();
  for (const unit of splitSectionUnits(section)) {
    const owner = ownedTableKeyOf(unit.key);
    if (owner === "env") continue;
    if (owner === null) {
      items.push({ owned: null, lines: unit.lines });
      continue;
    }
    if (seen.has(owner)) continue;
    seen.add(owner);
    const keepVerbatim =
      unit.key !== null &&
      unit.value !== null &&
      splitTomlKeyPath(unit.key)?.length === 1 &&
      ownedTableValueUnchanged(owner, unit.value, spec);
    items.push({ owned: owner, lines: keepVerbatim ? unit.lines : [renderOwnedTableLine(owner, spec)] });
  }
  const complete = insertMissingOwnedKeys(
    items,
    (item) => item.owned,
    CAUSORYN_OWNED_TABLE_KEYS,
    (key): BodyItem => ({
      owned: key as CausorynOwnedTableKey,
      lines: [renderOwnedTableLine(key as CausorynOwnedTableKey, spec)],
    }),
  );
  return [section.lines[0] ?? `[${CAUSORYN_TABLE}]`, ...complete.flatMap((item) => item.lines)];
}

function renderCausorynEnvSection(
  env: Readonly<Record<string, string>> | undefined,
): TomlSection | null {
  const envEntries = env !== undefined ? Object.entries(env) : [];
  if (envEntries.length === 0) {
    return null;
  }
  return {
    header: CAUSORYN_ENV_TABLE,
    leadingComments: [],
    lines: [
      `[${CAUSORYN_ENV_TABLE}]`,
      ...envEntries.map(([k, v]) => `${formatTomlKey(k)} = ${formatTomlBasicString(v)}`),
    ],
  };
}

function renderCausorynSections(spec: CodexMcpServerSpec): TomlSection[] {
  const mainLines = [
    `[${CAUSORYN_TABLE}]`,
    ...CAUSORYN_OWNED_TABLE_KEYS.map((key) => renderOwnedTableLine(key, spec)),
  ];

  const out: TomlSection[] = [
    {
      header: CAUSORYN_TABLE,
      leadingComments: [],
      lines: mainLines,
    },
  ];

  const envSection = renderCausorynEnvSection(spec.env);
  if (envSection !== null) {
    out.push(envSection);
  }

  return out;
}

function trimTrailingBlankLines(lines: readonly string[]): string[] {
  const copy = [...lines];
  while (copy.length > 0 && (copy[copy.length - 1] ?? "").trim().length === 0) {
    copy.pop();
  }
  return copy;
}

function serializeSections(sections: readonly TomlSection[], eol: "\n" | "\r\n"): string {
  const blocks: string[] = [];
  for (const section of sections) {
    const trimmedLines = trimTrailingBlankLines(section.lines);
    const combined = [...section.leadingComments, ...trimmedLines];
    if (section.header === null && combined.length === 0) {
      continue;
    }
    blocks.push(combined.join(eol));
  }
  if (blocks.length === 0) {
    return "";
  }
  return `${blocks.join(eol + eol)}${eol}`;
}

export function upsertCodexMcpServer(existingToml: string, spec: CodexMcpServerSpec): string {
  const parsed = parseTomlDocument(existingToml);
  const replacement = renderCausorynSections(spec);
  const envReplacement = renderCausorynEnvSection(spec.env);

  const outputSections: TomlSection[] = [];
  let inserted = false;

  const hasExistingMain = parsed.sections.some((s) => s.header === CAUSORYN_TABLE);
  const hasExistingEnv = parsed.sections.some((s) => s.header === CAUSORYN_ENV_TABLE);

  for (const section of parsed.sections) {
    if (section.header === CAUSORYN_TABLE) {
      if (!inserted) {
        const firstReplacement = replacement[0];
        if (firstReplacement !== undefined) {
          outputSections.push({
            header: firstReplacement.header,
            leadingComments: section.leadingComments,
            lines: rewriteCausorynMainTableLines(section, spec),
          });
          for (let i = 1; i < replacement.length; i += 1) {
            const extra = replacement[i];
            if (extra !== undefined && !(hasExistingEnv && extra.header === CAUSORYN_ENV_TABLE)) {
              outputSections.push(extra);
            }
          }
        }
        inserted = true;
      }
      continue;
    }

    if (section.header === CAUSORYN_ENV_TABLE) {
      if (envReplacement !== null && hasExistingMain) {
        outputSections.push({
          header: envReplacement.header,
          leadingComments: section.leadingComments,
          lines: envReplacement.lines,
        });
      }
      continue;
    }

    if (
      !hasExistingMain &&
      !inserted &&
      section.header !== null &&
      section.header.startsWith(`${CAUSORYN_TABLE}.`)
    ) {
      outputSections.push(...replacement);
      inserted = true;
    }

    outputSections.push(section);
  }

  if (!inserted) {
    outputSections.push(...replacement);
  }

  return serializeSections(outputSections, parsed.eol);
}

export function removeCodexMcpServer(existingToml: string): {
  readonly content: string;
  readonly removed: boolean;
} {
  const parsed = parseTomlDocument(existingToml);
  let removed = false;
  const kept: TomlSection[] = [];

  for (const section of parsed.sections) {
    if (
      section.header === CAUSORYN_TABLE ||
      (section.header !== null && section.header.startsWith(`${CAUSORYN_TABLE}.`))
    ) {
      removed = true;
      continue;
    }
    kept.push(section);
  }

  if (!removed) {
    return { content: existingToml, removed: false };
  }
  return { content: serializeSections(kept, parsed.eol), removed: true };
}

export function readCodexMcpServer(rawToml: string): ParsedCodexMcpServer | null {
  const parsed = parseTomlDocument(rawToml);
  const target = parsed.sections.find((s) => s.header === CAUSORYN_TABLE);
  if (target === undefined) {
    return null;
  }

  const found: {
    command: string | null;
    args: string[];
    startupTimeoutSec: number | null;
    startupTimeoutSecRaw: string | undefined;
  } = {
    command: null,
    args: [],
    startupTimeoutSec: null,
    startupTimeoutSecRaw: undefined,
  };
  const env: Record<string, string> = {};

  forEachSectionAssignment(target, (key, val, line) => {
    const keyPath = splitTomlKeyPath(key);
    if (keyPath === null) return;
    const [first] = keyPath;
    if (first === "env") {
      if (keyPath.length === 1) {
        parseTomlInlineEnvTable(val, env, line);
        return;
      }
      if (keyPath.length > 2) {
        throw tomlValueError(
          { field: `${CAUSORYN_TABLE}.${keyPath.map(formatTomlKey).join(".")}`, line },
          `is not supported (env keys take one level: env.KEY or the [${CAUSORYN_ENV_TABLE}] table)`,
        );
      }
      const envKey = keyPath[1] as string;
      setEnvEntry(env, envKey, parseTomlEnvValue(val, { field: envField(envKey), line }));
      return;
    }
    if (keyPath.length !== 1) return;
    if (first === "command") {
      found.command = unescapeTomlString(val, { field: `${CAUSORYN_TABLE}.command`, line });
    } else if (first === "args") {
      found.args = parseTomlStringArray(val, { field: `${CAUSORYN_TABLE}.args`, line });
    } else if (first === "startup_timeout_sec") {
      found.startupTimeoutSec = parseTomlNumber(val);
      found.startupTimeoutSecRaw = val;
    }
  });

  const envSection = parsed.sections.find((s) => s.header === CAUSORYN_ENV_TABLE);
  if (envSection !== undefined) {
    forEachSectionAssignment(envSection, (key, val, line) => {
      const envKey = parseTomlSimpleKey(key, `[${CAUSORYN_ENV_TABLE}]`, line);
      setEnvEntry(env, envKey, parseTomlEnvValue(val, { field: envField(envKey), line }));
    });
  }

  if (found.command === null) {
    return null;
  }
  return {
    command: found.command,
    args: found.args,
    startupTimeoutSec: found.startupTimeoutSec,
    ...(found.startupTimeoutSecRaw !== undefined
      ? { startupTimeoutSecRaw: found.startupTimeoutSecRaw }
      : {}),
    env,
  };
}
