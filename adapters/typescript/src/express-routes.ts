import ts from "typescript";

import { lazySlot, type AnalysisContext, type SourceEntry } from "./analyzer-graph.js";
import {
  canonicalPath,
  HTTP_VERBS,
  isStaticRequireCall,
  ChosenChildren,
  unwrapAliasSymbol,
  walkPreOrder,
} from "./analyzer-primitives.js";
import { createdByOwner, enclosingFunctionOf, isConditionalSite } from "./conditional-site.js";
import { expressBindingOf, joinExpressPaths, unwrap } from "./express-bindings.js";
import { writtenSymbolsOf } from "./reassigned-callees.js";
import { markShadowedClaims, withoutUnprovenAllClaims } from "./express-claim-rules.js";
import { CallSiteIndex } from "./express-call-sites.js";
import { runsForBuiltClass } from "./dispatch-overrides.js";
import { builtClassOf, creationSharedAcrossClasses } from "./express-class-mounts.js";
import { readPath, readPaths } from "./express-paths.js";
import { hasComputedLoad, loadProvesNothing, loadSitesIndex, testsRequireMain } from "./module-load-sites.js";
import { TestFiles } from "./test-files.js";

export { joinExpressPaths, unwrap };

/**
 * Express routes. A route is registered by `<app|router>.<verb>(path, ...handlers)`; the path a request must use is the path
 * of the registration joined with the prefix of every `use(prefix, router)` that mounts the router on its way to the app
 * (Express 4 `lib/router/index.js` `use`/`process_params`, Express 5 `router` package: a mounted router strips the layer path
 * before it matches its own layers, so its routes answer under `prefix + path`). The request-wide model below finds the
 * Express applications and routers by symbol (a variable, a parameter, a property, an import or a `require`), reads the
 * mounts, and emits one Endpoint per proven full path:
 *
 * - a route of an application that nothing mounts, or of a router that is mounted through readable prefixes up to such an
 *   application, is `verified` at every full path (a router mounted twice has two paths);
 * - a route of a router with no readable mount, or whose receiver is only known by its Express type, is `heuristic` at its own path;
 * - the handler is the LAST handler of the registration (the earlier ones are middleware that run first);
 * - a path registered twice (the same verb and full path) is `heuristic` for every handler: the first one that answers wins;
 * - a literal path that an earlier route of the same router and verb also matches (`/:id` before `/me`) is `heuristic`: the first route that matches wins;
 * - a registration or a mount under a condition (`if`, `?:`, `&&`, `switch`, `catch`, or after an early `return`) is not proven: it gets no Endpoint (see `conditional-site.ts`);
 * - `all(path, ...)` gets Endpoints only when its full path is a literal that no other registration matches: it is usually middleware.
 */

interface ExpressInstance {
  readonly creation: ts.CallExpression;
  readonly kind: "app" | "router";
}

interface Mount {
  readonly parent: ExpressInstance;
  readonly child: ExpressInstance;
  /** The mount path, `""` for `use(router)`; `undefined` when the path is not a literal the worker can read. */
  readonly prefix: string | undefined;
  /** True when the `use(...)` call runs only under a condition. */
  readonly conditional: boolean;
  /** The class a mounted `new C(...).router` (or a `const c = new C()` variable's `.router`) is built from; undefined when the worker cannot tell which class built the mounted object. */
  readonly childClass: ts.ClassLikeDeclaration | undefined;
}

interface Registration {
  readonly entry: SourceEntry;
  readonly sourceFile: ts.SourceFile;
  readonly call: ts.CallExpression;
  readonly method: string;
  readonly routePath: string;
  /** The Express application or router the registration is on; undefined when only its Express type proves the receiver. */
  readonly instance: ExpressInstance | undefined;
  /** True for the registrations `all(...)` makes (one per method of the verb set). */
  readonly viaAll: boolean;
  /** True when the registering call runs only under a condition. */
  readonly conditional: boolean;
}

