/**
 * PHP language support of the tree-sitter worker. One pre-order walk over the parse tree extracts
 * symbols, imports, heritage, calls, tests, routes and complexity (see the other modules of this
 * directory for each fact class); the language-neutral resolvers in `common/` do the rest.
 *
 * Text outside `<?php ... ?>` (HTML) is a `text` node of the grammar and gives no facts; comments,
 * strings (also heredoc and nowdoc text) and attribute lists are never searched for code. Calls
 * inside string interpolation (`"{$o->render()}"`) are real code and are read.
 */
import { walkPreOrder } from "../walk.js";
import type { LanguageSupport, OutlineFile, SourceFile, TreeCursorLike, WalkLimits } from "../types.js";
import { headerDamaged } from "../common/damaged-headers.js";
import { scanLedger } from "../extras.js";
import { applyPropertyTypes, enterCall } from "./calls.js";
import {
  enterAnonymousClass,
  enterClosure,
  enterFunction,
  enterMethod,
  enterNamespace,
  enterProperty,
  enterTraitUse,
  enterType,
  isTypeDeclaration,
  noteDamagedHeader,
} from "./declarations.js";
import { capConditionalHandlers } from "./conditional-handlers.js";
import { finishCheckedNames, noteExistenceCheck } from "./existence.js";
import { noteBareExit, noteExitCall, noteLeavingNode } from "./exits.js";
import { collectInclude, collectUse } from "./imports.js";
import { finishIncludedFiles, noteConstants, noteInclude } from "./includes.js";
import { finishRoutes } from "./loader-finish.js";
import { readRegistrations } from "./provider-facts.js";
import type { PhpRouteFacts } from "./route-facts.js";
import { capForPhpRoutingConfig } from "./symfony-config.js";
import { enterPest } from "./pest.js";
import { placePestRoots } from "./pest-roots.js";
import { enterRequire } from "./route-load-sites.js";
import { enterRoute, isLoadedRoutesFile, LOADED_FILE_WARNING, settleRoutes } from "./routes.js";
import { createState, warn, type PhpState } from "./state.js";
import { eachChild } from "./syntax.js";
import { outsideDefaultSuite } from "./tests.js";

/** Node types whose children never contain code. The walk does not descend into them. */
const OPAQUE: ReadonlySet<string> = new Set([
  "comment",
  "text",
  "php_tag",
  "php_end_tag",
  "string",
  "nowdoc",
  "integer",
  "float",
  "boolean",
  "null",
  "string_content",
  "escape_sequence",
  "variable_name",
  "attribute_list",
  "name",
  "qualified_name",
]);

const INCLUDES: ReadonlySet<string> = new Set([
  "require_expression",
  "require_once_expression",
  "include_expression",
  "include_once_expression",
]);

/** The start of a doc comment: `/**` followed by a white space character. */
const DOC_COMMENT = /^\/\*\*\s/u;

/** Longest doc comment kept for `@test` and `@dataProvider` detection; longer ones are searched not at all. */
const MAX_DOC_KEEP = 100_001;

/**
 * True when the statement the cursor is on is the halt of the file: a bare `__halt_compiler()` (ASCII case-insensitive, no argument; comments between the tokens are no arguments) directly in the file. The grammar has no
 * rule for it, so it parses as a call. PHP allows it from the outermost scope only (PHP manual, `__halt_compiler`), so one inside a function, a class or a braced namespace is a
 * compile error, never a halt; `\__halt_compiler()` is a name, not the keyword.
 */
function isFileHalt(state: PhpState, cursor: TreeCursorLike, depth: number): boolean {
  if (depth < 2 || state.kinds[depth - 1] !== "expression_statement") return false;
  for (let at = 0; at < depth - 1; at += 1) {
    if (state.kinds[at] !== "program" && state.kinds[at] !== "ERROR") return false;
  }
  const node = cursor.currentNode;
  const callee = node.childForFieldName("function");
  if (callee === null || callee.type !== "name" || callee.text.toLowerCase() !== "__halt_compiler") return false;
  // The argument list is empty when it holds no named node but comments: a comment is an extra, and PHP's lexer drops it before the parser reads `'(' ')'`.
  let empty = false;
  eachChild(cursor, (child) => {
    if (child.currentFieldName !== "arguments") return true;
    empty = true;
    eachChild(child, (argument) => {
      if (argument.nodeIsNamed && argument.nodeType !== "comment") empty = false;
      return empty;
    });
    return false;
  });
  return empty;
}

