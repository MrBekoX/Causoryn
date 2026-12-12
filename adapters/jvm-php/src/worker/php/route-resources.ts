/**
 * Resource routes: `Route::resource('photos', PhotoController::class)`, `apiResource`, `resources([...])` and `apiResources([...])`, with `only` / `except` / `shallow`, nested names
 * (`photos.comments`) and the group prefix around them. What `ResourceRegistrar` registers for a name:
 *
 * | action  | verb      | uri                           |
 * | index   | GET       | `name`                        |
 * | create  | GET       | `name/create`                 |
 * | store   | POST      | `name`                        |
 * | show    | GET       | `name/{singular}`             |
 * | edit    | GET       | `name/{singular}/edit`        |
 * | update  | PUT PATCH | `name/{singular}`             |
 * | destroy | DELETE    | `name/{singular}`             |
 *
 * `apiResource` starts from the actions without `create` and `edit`; `only` replaces the list of actions (`apiResource(...)->only(['create'])` registers `create`), `except` takes
 * actions away. A nested name registers each parent as `parent/{singular}` in front, and `shallow` drops that prefix from the actions that have a `{singular}` of their own. The
 * singular form is the one `Str::singular` gives (`inflector.ts`), with `-` changed to `_`. A modifier that changes a path (`parameters`, `scoped` with a map, translations of
 * the verbs) is not read: the resource is not emitted. The names are the ones the oracle lists, so a name of another shape (capitals, a `/`) is not read either.
 */
import { codeChild, codeChildCount } from "../extras.js";
import type { TreeNodeLike } from "../types.js";
import { singular } from "./inflector.js";
import { argument, classConstant, methodName, positionalArguments, stringList } from "./route-args.js";
import { isNeutralResourceCall } from "./route-chain.js";
import type { PhpState } from "./state.js";
import { literalString } from "./syntax.js";

/** One route of a resource: the verb, the uri without the group prefix (no leading slash), and the controller action. */
export interface ResourceRoute {
  readonly verb: string;
  readonly uri: string;
  readonly controller: string;
  readonly action: string;
}

const ALL_ACTIONS: readonly string[] = ["index", "create", "store", "show", "edit", "update", "destroy"];
const API_ACTIONS: readonly string[] = ["index", "show", "store", "update", "destroy"];
const NAME = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/u;

interface ResourceOptions {
  only: readonly string[] | undefined;
  except: readonly string[] | undefined;
  shallow: boolean;
}

/** The parameter of a resource name: `Str::singular`, then `-` as `_` (`ResourceRegistrar::getResourceWildcard`). */
function wildcard(segment: string): string {
  return singular(segment).replace(/-/gu, "_");
}

function routesOf(name: string, controller: string, actions: readonly string[], shallow: boolean): ResourceRoute[] | undefined {
  if (!NAME.test(name)) return undefined;
  const segments = name.split(".");
  const last = segments[segments.length - 1] as string;
  const parents = segments.slice(0, -1).map((segment) => `${segment}/{${wildcard(segment)}}`);
  const nested = [...parents, last].join("/");
  const single = `{${wildcard(last)}}`;
  const own = shallow && parents.length > 0 ? last : nested;
  const table: Record<string, ReadonlyArray<readonly [string, string]>> = {
    index: [["GET", nested]],
    create: [["GET", `${nested}/create`]],
    store: [["POST", nested]],
    show: [["GET", `${own}/${single}`]],
    edit: [["GET", `${own}/${single}/edit`]],
    update: [
      ["PATCH", `${own}/${single}`],
      ["PUT", `${own}/${single}`],
    ],
    destroy: [["DELETE", `${own}/${single}`]],
  };
  const found: ResourceRoute[] = [];
  for (const action of ALL_ACTIONS) {
    if (!actions.includes(action)) continue;
    for (const [verb, uri] of table[action] ?? []) found.push({ verb, uri, controller, action });
  }
  return found;
}

/** The list of actions that `only` and `except` leave of `base`, in the order of the registrar (an `only` is intersected with every action, `except` is taken away). */
function selected(base: readonly string[], options: ResourceOptions): string[] {
  const kept = options.only === undefined ? base : ALL_ACTIONS.filter((action) => options.only?.includes(action) === true);
  return ALL_ACTIONS.filter((action) => kept.includes(action) && options.except?.includes(action) !== true);
}