/** A route object (`app.route(path)`) of an Express application or router. */
export interface RouteRef {
  readonly instance: ExpressInstance | undefined;
  readonly pathArgument: ts.Expression;
}

interface Claim {
  readonly registration: Registration;
  readonly path: string;
  readonly proven: boolean;
  /** True when the registering call runs only under a condition: the claim competes with the others of its path, but it gets no Endpoint. */
  readonly conditional?: true;
  /** The earlier route of the same router and verb that matches this literal path too, when there is one. */
  shadowedBy?: Claim;
  /** A GET registration counted in the group of its HEAD route: a GET route answers HEAD requests (Route `_handles_method`), so it competes with a HEAD registration of the path. It gets no Endpoint of its own. */
  readonly implicit?: true;
}

export interface ExpressModel {
  readonly claims: ReadonlyMap<string, readonly Claim[]>;
  /** Every `<x>.<verb>(...)` call on an Express receiver (the generic route phase skips them). */
  readonly handledCalls: ReadonlySet<ts.CallExpression>;
  /** Registrations on a router that is mounted, but under a prefix the worker cannot read or under a condition: no Endpoint (any path would be a guess). */
  readonly unreadableMounts: readonly Registration[];
}

const MAX_DEPTH = 24;
const MAX_CALL_SITES = 32;
const MAX_PATHS = 64;

class ExpressAnalysis {
  private readonly checker: ts.TypeChecker;
  private readonly instances = new Map<ts.CallExpression, ExpressInstance | null>();
  private readonly bySymbol = new Map<ts.Symbol, ExpressInstance | null>();
  private readonly active = new Set<ts.Symbol | ts.Node>();
  private readonly tests: TestFiles;
  private readonly callSiteIndex: CallSiteIndex;

  constructor(private readonly context: AnalysisContext) {
    this.checker = context.checker;
    this.tests = new TestFiles(context);
    this.callSiteIndex = new CallSiteIndex(context, (specifier, from) => this.moduleEntry(specifier, from), (entry) => this.moduleValue(entry));
  }

