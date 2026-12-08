/**
 * The service providers of a PHP file, read for the step that joins the files of a request (`provider-runs.ts`): whether a statement that loads a routes file in a method of a class
 * runs depends on the class (is it registered? does it extend `RouteServiceProvider`?) and on the method (does `loadRoutes` call it?), none of which one statement shows.
 * - a class is a provider that runs when `bootstrap/providers.php`, `withProviders([...])` of `bootstrap/app.php` or the `providers` of `config/app.php` list it (laravel/framework 12 and 13,
 *   `RegisterProviders::mergeAdditionalProviders`, `ApplicationBuilder::withProviders`); the lists are read here (`readRegistrations`, `registrationOf`);
 * - `RouteServiceProvider::register()` makes `loadRoutes()` run after every provider has booted; `loadRoutes()` runs the closure that `$this->routes(...)` set, or else `map()` (never a
 *   method of another name), so a class keeps the number of its `routes()` calls, what its `register()` does, and what its `map()` calls.
 */
import { codeChild, codeChildCount } from "../extras.js";
import { boundedName, boundedQualifiedName } from "../names.js";
import type { TreeCursorLike, TreeNodeLike } from "../types.js";
import { resolveWritten } from "./attributes.js";
import type { MapFacts, ProviderClassFacts, Registration } from "./route-facts.js";
import { classConstant, methodName, namedArgument } from "./route-args.js";
import { warn, type ClassFrame, type PhpState } from "./state.js";
import { compact, lastSegment, literalString, stripLeading } from "./syntax.js";

/** Most statements of `map()` that are read, most nodes of `register()` that are searched, most names of a list that registers providers. */
const MAX_MAP_STATEMENTS = 64;
const MAX_REGISTER_NODES = 600;
const MAX_LISTED = 512;

/** A provider list file: `bootstrap/providers.php` and `config/app.php` (the project root is the directory above `bootstrap` or `config`). */
const PROVIDERS_FILE = /(?:^|\/)bootstrap\/providers\.php$/u;
const CONFIG_FILE = /(?:^|\/)config\/app\.php$/u;

/** The facts of the class the walk is in, made when the first fact of it is noted. `undefined` outside a named class. */
export function providerFactsOf(state: PhpState, frame: ClassFrame | undefined): ProviderClassFacts | undefined {
  if (frame === undefined || frame.kind !== "class") return undefined;
  const known = state.providerClasses.get(frame.qualifiedName);
  if (known !== undefined) return known;
  const parent = frame.parentWritten === undefined ? undefined : boundedQualifiedName(stripLeading(resolveWritten(state, frame.parentWritten).qualified));
  const made: ProviderClassFacts = { name: boundedQualifiedName(frame.qualifiedName), parent, routesCalls: 0, register: "absent", map: undefined };
  state.providerClasses.set(frame.qualifiedName, made);
  return made;
}

/** Called for a class the walk enters: a class whose parent is named like a provider keeps its facts, so that a chain of providers can be followed from the class that is registered. */
export function noteProviderClass(state: PhpState, frame: ClassFrame): void {
  if (frame.parentWritten !== undefined && lastSegment(compact(frame.parentWritten)).toLowerCase().endsWith("provider")) providerFactsOf(state, frame);
}

/** True for a call `parent::register(...)`. */
function isParentRegister(node: TreeNodeLike): boolean {
  if (node.type !== "scoped_call_expression") return false;
  const scope = node.childForFieldName("scope");
  const name = node.childForFieldName("name");
  return scope !== null && name !== null && compact(scope.text).toLowerCase() === "parent" && name.text.toLowerCase() === "register";
}

/** True when the nodes below `body` (at most `MAX_REGISTER_NODES` of them) hold a call of `parent::register()`; a body that is longer than the search counts as one that has it. */
function callsParentRegister(body: TreeNodeLike): boolean {
  const stack: TreeNodeLike[] = [body];
  let seen = 0;
  while (stack.length > 0) {
    const node = stack.pop() as TreeNodeLike;
    seen += 1;
    if (seen > MAX_REGISTER_NODES) return true;
    if (isParentRegister(node)) return true;
    for (let at = 0; at < node.namedChildCount; at += 1) {
      const child = node.namedChild(at);
      if (child !== null) stack.push(child);
    }
  }
  return false;
}

