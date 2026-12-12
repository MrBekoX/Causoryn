/**
 * The Kotlin language support: one iterative walk over the syntax tree that collects declarations,
 * imports, supertypes, call sites, tests, routes and cyclomatic complexity; the facts that need the
 * whole file are settled when the walk is over. Comments and string contents are never entered as
 * code (an interpolation inside a string is code and is walked), so a raw string that contains
 * `@Test` or a commented-out route produces no fact.
 */
import { codeChild, codeChildCount, nthChild, scanLedger } from "../extras.js";
import { hidesAfterLoneCarriageReturn } from "../comments.js";
import { referenceKey } from "../names.js";
import { walkPreOrder } from "../walk.js";
import type { LanguageSupport, OutlineFile, SourceFile, TreeCursorLike, TreeNodeLike, WalkLimits } from "../types.js";
import { handleCall, handleDelegationCall, settleCalls } from "./calls.js";
import {
  declareCatchParameter,
  declareEnumEntry,
  declareProperty,
  enterAnonymousFunction,
  declareVariable,
  enterFunction,
  enterSecondaryConstructor,
  enterType,
  noteDamagedHeader,
  typeVariablesOf,
} from "./declarations.js";
import { readImport, readPackage } from "./imports.js";
import { headerDamaged, unnamedDamage } from "../common/damaged-headers.js";
import { KotlinState, type TypeScope } from "./state.js";
import { dottedText, kidOfType, kids, nameOf, typeNameOf } from "./shapes.js";
import { prescanSupertypes } from "./prescan.js";
import { handleResourceRouteBinary } from "./routes.js";
import { capClassesJunit4Rejects, handleInfix, maySpec } from "./tests.js";
import { readMisreadAnnotation } from "./annotation-classes.js";
import { hasRealError } from "./benign-errors.js";

/** Longest identifier kept as a referenced name. */

function annotationName(node: TreeNodeLike): string | undefined {
  const invocation = kidOfType(node, ["constructor_invocation"], 4);
  const typeNode = kidOfType(invocation ?? node, ["user_type"], 4);
  return typeNode === undefined ? undefined : dottedText(typeNode);
}

/** Opens the frame of a lambda: a test or suite body, a route block, or a plain scope. */
function enterLambda(state: KotlinState, cursor: TreeCursorLike, depth: number): void {
  const pending = state.pendingLambdas.get(cursor.startIndex);
  if (pending === undefined) {
    state.push({ depth, kind: "scope" });
    return;
  }
  state.pendingLambdas.delete(cursor.startIndex);
  switch (pending.kind) {
    case "suite":
      state.push({ depth, kind: "suite", suite: pending.suite ?? [] });
      return;
    case "test":
      state.push({
        depth,
        kind: "test",
        ...(pending.caller === undefined ? {} : { caller: pending.caller }),
        suite: pending.suite ?? [],
        ...(pending.closed === true ? { closed: true } : {}),
        ...(pending.body === undefined ? {} : { body: pending.body }),
      });
      return;
    case "route":
      state.push({ depth, kind: "scope", ...(pending.route === undefined ? {} : { route: pending.route }) });
      return;
  }
}

/**
 * An `init` block is a statement scope that holds `this` of its class: a class declared in it is a local class, a function
 * declared in it is a local function, and a variable is not a field. In a class that may be a spec it also holds builders.
 */
function enterInitializer(state: KotlinState, depth: number): void {
  const type = state.top?.kind === "type" ? state.top.type : undefined;
  if (type !== undefined && maySpec(state, type)) state.push({ depth, kind: "suite", suite: [] });
  else state.push({ depth, kind: "scope" });
}

/** The nodes a `context(...)` call expression may stand in front of: the declaration it gives its receivers to. */
const CONTEXTUAL_DECLARATIONS: ReadonlySet<string> = new Set(["class_declaration", "object_declaration", "companion_object", "function_declaration", "property_declaration"]);

/** Declaration words the grammar reads as the operand of an infix call when `context(...)` stands in front of them on the same line. */
const DECLARATION_WORDS: ReadonlySet<string> = new Set(["class", "interface", "object", "fun", "val", "var"]);

