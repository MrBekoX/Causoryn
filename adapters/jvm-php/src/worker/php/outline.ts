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
} from "./declarations.js";
import { collectInclude, collectUse } from "./imports.js";
import { enterRoute } from "./routes.js";
import { createState, type PhpState } from "./state.js";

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

/** Longest doc comment kept for `@test` and `@dataProvider` detection; longer ones are searched not at all. */
const MAX_DOC_KEEP = 100_001;

/**
 * True when the statement the cursor is on is the halt of the file: a bare `__halt_compiler()` (ASCII case-insensitive, no argument) directly in the file. The grammar has no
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
  const args = node.childForFieldName("arguments");
  return args !== null && args.namedChildCount === 0;
}

function enter(state: PhpState, cursor: TreeCursorLike, depth: number): boolean {
  // What follows `__halt_compiler()` is data: no declaration, call or import of it is read.
  if (state.halted) return false;
  const type = cursor.nodeType;
  if (type === "comment") {
    const text = cursor.nodeText;
    if (text.startsWith("/**")) state.pendingDoc = { depth, text: text.slice(0, MAX_DOC_KEEP) };
    return false;
  }
  const doc = state.pendingDoc?.depth === depth ? state.pendingDoc.text : undefined;
  state.pendingDoc = undefined;
  state.kinds[depth] = type;
  state.counter.visit(type, cursor);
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
      return true;
    case "function_definition":
      enterFunction(state, cursor, depth);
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
      enterCall(state, cursor);
      return true;
    case "object_creation_expression":
      enterCall(state, cursor);
      return true;
    default:
  }
  if (isTypeDeclaration(type)) {
    enterType(state, cursor, depth);
    return true;
  }
  if (INCLUDES.has(type)) {
    collectInclude(state, cursor);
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
  return {
    path: file.path,
    language: "php",
    hash: file.hash,
    namespace: state.fileNamespace ?? "",
    symbols: state.symbols,
    imports: state.imports,
    heritage: state.heritage,
    ...(state.unreadableImport ? { cut: true as const, unreadableImport: true as const } : {}),
    callSites: state.callSites,
    tests: state.tests,
    routes: state.routes,
    referencedNames: [],
    warnings: state.warnings,
  };
}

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
    "route-groups-loaded-from-other-files",
    "laravel-route-match-view-redirect-and-fallback",
    "route-resource-and-api-resource",
    "pest-tests",
    "qualified-function-calls",
    "calls-outside-function-and-method-bodies",
    "local-variable-type-inference",
  ],
  outline,
};