/** The action names of `->only('a', 'b')` or `->only(['a', 'b'])`. */
function actionNames(call: TreeNodeLike): string[] | undefined {
  const args = positionalArguments(call);
  if (args === undefined || args.length === 0) return undefined;
  if (args.length === 1) return stringList(args[0] ?? null);
  const names: string[] = [];
  for (const item of args) {
    const value = literalString(item);
    if (value === undefined) return undefined;
    names.push(value);
  }
  return names;
}

function readCalls(calls: readonly TreeNodeLike[], options: ResourceOptions): boolean {
  for (const call of calls) {
    const name = methodName(call);
    if (name === "only" || name === "except") {
      const names = actionNames(call);
      if (names === undefined) return false;
      if (name === "only") options.only = names;
      else options.except = names;
    } else if (name === "shallow") {
      const value = argument(call, 0);
      if (value !== null && (value.type !== "boolean" || value.text.toLowerCase() !== "true")) return false;
      options.shallow = true;
    } else if (name === "scoped") {
      // `->scoped()` with no arguments enables implicit scoped bindings without altering URIs; `->scoped([...])` changes route keys and is not emitted.
      const args = positionalArguments(call);
      if (args === undefined || args.length > 0) return false;
    } else if (!isNeutralResourceCall(name)) return false;
  }
  return true;
}

/** The options array of `resource($name, $controller, $options)`: the keys `only`, `except` and `shallow`; a key that changes a path is not read. */
function readOptionsArray(node: TreeNodeLike | null, options: ResourceOptions): boolean {
  if (node === null) return true;
  if (node.type !== "array_creation_expression") return false;
  const count = codeChildCount(node);
  for (let at = 0; at < count; at += 1) {
    const element = codeChild(node, at);
    if (element === null || element.type !== "array_element_initializer" || codeChildCount(element) !== 2) return false;
    const key = literalString(codeChild(element, 0));
    const value = codeChild(element, 1);
    if (key === "only" || key === "except") {
      const names = stringList(value);
      if (names === undefined) return false;
      if (key === "only") options.only = names;
      else options.except = names;
    } else if (key === "shallow") {
      if (value === null || value.type !== "boolean") return false;
      options.shallow = value.text.toLowerCase() === "true";
    } else if (key !== "names" && key !== "middleware" && key !== "where" && key !== "missing") return false;
  }
  return true;
}

/** `resources(['photos' => PhotoController::class, ...])`: the pairs, or `undefined` when one of them is not a literal name and a class. */
function pairsOf(state: PhpState, node: TreeNodeLike | null): Array<readonly [string, string]> | undefined {
  if (node === null || node.type !== "array_creation_expression") return undefined;
  const count = codeChildCount(node);
  const pairs: Array<readonly [string, string]> = [];
  for (let at = 0; at < count; at += 1) {
    const element = codeChild(node, at);
    if (element === null || element.type !== "array_element_initializer" || codeChildCount(element) !== 2) return undefined;
    const name = literalString(codeChild(element, 0));
    const controller = classConstant(state, codeChild(element, 1));
    if (name === undefined || controller === undefined) return undefined;
    pairs.push([name, controller]);
  }
  return pairs;
}

/**
 * The routes of a resource call (`resource`, `apiresource`, `resources`, `apiresources`), or `undefined` when the call is not read: a name or controller that is not a literal, a
 * modifier that is not understood, or an option that changes a path.
 */
export function resourceRoutes(state: PhpState, terminal: TreeNodeLike, name: string, above: readonly TreeNodeLike[]): ResourceRoute[] | undefined {
  const options: ResourceOptions = { only: undefined, except: undefined, shallow: false };
  const api = name === "apiresource" || name === "apiresources";
  const many = name === "resources" || name === "apiresources";
  if (!readCalls(above, options)) return undefined;
  const args = positionalArguments(terminal);
  if (args === undefined) return undefined;
  const pairs = many ? pairsOf(state, args[0] ?? null) : undefined;
  const controller = many ? undefined : classConstant(state, args[1] ?? null);
  const named = literalString(args[0] ?? null);
  const optionsArgument = args[many ? 1 : 2] ?? null;
  if (!readOptionsArray(optionsArgument, options)) return undefined;
  const jobs = many ? pairs : named !== undefined && controller !== undefined ? [[named, controller] as const] : undefined;
  if (jobs === undefined) return undefined;
  const actions = selected(api ? API_ACTIONS : ALL_ACTIONS, options);
  const found: ResourceRoute[] = [];
  for (const [resource, owner] of jobs) {
    const routes = routesOf(resource, owner, actions, options.shallow);
    if (routes === undefined) return undefined;
    found.push(...routes);
  }
  return found;
}