/**
 * True for `context(...)` written as a call expression, or as the enum entry the grammar reads it as inside a class body; an
 * annotation in front of it (`@Suppress("x") context(Ctx)`) is the `modifiers` of that enum entry.
 */
function isContextCall(node: TreeNodeLike): boolean {
  const at = nthChild(node, 0)?.type === "modifiers" ? 1 : 0;
  const head = nthChild(node, at);
  return head?.type === "identifier" && head.text === "context" && nthChild(node, at + 1)?.type === "value_arguments";
}

/** Most annotations in front of a `context(...)` that are followed down. */
const MAX_ANNOTATIONS = 64;

/**
 * True when `node` is annotations that end in a `context(...)` call: how the grammar reads `@A @B context(Ctx)` in front of a declaration.
 * With an argument list on the last annotation of the line (`@Suppress("x") context(Ctx)`) it reads the argument list and the context as
 * one infix call, `("x") context (Ctx)`, which is the last part instead.
 */
function annotatedContext(node: TreeNodeLike): boolean {
  let current: TreeNodeLike | null = node;
  for (let hops = 0; current !== null && current.type === "annotated_expression" && hops < MAX_ANNOTATIONS; hops += 1) current = codeChild(current, codeChildCount(current) - 1);
  if (current === null) return false;
  // Annotations past the hops that are followed are not read: the end of the chain is unknown (see `markUnreadable`).
  if (current.type === "annotated_expression") scanLedger.unreadScans += 1;
  if (current.type === "infix_expression") return nthChild(current, 1)?.text === "context" && nthChild(current, 2)?.type === "parenthesized_expression";
  return current.type === "call_expression" && isContextCall(current);
}

/** The nodes whose children are statements: a `context(...)` call in front of a local declaration stands in one of them. */
const STATEMENT_LISTS: ReadonlySet<string> = new Set(["source_file", "block", "statements"]);

/** True for an annotation whose argument list is `context(...)` (`@B context(Ctx)` in front of a class in a class body, where the grammar reads the context call as a constructor invocation of the annotation). */
function isContextInvocation(node: TreeNodeLike): boolean {
  const head = nthChild(node, 0);
  return head?.type === "user_type" && head.text === "context" && nthChild(node, 1)?.type === "value_arguments";
}

/** The nodes that hold a class body: a `context(...)` there is read as an error region that stands in front of the declaration. */
const CLASS_BODIES: ReadonlySet<string> = new Set(["class_body", "enum_class_body"]);

/** True when `node` is the error region that a `context(...)` written in a class body leaves in front of its declaration. */
function isContextRegion(node: TreeNodeLike): boolean {
  const inner = kids(node, 4)[0];
  return node.type === "ERROR" && inner !== undefined && (inner.type === "enum_entry" || inner.type === "call_expression") && isContextCall(inner);
}

/** True when an infix expression starts with `context(...)`: the call, or, after an annotation on the same line, the infix call `("x") context (Ctx)` the grammar reads it as. */
function readsContextDeclaration(node: TreeNodeLike): boolean {
  const first = nthChild(node, 0) ?? node;
  return isContextCall(first) || (first.type === "infix_expression" && nthChild(first, 1)?.text === "context");
}

/**
 * A declaration with a context receiver (`context(Ctx) class K`): at the top level the grammar reads `context(Ctx)` as a call
 * expression and, when the declaration starts on the next line, the declaration as a plain one; in a class body it reads it as
 * a small error region in front of the declaration. Its context receivers are implicit receivers that are not read, so its calls
 * are capped (`receiver`). On the same line the grammar reads the whole declaration as an infix expression, which holds no
 * declaration: the file says so.
 */
