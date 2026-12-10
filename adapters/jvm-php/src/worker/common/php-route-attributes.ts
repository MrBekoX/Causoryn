/**
 * A Symfony route written with an attribute class of the request that extends `Route`: `#[ApiRoute('/things')]` where `class ApiRoute extends Route` is declared in another file. The
 * attribute loader reads every attribute of a method that is an instance of `Route` (`getAttributes(Route::class, ReflectionAttribute::IS_INSTANCEOF)`, symfony/routing 6.4, 7.4 and 8.2)
 * and creates it with `newInstance()`, so the arguments of the route are what the constructor of the class passes up to `Route::__construct`.
 *
 * What is read, and nothing else (anything more is "not read", never a guess):
 * - the class is a class of the request, bound to exactly one declaration, whose parents are classes of the request up to a class that extends `Route` of Symfony (the attribute class or,
 *   in 6.4 and 7, the old `Annotation\Route`), and every link on the way is proven (`php-levels.ts`);
 * - the class is declared with `#[Attribute]`, whose flags allow a method (PHP does not inherit the attribute: `newInstance()` of a class without it throws);
 * - each constructor on the way passes its arguments up with one `parent::__construct(...)` call that is the whole of its body (its parameters, strings joined with `.`, lists of
 *   strings and string literals only); a class without a constructor of its own passes the arguments it is given unchanged.
 * The values the route needs of the arguments are its path, its `methods` and the presence of `env`, as the reader of one file takes them (`php/symfony.ts`).
 *
 * Work: one resolution of a name, the chain of the class (at most `MAX_HERITAGE_HOPS` classes) and the arguments (each list bounded by the reader); the answer is kept for the usage.
 */
import { MAX_HERITAGE_HOPS } from "../limits.js";
import type { ArgExpr, AttributeUsage, ConstructorForward, PathValue, RouteTemplate, SymbolDecl, VerbList, WrittenArg } from "../types.js";
import type { Hierarchy } from "./hierarchy.js";
import { clausesSure, typeSure } from "./php-levels.js";
import { NO_VERBS, UNKNOWN_VERBS } from "./symfony-paths.js";
import type { SymbolEntry, SymbolIndex } from "./symbols.js";

const ROUTE_ATTRIBUTE = "symfony\\component\\routing\\attribute\\route";
const ANNOTATION_ROUTE = "symfony\\component\\routing\\annotation\\route";
/** The bit of `Attribute::TARGET_METHOD`. */
const TARGET_METHOD = 4;
/** Positional arguments of `Route::__construct` before `methods`: path, name, requirements, options, defaults, host. */
const POSITIONAL_BEFORE_METHODS = 6;

/** What a usage of an attribute is: not a route at all, a route, or one that the request shows but this step does not read (with the reason, for a warning). */
export type UsageResult = { readonly kind: "none" } | { readonly kind: "route"; readonly template: RouteTemplate } | { readonly kind: "unread"; readonly reason: string };

const NONE: UsageResult = { kind: "none" };

function unread(reason: string): UsageResult {
  return { kind: "unread", reason };
}

/** Which Symfony class a list of ancestor names holds: the attribute `Route`, the old `Annotation\Route`, or neither. */
function routeClassIn(names: readonly string[]): "attribute" | "annotation" | undefined {
  const folded = names.map((name) => (name.startsWith("\\") ? name.slice(1) : name).toLowerCase());
  if (folded.includes(ROUTE_ATTRIBUTE)) return "attribute";
  return folded.includes(ANNOTATION_ROUTE) ? "annotation" : undefined;
}

const UNKNOWN: ArgExpr = { kind: "unknown" };

/** The expression with the parameters replaced by the values they are bound to; a concatenation is a string only when every part is. */
function substitute(expr: ArgExpr, env: ReadonlyMap<string, ArgExpr>): ArgExpr {
  switch (expr.kind) {
    case "param":
      return env.get(expr.name) ?? UNKNOWN;
    case "concat": {
      const parts = expr.parts.map((part) => substitute(part, env));
      return parts.every((part) => part.kind === "text") ? { kind: "text", text: parts.map((part) => (part as { text: string }).text).join("") } : UNKNOWN;
    }
    case "list":
      return { kind: "list", items: expr.items.map((item) => substitute(item, env)) };
    default:
      return expr;
  }
}

/** The values the parameters of a constructor take for the arguments it is given: by position, by name, then by default; a parameter with no value is unknown. */
function bindParams(forward: ConstructorForward, args: readonly WrittenArg[]): Map<string, ArgExpr> {
  const env = new Map<string, ArgExpr>();
  let position = 0;
  for (const arg of args) {
    if (arg.label === undefined) {
      const param = forward.params[position];
      position += 1;
      if (param !== undefined && param.variadic !== true) env.set(param.name, arg.value);
    } else if (forward.params.some((param) => param.name === arg.label && param.variadic !== true)) {
      env.set(arg.label, arg.value);
    }
  }
  for (const param of forward.params) if (!env.has(param.name)) env.set(param.name, param.variadic === true ? UNKNOWN : (param.byDefault ?? UNKNOWN));
  return env;
}

function upper(text: string): string {
  return text.replace(/[a-z]/gu, (letter) => letter.toUpperCase());
}

