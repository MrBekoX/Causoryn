/**
 * The map of which file loads which, and the files it leaves conditional (the rule is written in the header of `includes.ts`). The reader keeps the include sites of every file with the place of
 * each (`IncludeSite`) and the constants the file defines (`ConstantDefinition`); this step runs once every file is read.
 *
 * A request holds more than one program: the files that no include site may load are entry points, and PHP runs each of them alone (a plugin's main file, an `uninstall.php`, a command file, a
 * page of the application). A file is sure only when every entry point that may reach it reaches it through sites that always run, from files that are themselves sure in that program (a second
 * copy of the file would be a fatal error there). A file that some entry point reaches only through a site that may not run, or that a site names and no entry point reaches (a cycle), is
 * conditional. The files of a `tests` or `test` directory are programs of their own (PHPUnit includes them, not the application): their sites and constants are not read, so the application is
 * decided by its own files alone.
 *
 * What a site names:
 * - a path that starts at a place PHP knows (`__DIR__`, `__FILE__`, `plugin_dir_path( __FILE__ )`, a constant that is resolved) names one file: an exact site. It may make the file sure;
 * - any other path names the files that end like its literal end (a path that starts with a literal, a variable, `DIRECTORY_SEPARATOR`, a constant that is not resolved, an exact path that is not a
 *   file of the request): the files whose path is that end or ends with it after a `/`. A site of this kind may only cap, never make a file sure. It caps when it may not run (its place is
 *   conditional, or the file it is in is not sure, or a constant it uses is not resolved); a site that always runs in a sure file names nothing (a dynamic include is how most plugins load their
 *   classes, and capping every file for it costs more than it protects: measured in the report of the round).
 * The set of conditional files and the sites that cap depend on each other, so the walk is repeated until the set stops growing; past `MAX_ROUNDS` rounds, or `MAX_STEPS` steps, every file is
 * conditional and the request says so in a warning.
 *
 * A constant is resolved when the request defines it once, outside any condition, in a file that is not conditional, with a path the reader knows (or another resolved constant and a literal), and in the
 * same file the definition comes before the use. A constant that the request defines and that is not resolved makes every site that uses it a conditional site with its literal end: its value
 * depends on which copy of the library defined it first. A constant that the request does not define (`ABSPATH`) is left as it was: the site keeps its own place.
 */
import type { OutlineFile } from "../types.js";
import { includePathOf } from "./imports.js";
import type { ConstantDefinition, IncludeSite, PhpRouteFacts } from "./route-facts.js";
import { isTestSupportFile } from "./tests.js";

/** Most rounds of the walk; the sets of nearly every request settle in two or three. */
const MAX_ROUNDS = 8;

/** Most steps the walks and the matches of literal ends may cost together; past it, every file is conditional. */
const MAX_STEPS = 2_000_000;

/** Longest chain of constants defined by one another that is followed. */
const MAX_CONSTANT_CHAIN = 8;

/** The path that the literal end of an include expression asks for, without a leading `./`, `../` or `/`; `undefined` when it names no file (an end that is only an extension or a separator). */
export function tailPath(tail: string): string | undefined {
  if (tail.includes("\\")) return undefined;
  const parts: string[] = [];
  for (const part of tail.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "." && part !== "") parts.push(part);
  }
  const name = parts[parts.length - 1];
  return name === undefined || name.replace(/\.[^.]*$/u, "") === "" ? undefined : parts.join("/");
}

/** One include site with the file it is in. */
interface Site extends IncludeSite {
  readonly from: number;
}

/** What the walk of one round found. */
interface Round {
  /** The files conditional so far, each of which is in an earlier round or in this one. */
  readonly bad: ReadonlySet<number>;
  readonly cut: boolean;
}

/** The result of the map: the files loaded conditionally, and whether the walk gave up (then every file is). */
export interface IncludeMap {
  readonly conditional: ReadonlySet<number>;
  readonly cut: boolean;
}

/**
 * The files of the request that are loaded conditionally, by the index of the outline. Time: the rounds are at most `MAX_ROUNDS`; one round reads every site once and walks the files that
 * each entry point with an include reaches, at most `MAX_STEPS` steps over all rounds; the match of a literal end costs the files of one name, once for each distinct end.
 */