function noteContext(state: KotlinState, cursor: TreeCursorLike, depth: number): void {
  const type = cursor.nodeType;
  const pending = state.contextDepth;
  if (pending !== undefined && depth <= pending) {
    if (depth === pending && CONTEXTUAL_DECLARATIONS.has(type)) state.contextual.push(depth);
    if (type !== "line_comment" && type !== "block_comment") state.contextDepth = undefined;
  }
  const parent = state.kinds[depth - 1];
  if (type === "call_expression" && parent !== undefined && STATEMENT_LISTS.has(parent) && isContextCall(cursor.currentNode)) state.contextDepth = depth;
  else if (type === "annotated_expression" && parent !== undefined && STATEMENT_LISTS.has(parent) && annotatedContext(cursor.currentNode)) state.contextDepth = depth;
  else if (type === "constructor_invocation" && parent === "annotation" && state.kinds[depth - 2] === "modifiers" && CONTEXTUAL_DECLARATIONS.has(state.kinds[depth - 3] ?? "") && isContextInvocation(cursor.currentNode)) state.contextual.push(depth - 3);
  else if (type === "ERROR" && parent !== undefined && CLASS_BODIES.has(parent) && isContextRegion(cursor.currentNode)) state.contextDepth = depth;
  else if (type === "infix_expression" && readsContextDeclaration(cursor.currentNode)) {
    const word = nthChild(cursor.currentNode, 1);
    if (word !== null && DECLARATION_WORDS.has(word.text)) state.warn("a declaration with a context receiver was read as an expression, so it and its calls are missing");
  }
}

/** The names a top-level property declaration introduces: one, or one per part of a destructuring. */
function propertyNames(node: TreeNodeLike): string[] {
  const names: string[] = [];
  const single = kidOfType(node, ["variable_declaration"], 12);
  const multi = single === undefined ? kidOfType(node, ["multi_variable_declaration"], 12) : undefined;
  const parts = single !== undefined ? [single] : multi === undefined ? [] : kids(multi, 64).filter((part) => part.type === "variable_declaration");
  for (const part of parts) {
    const name = nameOf(kidOfType(part, ["identifier"], 4));
    if (name !== undefined) names.push(name);
  }
  return names;
}

/** The nodes that are the body of a type or a function: what is in them is not a part of the header. */
const BODY_NODES: ReadonlySet<string> = new Set(["class_body", "enum_class_body", "function_body", "block"]);

/** A declaration whose header the parser could not read is misread, not missing: its name and its type are not proven (see `common/damaged-headers.ts`). */
function noteHeader(state: KotlinState, node: TreeNodeLike, owner: TypeScope | undefined): void {
  if (state.damaged.length > 0 || headerDamaged(node, BODY_NODES)) noteDamagedHeader(state, node, owner);
}

/**
 * The nodes that stand at the top level of a Kotlin file: the declarations, the package header, the imports, the file annotations and the comments (Kotlin grammar, `kotlinFile`: package header,
 * imports, top-level objects, which are declarations). An annotated expression is read by `readMisreadAnnotation`, an error region by the walk.
 */
const TOP_LEVEL_NODES: ReadonlySet<string> = new Set([
  "package_header",
  "import",
  "class_declaration",
  "object_declaration",
  "function_declaration",
  "property_declaration",
  "type_alias",
  "file_annotation",
  "shebang",
  "line_comment",
  "block_comment",
  "annotated_expression",
  "ERROR",
]);

/**
 * Any other node at the top level of a `.kt` file is a declaration that the parser read as an expression: annotations in front of `const val X = 1` or `internal fun f() = g()` swallow the
 * words of the declaration, and what is left (`= 1`, the body) is an assignment or a call of its own. The declaration and the calls in it are missing, and a call that resolves past it may
 * resolve to the wrong function, so the file is damaged and says so. A `context(...)` call in front of a declaration on the next line is read back as that declaration, and a declaration with a
 * context receiver on one line is reported where it is read (`noteContext`); a script (`.kts`) may hold expressions at the top level.
 */
function noteTopLevel(state: KotlinState, cursor: TreeCursorLike, depth: number): void {
  const type = cursor.nodeType;
  if (TOP_LEVEL_NODES.has(type) || state.file.path.endsWith(".kts")) return;
  if (state.contextDepth === depth || (type === "infix_expression" && readsContextDeclaration(cursor.currentNode))) return;
  unnamedDamage();
  state.warn("annotations and the declaration after them are read by the parser as one expression; declarations and calls in the damaged region may be missing");
}