  /** `express()` is an application, `express.Router()` and `Router()` are routers; the callee is an import or a `require` of "express". */
  private creationKind(call: ts.CallExpression): "app" | "router" | undefined {
    const callee = unwrap(call.expression);
    if (ts.isIdentifier(callee)) {
      const binding = expressBindingOf(this.checker.getSymbolAtLocation(callee));
      return binding === "default" ? "app" : binding === "Router" ? "router" : undefined;
    }
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "Router") {
      const owner = unwrap(callee.expression);
      if (ts.isIdentifier(owner)) return expressBindingOf(this.checker.getSymbolAtLocation(owner)) === "default" ? "router" : undefined;
      return isStaticRequireCall(owner)?.text === "express" ? "router" : undefined;
    }
    return isStaticRequireCall(callee)?.text === "express" ? "app" : undefined;
  }

  /** The expressions the program assigns to `symbol` (its initialisers and every assignment), each once. */
  private valuesOf(symbol: ts.Symbol): ts.Expression[] | undefined {
    const values: ts.Expression[] = [];
    const add = (value: ts.Expression | undefined): void => {
      if (value !== undefined && !values.includes(value)) values.push(value);
    };
    for (const declaration of symbol.getDeclarations() ?? []) {
      if (ts.isVariableDeclaration(declaration) || ts.isPropertyDeclaration(declaration) || ts.isPropertyAssignment(declaration)) add(declaration.initializer);
      else if (ts.isShorthandPropertyAssignment(declaration)) add(declaration.name);
      else if (ts.isExportAssignment(declaration)) add(declaration.expression);
      else if (ts.isBinaryExpression(declaration) && declaration.operatorToken.kind === ts.SyntaxKind.EqualsToken) add(declaration.right);
      else if (ts.isPropertyAccessExpression(declaration) && ts.isBinaryExpression(declaration.parent) && declaration.parent.left === declaration) add(declaration.parent.right);
      else if (ts.isBindingElement(declaration) || ts.isParameter(declaration)) return undefined;
    }
    for (const site of writtenSymbolsOf(this.context).writes.get(symbol) ?? []) {
      if (site.value === undefined) return undefined; // a compound or destructuring assignment: the value is not readable
      add(site.value);
    }
    return values;
  }

  /** The file a `require("...")` or an import specifier resolves to, when it is part of the analysis set. */
  private moduleEntry(specifier: string, from: ts.SourceFile): SourceEntry | undefined {
    const resolved = this.context.resolveModule(specifier, from.fileName);
    return resolved === undefined ? undefined : this.context.entries.get(canonicalPath(resolved.resolvedFileName));
  }

  /** The expression a module exports as a whole: `module.exports = X`, `export default X` or `export = X`. */
  private moduleValue(entry: SourceEntry): ts.Expression | undefined {
    const sourceFile = entry.sourceFile;
    if (sourceFile === undefined) return undefined;
    const found: ts.Expression[] = [];
    for (const statement of sourceFile.statements) {
      if (ts.isExportAssignment(statement)) found.push(statement.expression);
      else if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression) && statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const left = statement.expression.left;
        if (ts.isPropertyAccessExpression(left) && ts.isIdentifier(left.expression) && left.expression.text === "module" && left.name.text === "exports") found.push(statement.expression.right);
      }
    }
    return found.length === 1 ? found[0] : undefined;
  }

  /** True when `file` (a module with a registration or mount at its top level) is loaded only under a condition, or by nothing that proves it: see `loadSitesIndex`. A file that nothing of the set loads is an entry, unless the set loads modules by a computed specifier (then it may be loaded by that). */
  private moduleLoadedConditionally(file: ts.SourceFile, instance: ExpressInstance, path: Set<ts.Node>, depth: number): boolean {
    if (depth > MAX_DEPTH || path.has(file)) return true;
    const loads = loadSitesIndex(this.context).get(file);
    if (loads === undefined) return hasComputedLoad(this.context);
    if (loads.length > MAX_CALL_SITES) return true;
    // A module that tests `require.main === module` is written to be run: it is an entry even when a test (or a helper only tests load) also loads it (the tests, not the application, are then its only loaders).
    if (loads.every((load) => this.tests.isTestFile(load.getSourceFile()) || this.tests.loadedOnlyByTests(load.getSourceFile())) && testsRequireMain(file)) return hasComputedLoad(this.context);
    path.add(file);
    return !loads.some((load) => !this.tests.isTestFile(load.getSourceFile()) && !loadProvesNothing(this.context, load) && !this.siteConditional(load, instance, path, depth + 1));
  }

  /**
   * True when `site` (a registration or a mount on `instance`) runs only under a condition, or is not known to run at all. The
   * call itself must not be under a condition. When it sits in a function and `instance` is not created in that function (a
   * parameter, or an instance of the module that the function captures), the function must have at least one call site that is
   * itself reached unconditionally, followed the same way through the function that holds the call site. A function that nothing
   * calls, only conditional calls, a function passed as a value and a chain longer than the bounds are conditional.
   */
  reachedConditionally(site: ts.Node, instance: ExpressInstance | undefined): boolean {
    return this.siteConditional(site, instance, new Set<ts.Node>(), 0);
  }

  private siteConditional(site: ts.Node, instance: ExpressInstance | undefined, path: Set<ts.Node>, depth: number): boolean {
    if (isConditionalSite(site)) return true;
    // a registration, a call or a build in a test file, or in a module that only test files load (a test helper), runs when the test runs, not when the application starts
    if (this.tests.isTestFile(site.getSourceFile()) || this.tests.loadedOnlyByTests(site.getSourceFile())) return true;
    const owner = enclosingFunctionOf(site);
    if (owner === undefined) {
      // module level: it runs when the module is loaded; for an instance created in another module that needs a load that is not conditional
      return instance !== undefined && instance.creation.getSourceFile() !== site.getSourceFile() && this.moduleLoadedConditionally(site.getSourceFile(), instance, path, depth);
    }
    if (instance !== undefined && createdByOwner(instance.creation, owner)) return false;
    if (depth > MAX_DEPTH || path.has(owner)) return true;
    const sites = this.callSiteIndex.sitesOf(owner);
    if (sites.length === 0 || sites.length > MAX_CALL_SITES) return true;
    // `path` is a visited set, not a stack: a function seen before either closes a cycle or was already found not to be reached unconditionally (an unconditional one ends the search), so it counts as conditional.
    path.add(owner);
    const builds = this.callSiteIndex.buildsOf(owner);
    if (builds !== undefined && builds.every((build) => this.siteConditional(build, instance, new Set<ts.Node>(path), depth + 1))) return true;
    const dispatched = this.callSiteIndex.dispatchedCallsOf(owner);
    return !sites.some((caller) => !(dispatched?.has(caller) ?? false) && !this.siteConditional(caller, instance, path, depth + 1));
  }

  private instanceOfParameter(parameter: ts.ParameterDeclaration): ExpressInstance | undefined {
    const owner = parameter.parent;
    const index = owner.parameters.indexOf(parameter);
    if (index < 0 || !ts.isIdentifier(parameter.name)) return undefined;
    const sites = this.callSiteIndex.sitesOf(owner);
    if (sites.length === 0 || sites.length > MAX_CALL_SITES) return undefined;
    let found: ExpressInstance | undefined;
    for (const site of sites) {
      if (site.arguments.slice(0, index + 1).some(ts.isSpreadElement)) return undefined;
      const argument = site.arguments[index];
      const instance = argument === undefined ? undefined : this.instanceOf(argument);
      if (instance === undefined || (found !== undefined && found !== instance)) return undefined;
      found = instance;
    }
    return found;
  }

  private instanceOfSymbol(rawSymbol: ts.Symbol | undefined): ExpressInstance | undefined {
    if (rawSymbol === undefined) return undefined;
    const symbol = unwrapAliasSymbol(this.checker, rawSymbol) ?? rawSymbol;
    const known = this.bySymbol.get(symbol);
    if (known !== undefined) return known ?? undefined;
    if (this.active.has(symbol) || this.active.size > MAX_DEPTH) return undefined;
    this.active.add(symbol);
    let result: ExpressInstance | undefined;
    try {
      const declarations = symbol.getDeclarations() ?? [];
      const parameter = declarations.find(ts.isParameter);
      if (parameter !== undefined) {
        result = declarations.length === 1 ? this.instanceOfParameter(parameter) : undefined;
      } else {
        const values = this.valuesOf(symbol);
        if (values?.length === 1) result = this.instanceOf(values[0] as ts.Expression);
      }
    } finally {
      this.active.delete(symbol);
    }
    this.bySymbol.set(symbol, result ?? null);
    return result;
  }

  /** The Express application or router an expression stands for, when the worker can prove it by symbols. */
  instanceOf(expression: ts.Expression): ExpressInstance | undefined {
    const node = unwrap(expression);
    if (ts.isCallExpression(node)) {
      // `app.use(...)`, `app.get(path, ...)` (two arguments or more), `router.all(...)`, `app.set(k, v)` return the application or router itself (Express 4 `lib/application.js`, `lib/router/index.js`; Express 5 `lib/application.js`, router package), so a chained call is on the same receiver.
      const callee = unwrap(node.expression);
      if (ts.isPropertyAccessExpression(callee) && this.returnsReceiver(callee.name.text, node.arguments.length)) return this.instanceOf(callee.expression);
      const kind = this.creationKind(node);
      if (kind !== undefined) {
        let instance = this.instances.get(node);
        if (instance === undefined) {
          instance = { creation: node, kind };
          this.instances.set(node, instance);
        }
        return instance ?? undefined;
      }
      const specifier = isStaticRequireCall(node);
      if (specifier === undefined) return this.instanceReturnedBy(this.checker.getResolvedSignature(node)?.declaration);
      {
        const entry = this.moduleEntry(specifier.text, node.getSourceFile());
        const value = entry === undefined ? undefined : this.moduleValue(entry);
        if (value === undefined || this.active.has(value) || this.active.size > MAX_DEPTH) return undefined;
        this.active.add(value);
        try {
          return this.instanceOf(value);
        } finally {
          this.active.delete(value);
        }
      }
    }
    if (ts.isIdentifier(node)) return this.instanceOfSymbol(this.checker.getSymbolAtLocation(node));
    if (ts.isPropertyAccessExpression(node)) return this.instanceOfSymbol(this.checker.getSymbolAtLocation(node.name));
    return undefined;
  }

  /** The application or router a factory function returns: every `return` of its body (not of the functions nested in it) gives the same one. A call of the factory is that instance, whichever arguments it gets. */
  private instanceReturnedBy(declaration: ts.Declaration | undefined): ExpressInstance | undefined {
    if (declaration === undefined || !(ts.isFunctionDeclaration(declaration) || ts.isFunctionExpression(declaration) || ts.isArrowFunction(declaration))) return undefined;
    if (declaration.body === undefined || !this.context.entries.has(canonicalPath(declaration.getSourceFile().fileName))) return undefined;
    if (this.active.has(declaration) || this.active.size > MAX_DEPTH) return undefined;
    const returned: ts.Expression[] = [];
    let bareReturn = false;
    if (ts.isBlock(declaration.body)) {
      walkPreOrder<undefined>(declaration.body, undefined, (node) => {
        if (ts.isFunctionLike(node) || ts.isClassLike(node)) return new ChosenChildren<undefined>([]);
        if (ts.isReturnStatement(node)) {
          if (node.expression === undefined) bareReturn = true;
          else returned.push(node.expression);
        }
        return undefined;
      });
    } else returned.push(declaration.body);
    if (returned.length === 0 || bareReturn) return undefined;
    this.active.add(declaration);
    try {
      let found: ExpressInstance | undefined;
      for (const expression of returned) {
        const instance = this.instanceOf(expression);
        if (instance === undefined || (found !== undefined && found !== instance)) return undefined;
        found = instance;
      }
      return found;
    } finally {
      this.active.delete(declaration);
    }
  }

  /** True when `<receiver>.<name>(...argumentCount arguments)` returns the application or router it is called on. */
  private returnsReceiver(name: string, argumentCount: number): boolean {
    if (name === "use" || name === "all" || name === "param" || name === "engine") return true;
    if (HTTP_VERBS.has(name) || name === "set") return argumentCount >= 2; // `app.get("title")` is the settings getter
    return false;
  }

  /** The route object `<app|router>.route(path)` returns, or a chain of verb calls on it (`app.route(p).get(h).post(h2)`: each verb call returns the route, Express 4 `lib/router/route.js`, Express 5 router package `lib/route.js`). */
  routeOf(expression: ts.Expression, depth = 0): RouteRef | undefined {
    const node = unwrap(expression);
    if (depth > MAX_DEPTH) return undefined;
    if (ts.isIdentifier(node)) {
      const symbol = unwrapAliasSymbol(this.checker, this.checker.getSymbolAtLocation(node));
      const values = symbol === undefined ? undefined : this.valuesOf(symbol);
      const declarations = symbol?.getDeclarations() ?? [];
      const only = values?.length === 1 && declarations.length === 1 ? values[0] : undefined;
      return only === undefined || only === node ? undefined : this.routeOf(only, depth + 1);
    }
    if (!ts.isCallExpression(node)) return undefined;
    const callee = unwrap(node.expression);
    if (!ts.isPropertyAccessExpression(callee)) return undefined;
    const name = callee.name.text;
    if (name === "route" && node.arguments.length === 1) {
      const receiver = callee.expression;
      const instance = this.instanceOf(receiver);
      if (instance === undefined && !this.hasExpressType(receiver)) return undefined;
      return { instance, pathArgument: node.arguments[0] as ts.Expression };
    }
    if ((HTTP_VERBS.has(name) || name === "all") && node.arguments.length >= 1) return this.routeOf(callee.expression, depth + 1);
    return undefined;
  }

  /** The mount paths of the first argument of `use(...)`: the paths it names, `"none"` when it is no path (a handler or a router), `"unreadable"` when it is a path the worker cannot read. */
  private mountPaths(first: ts.Expression): readonly string[] | "none" | "unreadable" {
    const node = unwrap(first);
    const text = readPath(this.context, node);
    if (text !== undefined) return [text];
    if (ts.isRegularExpressionLiteral(node)) return "unreadable";
    if (ts.isArrayLiteralExpression(node)) {
      const paths: string[] = [];
      for (const element of node.elements) {
        const one = ts.isSpreadElement(element) ? undefined : readPath(this.context, element);
        if (one === undefined) return this.instanceOf(node.elements[0] ?? node) !== undefined || node.elements.every((element) => !ts.isSpreadElement(element) && this.callable(element)) ? "none" : "unreadable";
        paths.push(one);
      }
      return paths;
    }
    if (this.instanceOf(node) !== undefined || this.callable(node)) return "none";
    return "unreadable";
  }

  private callable(expression: ts.Expression): boolean {
    const node = unwrap(expression);
    if (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) return true;
    const type = this.checker.getTypeAtLocation(node);
    return (type.flags & ts.TypeFlags.Any) === 0 && type.getCallSignatures().length > 0;
  }

  /** The Express type of a receiver that no creation site could be followed to: `Express`, `Application`, `Router` or `IRouter` declared by the Express typings. */
  private hasExpressType(receiver: ts.Expression): boolean {
    const type = this.checker.getTypeAtLocation(receiver);
    const symbol = type.getSymbol() ?? type.aliasSymbol;
    if (symbol === undefined || !["Express", "Application", "Router", "IRouter"].includes(symbol.getName())) return false;
    return (symbol.getDeclarations() ?? []).some((declaration) => /[\\/](?:@types[\\/]express(?:-serve-static-core)?|express)[\\/]/.test(declaration.getSourceFile().fileName));
  }

  build(): ExpressModel {
    const entries = [...this.context.entryByRelativePath.values()].sort((a, b) => (a.relativePath < b.relativePath ? -1 : 1));
    const mounts: Mount[] = [];
    const orphans = new Set<ExpressInstance>();
    const registrations: Registration[] = [];
    const handledCalls = new Set<ts.CallExpression>();

    for (const entry of entries) {
      const sourceFile = entry.sourceFile;
      if (sourceFile === undefined) continue;
      walkPreOrder<undefined>(sourceFile, undefined, (node) => {
        if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return undefined;
        const name = node.expression.name.text;
        if (name === "use") {
          this.collectMount(node, mounts, orphans);
          return undefined;
        }
        const isAll = name === "all";
        if (!HTTP_VERBS.has(name) && !isAll) return undefined;
        const methods = isAll ? [...HTTP_VERBS].map((verb) => verb.toUpperCase()) : [name.toUpperCase()];
        const receiver = node.expression.expression;
        const route = this.routeOf(receiver);
        let instance: ExpressInstance | undefined;
        let pathArgument: ts.Expression | undefined;
        if (route !== undefined) {
          // `<route>.<verb>(handler...)`: the path is the one `route(path)` was given.
          instance = route.instance;
          pathArgument = route.pathArgument;
        } else {
          if (node.arguments.length < 2) return undefined;
          instance = this.instanceOf(receiver);
          if (instance === undefined && !this.hasExpressType(receiver)) return undefined;
          pathArgument = node.arguments[0];
        }
        handledCalls.add(node);
        const conditional = this.reachedConditionally(node, instance);
        const routePaths = pathArgument === undefined ? undefined : readPaths(this.context, pathArgument);
        if (routePaths === undefined) return undefined;
        for (const routePath of routePaths) {
          if (!routePath.startsWith("/")) continue;
          for (const method of methods) registrations.push({ entry, sourceFile, call: node, method, routePath, instance, viaAll: isAll, conditional });
        }
        return undefined;
      });
    }

    /** The full paths one mount gives its child: the paths of the parent joined with the mount prefix. */
    const joinedThrough = (mount: Mount, stack: readonly ExpressInstance[], paths: string[]): void => {
      if (mount.prefix === undefined || mount.conditional) return; // a mount under a condition is not proven
      for (const base of pathsOf(mount.parent, stack)) {
        const joined = mount.prefix === "" || mount.prefix === "/" ? base : `${base.endsWith("/") ? base.slice(0, -1) : base}${mount.prefix}`;
        if (!paths.includes(joined) && paths.length < MAX_PATHS) paths.push(joined);
      }
    };
    const memo = new Map<ExpressInstance, readonly string[]>();
    const pathsOf = (instance: ExpressInstance, stack: readonly ExpressInstance[]): readonly string[] => {
      const known = memo.get(instance);
      if (known !== undefined) return known;
      if (stack.includes(instance) || stack.length > MAX_DEPTH) return [];
      const parents = mounts.filter((mount) => mount.child === instance);
      let paths: string[];
      if (parents.length === 0 && !orphans.has(instance)) {
        paths = instance.kind === "app" ? [""] : [];
      } else {
        paths = [];
        for (const mount of parents) joinedThrough(mount, [...stack, instance], paths);
      }
      memo.set(instance, paths);
      return paths;
    };

    // An instance created per object by a class that several concrete classes inherit (`router = Router()` in a base class) is one creation site for one object per class. When it is mounted at several
    // places, or several classes register on it, a mount of `new C().router` serves only what an object of C registers, so each registration is composed with the mounts of the classes that run it.
    const splitByClass = new Map<ExpressInstance, boolean>();
    const isSplitByClass = (instance: ExpressInstance): boolean => {
      let known = splitByClass.get(instance);
      if (known === undefined) {
        const own = mounts.filter((mount) => mount.child === instance);
        const apart = own.some((first, index) => own.slice(index + 1).some((second) => first.parent !== second.parent || first.prefix === undefined || second.prefix === undefined || first.prefix !== second.prefix));
        const registering = new Set(registrations.filter((registration) => registration.instance === instance).map((registration) => ts.findAncestor(registration.call, ts.isClassLike)));
        known = own.length > 0 && (apart || registering.size >= 2) && creationSharedAcrossClasses(this.context, instance.creation);
        splitByClass.set(instance, known);
      }
      return known;
    };
    /** The full paths a registration is served under, or "unknown" when the mounts cannot tell which class's objects serve it. */
    const prefixesOf = (registration: Registration): readonly string[] | "unknown" => {
      const instance = registration.instance;
      if (instance === undefined) return [];
      if (orphans.has(instance) || !isSplitByClass(instance)) return pathsOf(instance, []);
      const paths: string[] = [];
      for (const mount of mounts.filter((candidate) => candidate.child === instance)) {
        if (mount.childClass === undefined) return "unknown";
        const relation = runsForBuiltClass(this.context, registration.call, mount.childClass);
        if (relation === "unknown") return "unknown";
        if (relation === "run") joinedThrough(mount, [instance], paths);
      }
      return paths;
    };

    const claims: Claim[] = [];
    const unreadableMounts: Registration[] = [];
    for (const registration of registrations) {
      const prefixes = prefixesOf(registration);
      if (prefixes === "unknown") {
        unreadableMounts.push(registration);
        continue;
      }
      if (prefixes.length === 0) {
        const { instance } = registration;
        if (instance !== undefined && (orphans.has(instance) || mounts.some((mount) => mount.child === instance))) {
          unreadableMounts.push(registration);
          continue;
        }
        claims.push({ registration, path: registration.routePath, proven: false, ...(registration.conditional ? { conditional: true as const } : {}) });
        continue;
      }
      const seen = new Set<string>();
      for (const prefix of prefixes) {
        const path = joinExpressPaths(prefix, registration.routePath);
        if (seen.has(path)) continue;
        seen.add(path);
        claims.push({ registration, path, proven: true, ...(registration.conditional ? { conditional: true as const } : {}) });
      }
    }
    const kept = withoutUnprovenAllClaims(claims, (message) => this.context.assembler.addWarning(message));
    const byRoute = new Map<string, Claim[]>();
    for (const claim of kept) {
      const key = `${claim.registration.method} ${claim.path}`;
      const group = byRoute.get(key);
      if (group === undefined) byRoute.set(key, [claim]);
      else group.push(claim);
    }
    markShadowedClaims(kept);
    for (const [key, group] of byRoute) {
      if (!key.startsWith("HEAD ")) continue;
      const own = new Set(group.map((claim) => claim.registration.call));
      for (const getClaim of byRoute.get(`GET ${key.slice(5)}`) ?? []) if (!own.has(getClaim.registration.call)) group.push({ ...getClaim, implicit: true });
    }
    return { claims: byRoute, handledCalls, unreadableMounts };
  }

  private collectMount(call: ts.CallExpression, mounts: Mount[], orphans: Set<ExpressInstance>): void {
    const receiver = (call.expression as ts.PropertyAccessExpression).expression;
    const parent = this.instanceOf(receiver);
    const first = call.arguments[0];
    if (first === undefined) return;
    const paths = this.mountPaths(first);
    const rest = paths === "none" ? call.arguments : call.arguments.slice(1);
    const children: ExpressInstance[] = [];
    const childClasses = new Map<ExpressInstance, ts.ClassLikeDeclaration | undefined>();
    const visit = (argument: ts.Expression): void => {
      const node = unwrap(argument);
      if (ts.isArrayLiteralExpression(node)) {
        for (const element of node.elements) if (!ts.isSpreadElement(element)) visit(element);
        return;
      }
      const child = ts.isSpreadElement(node) ? undefined : this.instanceOf(node);
      if (child !== undefined && !children.includes(child)) {
        children.push(child);
        childClasses.set(child, builtClassOf(this.context, node));
      }
    };
    for (const argument of rest) visit(argument);
    for (const child of children) {
      if (parent === undefined) {
        orphans.add(child); // mounted by a receiver the worker cannot follow: its prefix is not readable
        continue;
      }
      const conditional = this.reachedConditionally(call, parent);
      const childClass = childClasses.get(child);
      if (paths === "unreadable") mounts.push({ parent, child, prefix: undefined, conditional, childClass });
      else for (const prefix of paths === "none" ? [""] : paths) mounts.push({ parent, child, prefix, conditional, childClass });
    }
  }
}

/** Builds (once per analysis) the request-wide Express model. */
export function expressModelOf(context: AnalysisContext): ExpressModel {
  return lazySlot(context, EXPRESS_SLOT, () => new ExpressAnalysis(context).build());
}

/** The Express model if some phase has built it already (the generic route phase only consults it, it never builds it). */
export function builtExpressModel(context: AnalysisContext): ExpressModel | undefined {
  const model: unknown = context.lazy[EXPRESS_SLOT];
  return model === undefined ? undefined : expressModelOf(context);
}

const EXPRESS_SLOT = "expressRoutes";