export function conditionalFiles(outlines: readonly OutlineFile[], facts: readonly (PhpRouteFacts | undefined)[]): IncludeMap {
  const count = outlines.length;
  const everything = (): IncludeMap => ({ conditional: new Set(outlines.map((_outline, at) => at)), cut: true });
  const indexOf = new Map(outlines.map((outline, at) => [outline.path, at] as const));
  const sites: Site[] = [];
  const definitions = new Map<string, { readonly file: number; readonly definition: ConstantDefinition }[]>();
  let constantsCut = false;
  for (let file = 0; file < count; file += 1) {
    const entry = facts[file];
    // A file of a `tests` directory is a program of its own: its sites and constants say nothing about how the application loads its files.
    if (entry === undefined || isTestSupportFile((outlines[file] as OutlineFile).path)) continue;
    // Sites that were not read may load any file: no file is known to be an entry point.
    if (entry.includesCut === true) return everything();
    constantsCut ||= entry.constantsCut === true;
    for (const site of entry.includes ?? []) sites.push({ ...site, from: file });
    for (const definition of entry.constants ?? []) {
      const known = definitions.get(definition.name);
      if (known === undefined) definitions.set(definition.name, [{ file, definition }]);
      else known.push({ file, definition });
    }
  }
  let steps = 0;
  const byName = new Map<string, number[]>();
  const matches = new Map<string, readonly number[]>();
  /** The files whose path is the literal end or ends with it after a `/` (see `tailPath`). */
  const filesEndingWith = (tail: string): readonly number[] => {
    const wanted = tailPath(tail);
    if (wanted === undefined) return [];
    const known = matches.get(wanted);
    if (known !== undefined) return known;
    if (byName.size === 0) {
      outlines.forEach((outline, at) => {
        const name = outline.path.slice(outline.path.lastIndexOf("/") + 1);
        byName.set(name, [...(byName.get(name) ?? []), at]);
      });
    }
    const candidates = byName.get(wanted.slice(wanted.lastIndexOf("/") + 1)) ?? [];
    steps += candidates.length + 1;
    const found = candidates.filter((at) => {
      const file = (outlines[at] as OutlineFile).path;
      return file === wanted || file.endsWith(`/${wanted}`);
    });
    matches.set(wanted, found);
    return found;
  };

  const round = (before: ReadonlySet<number>): Round => {
    /** The path a constant stands for, when the request defines it once in a file that is surely loaded, before the use. */
    const resolve = (name: string, file: number, line: number, depth: number): string | undefined => {
      if (constantsCut || depth > MAX_CONSTANT_CHAIN) return undefined;
      const found = definitions.get(name);
      if (found === undefined || found.length !== 1) return undefined;
      const { file: at, definition } = found[0] as { readonly file: number; readonly definition: ConstantDefinition };
      if (definition.conditional || before.has(at) || (at === file && definition.line > line)) return undefined;
      if (definition.value !== undefined) return definition.value;
      if (definition.via === undefined) return undefined;
      const inner = resolve(definition.via.name, at, definition.line, depth + 1);
      return inner === undefined ? undefined : inner + definition.via.tail;
    };
    const defined = (name: string): boolean => constantsCut || definitions.has(name);
    const exact: { to: number; always: boolean }[][] = outlines.map(() => []);
    const named: boolean[] = outlines.map(() => false);
    for (const site of sites) {
      if (steps > MAX_STEPS) return { bad: before, cut: true };
      const { from } = site;
      let target = site.target;
      let forced = false;
      if (site.constant !== undefined) {
        const value = resolve(site.constant.name, from, site.line, 0);
        if (value !== undefined) target = includePathOf(value + site.constant.tail);
      }
      for (const name of [...(site.uses ?? []), ...(site.constant === undefined ? [] : [site.constant.name])]) {
        if (defined(name) && resolve(name, from, site.line, 0) === undefined) forced = true;
      }
      const to = target === undefined ? undefined : indexOf.get(target);
      if (to !== undefined) {
        if (to === from) continue;
        (exact[from] as { to: number; always: boolean }[]).push({ to, always: !site.conditional && !forced });
        named[to] = true;
        continue;
      }
      // The path names no file of the request exactly (not read, or not in the request): the files that end like its literal end may be the ones it loads.
      if (site.tail === undefined || !(site.conditional || forced || before.has(from))) continue;
      const ending = filesEndingWith(site.tail);
      steps += ending.length;
      for (const at of ending) {
        if (at === from) continue;
        (exact[from] as { to: number; always: boolean }[]).push({ to: at, always: false });
        named[at] = true;
      }
    }
    const bad = new Set(before);
    const reached: boolean[] = outlines.map(() => false);
    const stamps = new Int32Array(count);
    const sureStamps = new Int32Array(count);
    let stamp = 0;
    for (let entry = 0; entry < count; entry += 1) {
      if (named[entry] === true) continue;
      reached[entry] = true;
      if ((exact[entry] as unknown[]).length === 0) continue;
      stamp += 1;
      const queue = [entry];
      stamps[entry] = stamp;
      for (let at = 0; at < queue.length; at += 1) {
        for (const edge of exact[queue[at] as number] as { to: number }[]) {
          steps += 1;
          if (stamps[edge.to] === stamp) continue;
          stamps[edge.to] = stamp;
          queue.push(edge.to);
        }
      }
      // The files the entry point reaches through sites that always run, from files that it reaches the same way.
      const sure = [entry];
      sureStamps[entry] = stamp;
      for (let at = 0; at < sure.length; at += 1) {
        for (const edge of exact[sure[at] as number] as { to: number; always: boolean }[]) {
          steps += 1;
          if (!edge.always || sureStamps[edge.to] === stamp) continue;
          sureStamps[edge.to] = stamp;
          sure.push(edge.to);
        }
      }
      for (const file of queue) {
        reached[file] = true;
        if (sureStamps[file] !== stamp) bad.add(file);
      }
      if (steps > MAX_STEPS) return { bad, cut: true };
    }
    // A file that a site names and no entry point reaches (a cycle of files) is loaded by no program that starts at an entry point.
    named.forEach((isNamed, file) => {
      if (isNamed && !reached[file]) bad.add(file);
    });
    return { bad, cut: steps > MAX_STEPS };
  };

  let bad: ReadonlySet<number> = new Set();
  for (let rounds = 0; rounds < MAX_ROUNDS; rounds += 1) {
    const next = round(bad);
    if (next.cut) return everything();
    if (next.bad.size === bad.size) return { conditional: next.bad, cut: false };
    bad = next.bad;
  }
  return everything();
}

/** True when the outline is one of a request that has no include and no constant, which the step leaves as it is. */
export function hasNoMap(facts: readonly (PhpRouteFacts | undefined)[]): boolean {
  return facts.every((entry) => entry?.includes === undefined && entry?.constants === undefined && entry?.constantsCut === undefined);
}