function enterNode(state: KotlinState, cursor: TreeCursorLike, depth: number): boolean {
  const type = cursor.nodeType;
  state.kinds[depth] = type;
  state.ends[depth] = cursor.endIndex;
  noteContext(state, cursor, depth);
  if (state.frames.length === 0 && state.kinds[depth - 1] === "source_file") noteTopLevel(state, cursor, depth);
  state.counter.visit(type, cursor);
  switch (type) {
    case "line_comment":
    case "block_comment":
      return false;
    case "ERROR":
      state.damaged.push(depth);
      return true;
    case "package_header": {
      const namespace = readPackage(cursor.currentNode);
      if (namespace === undefined) state.unreadableImport = state.cut = true;
      else if (namespace !== "" && state.namespace === "") state.namespace = namespace;
      return false;
    }
    case "import": {
      const decl = readImport(cursor.currentNode);
      if (decl !== undefined) state.imports.push(decl);
      else state.unreadableImport = state.cut = true;
      return false;
    }
    case "annotation": {
      // The annotation was read with its declaration; only its type name is a reference.
      const name = annotationName(cursor.currentNode);
      if (name !== undefined) state.references.add(referenceKey(name.slice(name.lastIndexOf(".") + 1)));
      return false;
    }
    case "identifier": {
      const field = cursor.currentFieldName;
      if (field !== "name" && field !== "label") {
        const written = nameOf(cursor.currentNode) ?? "";
        state.references.add(referenceKey(written));
      }
      return true;
    }
    case "class_declaration":
    case "object_declaration":
    case "companion_object":
      enterType(state, cursor.currentNode, depth);
      noteHeader(state, cursor.currentNode, undefined);
      return true;
    case "object_literal":
      state.push({ depth, kind: "anonymous" });
      return true;
    case "function_declaration": {
      const owner = state.currentType;
      enterFunction(state, cursor.currentNode, depth);
      noteHeader(state, cursor.currentNode, owner);
      return true;
    }
    case "secondary_constructor": {
      const owner = state.currentType;
      enterSecondaryConstructor(state, cursor.currentNode, depth);
      noteHeader(state, cursor.currentNode, owner);
      return true;
    }
    case "getter":
    case "setter":
      // The accessor of an extension property has the extension receiver as an implicit receiver, which is not read: a class declared in it is behind it.
      // The type parameters of the property (`val <T> List<T>.prop`) are in scope in its accessors, so in the local classes they declare.
      const propertyVariables = state.propertyVariables.get(depth - 1);
      state.push({ depth, kind: "suppressed", ...(state.receiverProperties[state.receiverProperties.length - 1] === depth - 1 ? { hidden: true } : {}), ...(propertyVariables === undefined ? {} : { typeVariables: propertyVariables }) });
      return true;
    case "anonymous_function":
      enterAnonymousFunction(state, cursor.currentNode, depth);
      return true;
    case "anonymous_initializer":
      enterInitializer(state, depth);
      return true;
    case "lambda_literal":
      enterLambda(state, cursor, depth);
      return true;
    case "type_alias": {
      const name = nameOf(kidOfType(cursor.currentNode, ["identifier"], 4));
      const rhs = typeNameOf(kidOfType(cursor.currentNode, ["user_type", "nullable_type", "parenthesized_type", "non_nullable_type"], 16));
      if (name !== undefined && state.frames.length === 0) {
        state.topLevelNames.add(name);
        state.typeAliases.add(name);
        if (rhs !== undefined) state.typeAliasTargets.push({ name, target: rhs });
      } else if (name !== undefined) {
        // The owner is the type whose body declares the alias, when a type does (an alias declared in a body has no owner a lookup can name).
        const owner = state.top?.kind === "type" ? (state.top.type?.qualified ?? "") : "";
        state.nestedTypeAliases.add(`${owner}\u0000${name}`);
        if (rhs !== undefined && owner !== "") state.typeAliasTargets.push({ name, target: rhs, owner });
      }
      return true;
    }
    case "property_declaration": {
      const hasReceiver = declareProperty(state, cursor.currentNode);
      const { typeVariables } = typeVariablesOf(cursor.currentNode);
      if (typeVariables === undefined) state.propertyVariables.delete(depth);
      else state.propertyVariables.set(depth, typeVariables);
      if (state.frames.length === 0) {
        for (const name of propertyNames(cursor.currentNode)) {
          state.topLevelNames.add(name);
          if (!hasReceiver) state.topLevelProperties.add(name);
        }
      }
      if (hasReceiver) state.receiverProperties.push(depth);
      return true;
    }
    case "variable_declaration":
      if (state.kinds[depth - 1] !== "property_declaration") declareVariable(state, cursor.currentNode, undefined);
      return true;
    case "catch_block":
      declareCatchParameter(state, cursor.currentNode);
      return true;
    case "enum_entry":
      declareEnumEntry(state, cursor.currentNode);
      return true;
    case "call_expression":
      handleCall(state, cursor);
      return true;
    case "annotated_expression":
      // At the top level an annotated `annotation class` is read as an expression: the class is read back from it.
      if (state.frames.length === 0 && state.kinds[depth - 1] === "source_file") readMisreadAnnotation(state, cursor.currentNode, state.contextDepth === depth);
      return true;
    case "infix_expression":
      handleInfix(state, cursor.currentNode);
      return true;
    case "binary_expression":
      if (!handleResourceRouteBinary(state, cursor.currentNode)) handleInfix(state, cursor.currentNode);
      return true;
    case "constructor_delegation_call":
      handleDelegationCall(state, cursor.currentNode);
      return true;
    default:
      return true;
  }
}