/** True when the expression is a call chain that starts at the `Route` facade (`Route::prefix('a')->group(...)`). */
function startsAtRoute(expression: TreeNodeLike): boolean {
  let current: TreeNodeLike | null = expression;
  for (let hops = 0; current !== null && hops < 40; hops += 1) {
    if (current.type === "scoped_call_expression") {
      const scope = current.childForFieldName("scope");
      return scope !== null && lastSegment(compact(scope.text)).toLowerCase() === "route";
    }
    if (current.type !== "member_call_expression") return false;
    current = current.childForFieldName("object");
  }
  return false;
}

/**
 * What `map()` does: the methods it calls as statements (`$this->mapApiRoutes();`), in order. A statement that is a chain from the `Route` facade is a load that the walk records; any other
 * statement may call a method the reader does not follow, so the body is `opaque`.
 */
export function readMap(body: TreeNodeLike | null): MapFacts {
  const calls: { name: string; line: number }[] = [];
  if (body === null || body.type !== "compound_statement") return { calls, opaque: true };
  const count = codeChildCount(body);
  if (count > MAX_MAP_STATEMENTS) return { calls, opaque: true };
  let opaque = false;
  for (let at = 0; at < count; at += 1) {
    const statement = codeChild(body, at);
    const expression = statement !== null && statement.type === "expression_statement" ? codeChild(statement, 0) : null;
    if (expression === null) {
      opaque = true;
      continue;
    }
    const target = expression.type === "member_call_expression" ? methodName(expression) : undefined;
    const object = expression.type === "member_call_expression" ? expression.childForFieldName("object") : null;
    if (target !== undefined && object !== null && object.text === "$this") {
      const written = expression.childForFieldName("name")?.text;
      if (written === undefined) opaque = true;
      else calls.push({ name: boundedName(written.toLowerCase()), line: expression.startPosition.row + 1 });
    } else if (!startsAtRoute(expression)) opaque = true;
  }
  return { calls, opaque };
}

/** Called for a method of a named class: keeps what the step needs of `register()` and `map()`. */
export function noteProviderMethod(state: PhpState, frame: ClassFrame | undefined, name: string, node: TreeNodeLike): void {
  const lower = name.toLowerCase();
  // A class that has no parent is no `RouteServiceProvider`: what `register()` and `map()` do is of no use to the step.
  if ((lower !== "register" && lower !== "map") || frame?.parentWritten === undefined) return;
  const facts = providerFactsOf(state, frame);
  if (facts === undefined) return;
  const body = node.childForFieldName("body");
  if (lower === "register") facts.register = body !== null && callsParentRegister(body) ? "calls-parent" : "replaces";
  else facts.map = readMap(body);
}

/** The classes of an array of provider names: `X::class` and string literals. Anything else makes the list incomplete. */
function namesOf(state: PhpState, list: TreeNodeLike): { classes: string[]; complete: boolean } {
  const classes: string[] = [];
  if (list.type !== "array_creation_expression") return { classes, complete: false };
  const count = codeChildCount(list);
  let complete = count <= MAX_LISTED;
  for (let at = 0; at < count && at < MAX_LISTED; at += 1) {
    const element = codeChild(list, at);
    const value = element !== null && element.type === "array_element_initializer" && codeChildCount(element) === 1 ? codeChild(element, 0) : null;
    const name = value === null ? undefined : (classConstant(state, value) ?? literalString(value));
    if (name === undefined || name === "") complete = false;
    else classes.push(boundedQualifiedName(stripLeading(name)));
  }
  return { classes, complete };
}