/** The nodes that are the body of a class-like, a method or a function: what is in them is not a part of the header. */
const BODY_NODES: ReadonlySet<string> = new Set(["declaration_list", "enum_declaration_list", "compound_statement"]);

/** A declaration whose header the parser could not read is misread, not missing: its name and its class are not proven (see `common/damaged-headers.ts`). */
function noteHeader(state: PhpState, cursor: TreeCursorLike): void {
  if (state.damaged.length > 0 || headerDamaged(cursor.currentNode, BODY_NODES)) noteDamagedHeader(state, cursor.currentNode);
}

function enter(state: PhpState, cursor: TreeCursorLike, depth: number): boolean {
  // What follows `__halt_compiler()` is data: no declaration, call or import of it is read.
  if (state.halted) return false;
  const type = cursor.nodeType;
  if (type === "comment") {
    const text = cursor.nodeText;
    // A doc comment is `/**` and a white space character (Zend `zend_language_scanner.l`: `"/**"{WHITESPACE}`): `/**/` and `/***` are plain comments, and a plain comment
    // between a doc comment and its declaration changes nothing (PHP keeps the last doc comment until a declaration takes it).
    if (DOC_COMMENT.test(text)) state.pendingDoc = { depth, text: text.slice(0, MAX_DOC_KEEP) };
    return false;
  }
  const doc = state.pendingDoc?.depth === depth ? state.pendingDoc.text : undefined;
  state.pendingDoc = undefined;
  state.kinds[depth] = type;
  state.counter.visit(type, cursor);
  noteLeavingNode(state, type);
  switch (type) {
    case "ERROR":
      state.damaged.push(depth);
      return true;
    case "namespace_definition":
      enterNamespace(state, cursor, depth);
      return true;
    case "namespace_use_declaration":
      collectUse(state, cursor);
      return false;
    case "method_declaration":
      enterMethod(state, cursor, depth, doc);
      noteHeader(state, cursor);
      return true;
    case "function_definition":
      enterFunction(state, cursor, depth);
      noteHeader(state, cursor);
      return true;
    case "property_declaration":
      enterProperty(state, cursor);
      return false;
    case "use_declaration":
      enterTraitUse(state, cursor);
      return false;
    case "anonymous_class":
      enterAnonymousClass(state, cursor, depth);
      return true;
    case "anonymous_function":
    case "arrow_function":
      enterClosure(state, cursor, depth);
      return true;
    case "scoped_call_expression":
    case "member_call_expression":
    case "nullsafe_member_call_expression":
      enterRoute(state, cursor, depth);
      enterCall(state, cursor);
      return true;
    case "function_call_expression":
      if (isFileHalt(state, cursor, depth)) {
        state.halted = true;
        return false;
      }
      noteExitCall(state, cursor.currentNode);
      noteExistenceCheck(state, cursor.currentNode);
      noteConstants(state, cursor.currentNode, depth);
      enterPest(state, cursor, depth);
      enterCall(state, cursor);
      return true;
    case "object_creation_expression":
      enterCall(state, cursor);
      return true;
    case "const_declaration":
      noteConstants(state, cursor.currentNode, depth);
      return !OPAQUE.has(type);
    case "augmented_assignment_expression":
      // Only `??=` short-circuits: its right operand, and an include in it, runs only when the left operand is null (`includes.ts`).
      state.coalesceAt[depth] = cursor.currentNode.childForFieldName("operator")?.type === "??=";
      return true;
    case "return_statement":
      readRegistrations(state, cursor, depth);
      return true;
    case "name":
      noteBareExit(state, cursor, depth);
      return false;
    default:
  }
  if (isTypeDeclaration(type)) {
    enterType(state, cursor, depth);
    noteHeader(state, cursor);
    return true;
  }
  if (INCLUDES.has(type)) {
    collectInclude(state, cursor);
    noteInclude(state, cursor.currentNode, depth);
    enterRequire(state, cursor, depth);
    return false;
  }
  return !OPAQUE.has(type);
}