/** The path of a route from its arguments: `path:` or the first argument without a label; `undefined` when it is not a string. */
function pathFrom(args: readonly WrittenArg[], cut: boolean): Exclude<PathValue, null> | undefined {
  const arg = args.find((candidate) => candidate.label === "path") ?? args.find((candidate) => candidate.label === undefined);
  if (arg === undefined) return cut ? undefined : { kind: "text", text: "" };
  return arg.value.kind === "text" ? { kind: "text", text: arg.value.text } : undefined;
}

/** The verbs of a route from its arguments, as the reader of one file takes them (`php/symfony.ts`). */
function verbsFrom(args: readonly WrittenArg[], cut: boolean): VerbList {
  const arg = args.find((candidate) => candidate.label === "methods");
  if (arg === undefined) {
    const positional = args.filter((candidate) => candidate.label === undefined).length;
    return cut || positional > POSITIONAL_BEFORE_METHODS ? UNKNOWN_VERBS : NO_VERBS;
  }
  const value = arg.value;
  if (value.kind === "text") return value.text === "" ? NO_VERBS : { verbs: [upper(value.text)], read: true };
  if (value.kind !== "list" || value.items.some((item) => item.kind !== "text")) return UNKNOWN_VERBS;
  return { verbs: [...new Set(value.items.map((item) => upper((item as { text: string }).text)))].sort(), read: true };
}

export class RouteAttributes {
  private readonly answers = new Map<string, UsageResult>();

  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
  ) {}

  /** What `usage`, written on `method` (a declaration of the request), is. */
  resolve(method: SymbolEntry, usage: AttributeUsage): UsageResult {
    const key = `${method.file.path}\u0000${method.symbol.qualifiedName}\u0000${String(usage.at)}`;
    const known = this.answers.get(key);
    if (known !== undefined) return known;
    const answer = this.read(method, usage);
    this.answers.set(key, answer);
    return answer;
  }

  private read(method: SymbolEntry, usage: AttributeUsage): UsageResult {
    const bound = this.index.resolveTypeName(method, usage.written, usage.at);
    if (bound.kind === "external") return NONE;
    const candidates = [bound.entry, ...bound.others];
    const extending = candidates.filter((candidate) => candidate.symbol.kind === "Class" && routeClassIn(this.hierarchy.externalAncestors(candidate)) !== undefined);
    if (extending.length === 0) return NONE;
    const name = bound.entry.symbol.qualifiedName;
    if (candidates.length > 1 || bound.open === true) return unread(`the attribute ${name} is not bound to exactly one class of the request`);
    if (bound.entry.symbol.isAbstract === true) return unread(`the attribute ${name} is an abstract class, which cannot be created as an attribute`);
    return this.readClass(bound.entry, usage);
  }

  private readClass(start: SymbolEntry, usage: AttributeUsage): UsageResult {
    const name = start.symbol.qualifiedName;
    const chain = [start, ...this.hierarchy.superclassesOf(start)];
    const top = chain[chain.length - 1] as SymbolEntry;
    const kind = routeClassIn(this.hierarchy.supertypesOf(top).external.map((external) => external.name));
    if (kind === undefined || chain.length > MAX_HERITAGE_HOPS || !chain.every((link) => this.linkSure(link, link === top))) {
      return unread(`the attribute ${name} extends Route, but the classes between it and Route are not all read`);
    }
    const flags = start.symbol.attributeFlags;
    if (flags === undefined || flags === null || (flags & TARGET_METHOD) === 0) return unread(`the attribute ${name} extends Route, but it is not declared as an attribute that a method may carry`);
    let args: readonly WrittenArg[] = usage.args;
    let cut = usage.cut;
    for (const link of chain) {
      const forward = this.constructorOf(link.symbol, link.file);
      if (forward === undefined) continue;
      if (forward === null || forward.call === null) return unread(`the constructor of ${link.symbol.qualifiedName} does not pass its arguments to Route in a form that is read`);
      const env = bindParams(forward, args);
      args = forward.call.map((arg) => ({ ...(arg.label === undefined ? {} : { label: arg.label }), value: substitute(arg.value, env) }));
      cut = false;
    }
    const path = pathFrom(args, cut);
    if (path === undefined) return unread(`the path of the route of ${name} is not a string that is read`);
    const template: RouteTemplate = {
      path,
      verbs: verbsFrom(args, cut),
      env: args.some((arg) => arg.label === "env"),
      classification: "verified",
      old: kind === "annotation",
      line: usage.line,
      endLine: usage.endLine,
    };
    return { kind: "route", template };
  }

  /** True when a class of the chain is the declaration the request shows and its link to the next class is proven (the top class is the one that names `Route`). */
  private linkSure(link: SymbolEntry, isTop: boolean): boolean {
    const supertypes = this.hierarchy.supertypesOf(link);
    if (!typeSure(link) || !clausesSure(supertypes)) return false;
    return isTop ? supertypes.parent === undefined : !supertypes.unknownParent;
  }

  /** The constructor of a class: its forward, `undefined` when it declares none, `null` when it declares one that was not read. */
  private constructorOf(symbol: SymbolDecl, file: SymbolEntry["file"]): ConstructorForward | null | undefined {
    this.index.budget.charge();
    const own = this.index.membersOf(symbol.qualifiedName, "__construct").filter((member) => member.file === file);
    if (own.length === 0) return undefined;
    const forward = own.length === 1 ? own[0]?.symbol.forward : undefined;
    return forward ?? null;
  }
}