/**
 * A file that declares its own `routing` function and imports nothing of Ktor's routing writes a look-alike DSL, not Ktor's: its routing blocks are not routes.
 * (With an import of Ktor's routing package the name is Ktor's, and a function of the same name is an overload the file's calls may reach: the routes stay.)
 */
function dropOwnDsl(state: KotlinState): void {
  if (state.routes.length === 0 && state.routeCalls.length === 0) return;
  if (state.imports.some((decl) => decl.target === "io.ktor.server.routing" || decl.target.startsWith("io.ktor.server.routing."))) return;
  if (!state.symbols.some((symbol) => symbol.decl.name === "routing" && symbol.decl.receiver === undefined)) return;
  state.routes.length = 0;
  state.routeCalls.length = 0;
  state.warn("the file declares its own routing function, so its routing blocks are not read as Ktor routes");
}

/** The outline of one parsed Kotlin file. */
export function outlineKotlin(root: TreeCursorLike, file: SourceFile, limits: WalkLimits): OutlineFile {
  const state = new KotlinState(file);
  const damaged = hasRealError(root.currentNode);
  prescanSupertypes(root, limits, state);
  walkPreOrder(
    root,
    limits,
    (cursor, depth) => enterNode(state, cursor, depth),
    (_cursor, depth) => {
      state.popAt(depth);
      if (state.damaged[state.damaged.length - 1] === depth) state.damaged.pop();
      if (state.contextual[state.contextual.length - 1] === depth) state.contextual.pop();
      if (state.receiverProperties[state.receiverProperties.length - 1] === depth) state.receiverProperties.pop();
    },
  );
  state.closeAll();
  dropOwnDsl(state);
  capClassesJunit4Rejects(state);
  // A lone CR is a newline that ends a line comment (Kotlin grammar: `NL`), and tree-sitter-kotlin reads it as comment text: the file is unreadable (see `comments.ts`).
  if (hidesAfterLoneCarriageReturn(file.content, "kotlin")) scanLedger.unreadScans += 1;
  const warnings = [
    ...(damaged ? ["the file has syntax errors; declarations and calls in the damaged region may be missing"] : []),
    ...state.warnings,
  ];
  return {
    path: file.path,
    language: "kotlin",
    hash: file.hash,
    namespace: state.namespace,
    symbols: state.symbols.map(({ decl, body }) => {
      const cyclomatic = body === undefined ? undefined : state.counter.valueOf(body);
      const open = state.openTypes.has(decl.qualifiedName) ? { ...decl, membersCut: true as const } : decl;
      return cyclomatic === undefined ? open : { ...open, cyclomatic };
    }),
    imports: state.imports,
    heritage: state.heritage,
    ...(state.cut ? { cut: true as const } : {}),
    ...(state.unreadableImport ? { unreadableImport: true as const } : {}),
    ...(state.unreadNames.size === 0 ? {} : { unreadNames: [...state.unreadNames].sort() }),
    ...(state.damagedNames.size === 0 ? {} : { damagedNames: [...state.damagedNames].sort() }),
    callSites: settleCalls(state),
    tests: state.tests.map((test) => {
      const cyclomatic = state.counter.valueOf(test.qualifiedName);
      return cyclomatic === undefined ? test : { ...test, cyclomatic };
    }),
    routes: state.routes,
    ...(state.routeCalls.length === 0 ? {} : { routeCalls: state.routeCalls }),
    topLevelNames: [...state.topLevelNames].sort(),
    topLevelProperties: [...state.topLevelProperties].sort(),
    typeAliases: [...state.typeAliases].sort(),
    ...(state.typeAliasTargets.length === 0 ? {} : { typeAliasTargets: state.typeAliasTargets }),
    ...(state.nestedTypeAliases.size === 0 ? {} : { nestedTypeAliases: [...state.nestedTypeAliases].sort() }),
    properties: state.properties,
    ...(state.extensionProperties.length === 0 ? {} : { extensionProperties: state.extensionProperties }),
    referencedNames: [...state.references].filter((name) => name !== "").sort(),
    warnings,
  };
}