/** Runs the work registered by the nodes the walk has just left (or, at the end, never left). */
function runLeaves(state: PhpState, depth: number | undefined): void {
  for (;;) {
    const top = state.leaves[state.leaves.length - 1];
    if (top === undefined || (depth !== undefined && top.depth !== depth)) return;
    state.leaves.pop();
    top.run();
  }
}

function outline(root: TreeCursorLike, file: SourceFile, limits: WalkLimits): OutlineFile {
  const state = createState(file);
  const unreadBefore = scanLedger.unreadScans;
  walkPreOrder(
    root,
    limits,
    (cursor, depth) => enter(state, cursor, depth),
    (_cursor, depth) => {
      runLeaves(state, depth);
      if (state.damaged[state.damaged.length - 1] === depth) state.damaged.pop();
    },
  );
  // A walk stopped by the work budget leaves nodes open: close them so the facts so far are consistent.
  runLeaves(state, undefined);
  applyPropertyTypes(state);
  settleRoutes(state);
  // What `finish` needs to place the routes of this file under the prefix of the code that loads it; without that step, a routes file other than `routes/web.php` has no known prefix.
  const providerClasses = [...state.providerClasses.values()];
  const routeLoads: PhpRouteFacts | undefined =
    state.extras.length > 0 || state.loads.length > 0 || state.loader || providerClasses.length > 0 || state.registrations.length > 0 || state.checked.size > 0 || state.checkedCut || state.includes.length > 0 || state.constants.length > 0 || state.constantsCut
      ? {
          extras: state.extras,
          loads: state.loads,
          loader: state.loader,
          unreadable: scanLedger.unreadScans !== unreadBefore || limits.outcome.depthExceeded || limits.outcome.workExceeded,
          ...(providerClasses.length === 0 ? {} : { providerClasses }),
          ...(state.registrations.length === 0 ? {} : { registrations: state.registrations }),
          ...(state.checked.size === 0 ? {} : { checkedNames: [...state.checked].sort() }),
          ...(state.checkedCut ? { checkedCut: true as const } : {}),
          ...(state.includes.length === 0 ? {} : { includes: state.includes }),
          ...(state.includesCut ? { includesCut: true as const } : {}),
          ...(state.constants.length === 0 ? {} : { constants: state.constants }),
          ...(state.constantsCut ? { constantsCut: true as const } : {}),
        }
      : undefined;
  if (isLoadedRoutesFile(file.path) && state.routes.length > 0) {
    state.routes.length = 0;
    warn(state, LOADED_FILE_WARNING);
  }
  return {
    path: file.path,
    language: "php",
    hash: file.hash,
    namespace: state.fileNamespace ?? "",
    symbols: state.openTypes.size === 0 ? state.symbols : state.symbols.map((symbol) => (state.openTypes.has(symbol.qualifiedName) ? { ...symbol, membersCut: true as const } : symbol)),
    imports: state.imports,
    heritage: state.heritage,
    ...(state.unreadableImport ? { cut: true as const, unreadableImport: true as const } : {}),
    ...(state.damagedNames.size === 0 ? {} : { damagedNames: [...state.damagedNames].sort() }),
    callSites: state.callSites,
    tests: state.tests,
    routes: state.routes,
    ...(routeLoads === undefined ? {} : { routeLoads }),
    // Not only a file the default suite does not load: a file that has a class that may not be declared when it runs is read the same way (the tests the classes of the file inherit are not sure).
    ...(outsideDefaultSuite(file.path) || state.testClassUndeclared ? { outsideDefaultSuite: true as const } : {}),
    referencedNames: [],
    warnings: state.warnings,
  };
}