/** `withProviders([...], withBootstrapProviders: false)` of the chain that starts at `Application::configure`. */
export function readWithProviders(state: PhpState, call: TreeNodeLike): void {
  const list = namedArgument(call, "providers") ?? positionalFirst(call);
  const flag = namedArgument(call, "withBootstrapProviders") ?? positionalSecond(call);
  const read = list === undefined ? { classes: [], complete: true } : namesOf(state, list);
  const bootstrap = flag === undefined ? true : flag.type === "boolean" ? flag.text.toLowerCase() === "true" : undefined;
  state.registrations.push({ kind: "with-providers", classes: read.classes, complete: read.complete, bootstrap });
}

function positionalArgs(call: TreeNodeLike): TreeNodeLike[] {
  const list = call.childForFieldName("arguments");
  const found: TreeNodeLike[] = [];
  const count = list === null ? 0 : Math.min(codeChildCount(list), 4);
  for (let at = 0; list !== null && at < count; at += 1) {
    const item = codeChild(list, at);
    if (item === null || item.type !== "argument" || item.childForFieldName("name") !== null) continue;
    const value = codeChild(item, 0);
    if (value !== null) found.push(value);
  }
  return found;
}
const positionalFirst = (call: TreeNodeLike): TreeNodeLike | undefined => positionalArgs(call)[0];
const positionalSecond = (call: TreeNodeLike): TreeNodeLike | undefined => positionalArgs(call)[1];

/** The `providers` value of a returned config array: a list, or `ServiceProvider::defaultProviders()->merge([...])->toArray()` (the framework's own providers are not the app's). */
function configProviders(state: PhpState, value: TreeNodeLike): Registration {
  if (value.type === "array_creation_expression") return { kind: "config", ...namesOf(state, value) };
  const merged: string[] = [];
  let complete = false;
  let current: TreeNodeLike | null = value;
  for (let hops = 0; current !== null && hops < 8; hops += 1) {
    if (current.type === "scoped_call_expression") {
      complete = current.childForFieldName("name")?.text.toLowerCase() === "defaultproviders";
      break;
    }
    if (current.type !== "member_call_expression") break;
    const name = methodName(current);
    if (name === "merge") {
      const arg = positionalFirst(current);
      const read = arg === undefined ? { classes: [], complete: false } : namesOf(state, arg);
      merged.push(...read.classes);
      if (!read.complete) return { kind: "config", classes: merged, complete: false };
    } else if (name !== "toarray" && name !== "all") return { kind: "config", classes: merged, complete: false };
    current = current.childForFieldName("object");
  }
  return { kind: "config", classes: merged, complete };
}

/** Called for a `return` at the top of a file: `bootstrap/providers.php` returns the list, `config/app.php` an array with a `providers` key. */
export function readRegistrations(state: PhpState, cursor: TreeCursorLike, depth: number): void {
  if (state.kinds[depth - 1] !== "program") return;
  const providersFile = PROVIDERS_FILE.test(state.file.path);
  if (!providersFile && !CONFIG_FILE.test(state.file.path)) return;
  const value = codeChild(cursor.currentNode, 0);
  if (value === null) return;
  if (providersFile) {
    state.registrations.push({ kind: "providers-file", ...namesOf(state, value) });
    return;
  }
  if (value.type !== "array_creation_expression") return;
  const count = Math.min(codeChildCount(value), MAX_LISTED);
  for (let at = 0; at < count; at += 1) {
    const element = codeChild(value, at);
    if (element === null || element.type !== "array_element_initializer" || codeChildCount(element) !== 2) continue;
    if (literalString(codeChild(element, 0)) !== "providers") continue;
    const entry = codeChild(element, 1);
    if (entry !== null) state.registrations.push(configProviders(state, entry));
  }
}

/** Called for `$this->routes(...)` in a class: counts it, and says so when it is not in a named class. */
export function noteRoutesCall(state: PhpState, frame: ClassFrame | undefined, line: number): boolean {
  const facts = providerFactsOf(state, frame);
  if (facts === undefined) {
    warn(state, `line ${String(line)}: a routes() call that is not in a class was not read`);
    return false;
  }
  facts.routesCalls += 1;
  return true;
}