/** What is not modelled; the list is part of the claimed capability level. */
export const KOTLIN_UNSUPPORTED_CONSTRUCTS: readonly string[] = [
  "kotlin-type-inference",
  "extension-receiver-resolution",
  "expect-actual-declarations",
  "inline-anonymous-route-handlers",
  "annotation-processors-and-generated-sources",
  "reflection-and-dynamic-dispatch",
  "calls-in-property-accessors-and-object-initializers",
  "route-paths-built-from-constants-or-templates",
  "kotest-data-driven-and-dynamic-test-names",
  "ktor-routes-built-in-loops-and-static-content",
  "two-members-on-one-line-of-a-class-body (the parser reports an error and the file is damaged)",
  "suspend-test-functions (JUnit 6 runs them, JUnit 5 does not)",
  "no-argument-calls-where-a-property-of-an-extension-function-type-has-the-name (Kotlin 2.x binds the property, Kotlin 1.9 the member)",
  "annotated-declarations-that-the-parser-reads-as-one-expression (an annotation class or stacked annotations, with the declaration after them; the file is damaged)",
  "testng-ignore-on-a-subclass-of-a-concrete-test-class (TestNG decides it by the order of the classes)",
  "overrides-whose-parameter-types-cannot-be-compared (type aliases, names the request does not declare)",
  "kotlin-test-engine (kotlin.test.Test is JUnit 5's, JUnit 4's or TestNG's by the classpath, and a test that only some of them run is a guess: a class that only @Nested lets Jupiter run, an inner class, a local class, an object, a class inside a private or protected class or under an abstract, sealed or interface class at the top level that no concrete top-level class extends, a protected, private or parameterized function, a function with an expression body (its type is not read, so it may return a value that no engine runs), a class that does not have exactly one public constructor without parameters, and every test of a class in which JUnit 4 rejects one test)",
  "testng-class-level-test-methods-that-kotlin-generates (property setters, companion @JvmStatic members)",
  "kotlin-jvm-method-names (a test whose JVM name is not its source name is a guess: an internal function is name$module, and so is an override that writes no visibility of an internal member, which is a guess when the member is not in the request, and under a class-level TestNG @Test it also decides whether the override is a test at all, which a protected one is not; @JvmName, a value class as a parameter or receiver gives name-hash, and a parameter of a type the request cannot see may be one; an extension function has no receiver in its name, a @JvmStatic function and a member of a value class are static)",
];

/** The Kotlin language support of the tree-sitter worker. */
export const kotlinSupport: LanguageSupport = {
  language: "kotlin",
  analyzerId: "kotlin-worker",
  grammarFile: "tree-sitter-kotlin.wasm",
  v8Flags: ["--liftoff-only", "--max-semi-space-size=4"],
  separator: ".",
  routeDetection: "kotlin-spring-annotation-and-ktor-dsl-routes",
  unsupportedConstructs: KOTLIN_UNSUPPORTED_CONSTRUCTS,
  outline: outlineKotlin,
};