/** The PHP support. Its `finish` step runs once every file of a request has been read and places the routes of the routes files (`loader-finish.ts`). */
export const PHP_SUPPORT: LanguageSupport = {
  language: "php",
  analyzerId: "php-worker",
  grammarFile: "tree-sitter-php.wasm",
  v8Flags: ["--max-semi-space-size=8"],
  separator: "\\",
  globalFunctionFallback: true,
  routeDetection: "php-laravel-route-facade-and-symfony-route-attribute-pattern",
  unsupportedConstructs: [
    "reflection-and-dynamic-dispatch",
    "variable-function-and-method-names",
    "compact-extract-and-variable-variables",
    "dynamic-include-paths",
    "dependency-injection-container-wiring",
    "laravel-facades-other-than-route",
    "route-files-built-by-loops",
    "route-files-loaded-by-include-forms-other-than-a-require-statement",
    "laravel-route-singleton-resources",
    "laravel-routes-files-loaded-by-load-routes-from-or-custom-loaders",
    "laravel-service-providers-registered-by-code-or-by-files-outside-the-request",
    "laravel-provider-methods-called-by-methods-other-than-map",
    "laravel-routes-registered-after-conditions-or-early-exits",
    "symfony-routes-through-trait-insteadof-and-as-rules",
    "symfony-route-attribute-subclasses-on-classes-and-with-computing-constructors",
    "symfony-route-paths-from-constants",
    "symfony-routing-config-other-than-the-stock-controller-directory",
    "phpunit-tests-through-trait-insteadof-and-as-rules",
    "pest-test-bodies-and-datasets",
    "pest-tests-registered-after-conditions-or-early-exits",
    "phpunit-test-classes-declared-under-conditions-or-after-early-exits",
    "calls-into-types-declared-after-a-return-or-throw-of-their-file",
    "calls-into-types-declared-after-a-call-that-throws",
    "calls-into-types-that-the-request-checks-for-existence",
    "calls-and-supertype-clauses-into-types-declared-in-files-that-are-included-under-a-condition",
    "supertype-clauses-and-constructors-of-types-declared-under-a-condition-or-after-a-return-or-throw-of-their-file",
    "declarations-of-files-that-only-a-dynamic-include-or-an-autoloader-loads",
    "files-loaded-by-a-test-bootstrap-outside-a-tests-directory-or-named-only-in-phpunit-xml",
    "bare-relative-include-paths-resolved-by-the-include-path-and-the-working-directory",
    "constants-defined-before-the-request-or-by-the-host",
    "existence-checks-whose-name-is-not-a-literal",
    "pest-project-root-outside-the-request",
    "qualified-function-calls",
    "calls-outside-function-and-method-bodies",
    "php-property-hooks",
    "local-variable-type-inference",
    "include-sites-in-files-under-tests-or-test-directories-read-as-always-loaded (a test bootstrap that picks one of two files by a runtime check, such as the installed PHPUnit version, makes both sure, so a supertype edge can be verified to the copy that is not loaded)",
    "stand-in-classes-that-a-test-bootstrap-loads-under-class-exists (read as sure, so CALLS and TESTS edges into them can be verified even when the real package provides the class and runs instead)",
    "production-calls-to-functions-that-only-a-test-bootstrap-declares-without-a-function-exists-guard (bound to the stand-in and verified; the guarded form is heuristic)",
    "parent-calls-in-a-class-declared-in-both-branches-of-a-condition-with-a-different-parent-in-each (verified to the parent of one branch)",
    "include-walks-of-many-entry-points-that-spend-the-shared-step-budget (every file is then read as conditional, a warning is given, and calls that would be verified become heuristic)",
  ],
  outline,
  finish: (outlines, context) => placePestRoots(capForPhpRoutingConfig(finishRoutes(capConditionalHandlers(finishCheckedNames(finishIncludedFiles(outlines))), context))),
};
