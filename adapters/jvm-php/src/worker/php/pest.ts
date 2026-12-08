/**
 * Pest tests: `test('adds numbers', function () {...})`, `it('adds zero', fn)` and `describe('Calc', function () { it('adds', fn); })` in a file named `*Test.php`.
 * Read from the parse tree as expression statements of the file (or of the closure of a `describe`), so a call in a comment, a string or a function body is no test.
 *
 * What Pest does with them (pestphp/pest 4, `TestCaseFactory`, `Str::evaluable`, `Str::describe`):
 * - the tests of a file are methods of one generated class named `P\` and the path of the file without its extension, the first character of the path in capitals, the
 *   directories separated by `\`, anything that is not a letter, a digit or a `\` taken out (`tests/Feature/UserTest.php` is `P\Tests\Feature\UserTest`);
 * - the method of a test is its description made evaluable: every `_` becomes `__`, every space `_`, every other character that is not a letter, a digit or `_` becomes `_`
 *   (a character above ASCII stays); `it('x')` has the description `it x`; a test in `describe('A')` has the description `` `A` → x ``, nested groups one `` `B` → `` each;
 * - `__pest_evaluable_` is put in front of the method name, and left out of the name emitted here.
 * The call is verified when it stands alone as a statement in a file without a namespace; a chained call (`->with(...)`, `->skip()`), a file that has a namespace (a function of that
 * namespace may be the one called) and a `describe` that is chained are `heuristic`. Calls inside the closures of the tests are not followed.
 */
import { codeChild, codeChildCount } from "../extras.js";
import type { TestDecl, TreeCursorLike, TreeNodeLike } from "../types.js";
import { warn, type PestScope, type PhpState } from "./state.js";
import { asciiLower, literalString } from "./syntax.js";

const TEST_FILE = /(?:^|\/)[^/]*Test\.php$/u;
const MAX_NAME_CHARS = 200;

/** The method name Pest gives a description, without its prefix (`Str::evaluable`). */
export function evaluable(description: string): string {
  return description
    .replace(/_/gu, "__")
    .replace(/ /gu, "_")
    .replace(/[^a-zA-Z0-9_\u0080-￿]/gu, "_");
}

/** The class Pest generates for a test file, or `undefined` for a file that is not under a directory or has no name that is read. */
export function pestClass(path: string): string | undefined {
  const slash = path.lastIndexOf("/");
  if (slash <= 0 || !TEST_FILE.test(path)) return undefined;
  const capital = `${path.charAt(0).toUpperCase()}${path.slice(1)}`;
  const base = capital.slice(slash + 1).replace(/\.php$/u, "");
  const dot = base.indexOf(".");
  const stem = dot < 0 ? base : base.slice(0, dot);
  const joined = `${capital.slice(0, slash)}/${stem}`.split("/").join("\\");
  const cleaned = joined.replace(/[^\p{L}\p{N}\\]/gu, "");
  return cleaned.startsWith("\\") || cleaned === "" ? undefined : `P\\${cleaned}`;
}

type Kind = "test" | "it" | "describe";

function kindOf(node: TreeNodeLike): Kind | undefined {
  const callee = node.childForFieldName("function");
  if (callee === null || callee.type !== "name") return undefined;
  const name = asciiLower(callee.text);
  return name === "test" || name === "it" || name === "describe" ? name : undefined;
}

/** The two arguments of a Pest call: a literal description and a closure; `undefined` when they are not written that way. */
function arguments_(node: TreeNodeLike): { readonly description: string; readonly closure: TreeNodeLike } | undefined {
  const list = node.childForFieldName("arguments");
  if (list === null || codeChildCount(list) !== 2) return undefined;
  const values: TreeNodeLike[] = [];
  for (let at = 0; at < 2; at += 1) {
    const item = codeChild(list, at);
    if (item === null || item.type !== "argument" || item.childForFieldName("name") !== null) return undefined;
    const value = codeChild(item, 0);
    if (value === null) return undefined;
    values.push(value);
  }
  const description = literalString(values[0]);
  const closure = values[1];
  if (description === undefined || closure === undefined || (closure.type !== "anonymous_function" && closure.type !== "arrow_function")) return undefined;
  return { description, closure };
}

/** How many calls of a chain the call at `depth` is the start of, and whether the whole chain is an expression statement. */
function chainOf(state: PhpState, depth: number): { readonly links: number; readonly statement: number } {
  let at = depth - 1;
  let links = 0;
  while (state.kinds[at] === "member_call_expression") {
    links += 1;
    at -= 1;
  }
  return { links, statement: state.kinds[at] === "expression_statement" ? at : -1 };
}

/** The describe scope that holds the statement at `statement`, `null` for a statement of the file, `undefined` for any other place. */
function holder(state: PhpState, statement: number): PestScope | null | undefined {
  const parent = state.kinds[statement - 1];
  if (parent === "program") return null;
  if (parent !== "compound_statement" || state.kinds[statement - 2] !== "anonymous_function") return undefined;
  const scope = state.pestScopes[state.pestScopes.length - 1];
  return scope !== undefined && scope.closureAt === state.closureStarts[state.closureStarts.length - 1] ? scope : undefined;
}

/** Called for every function call; reads Pest `test`, `it` and `describe` statements. */
export function enterPest(state: PhpState, cursor: TreeCursorLike, depth: number): void {
  const node = cursor.currentNode;
  const kind = kindOf(node);
  if (kind === undefined || !TEST_FILE.test(state.file.path)) return;
  const { links, statement } = chainOf(state, depth);
  const where = statement < 0 ? undefined : holder(state, statement);
  const scopes = state.pestScopes;
  // A `describe` or a test that is not a statement of the file or of a describe closure (in a function, a condition or an argument) is not a test of the file.
  if (where === undefined) return;
  const read = arguments_(node);
  const surround = where === null ? [] : scopes;
  const sure = surround.every((scope) => scope.sure) && links === 0 && state.namespace === "";
  if (kind === "describe") {
    if (read === undefined || read.closure.type !== "anonymous_function") {
      warn(state, `line ${node.startPosition.row + 1}: a describe call is not a literal description and a closure; the tests in it were skipped`);
      scopes.push({ closureAt: -1, label: undefined, sure: false });
    } else scopes.push({ closureAt: read.closure.startIndex, label: read.description, sure });
    state.leaves.push({ depth, run: () => void scopes.pop() });
    return;
  }
  if (read === undefined) {
    warn(state, `line ${node.startPosition.row + 1}: a Pest test is not a literal description and a closure; it was skipped`);
    return;
  }
  const labels = surround.map((scope) => scope.label);
  if (labels.includes(undefined) || read.description.length > MAX_NAME_CHARS) return;
  const own = kind === "it" ? `it ${read.description}` : read.description;
  const description = [...labels.map((label) => `\`${label}\` → `), own].join("");
  const owner = pestClass(state.file.path);
  if (owner === undefined) return;
  const name = evaluable(description);
  const qualifiedName = `${owner}.${name}`;
  if (state.tests.some((test) => test.qualifiedName === qualifiedName)) return;
  const decl: TestDecl = {
    qualifiedName,
    name,
    span: { startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1 },
    framework: "pest",
    classification: sure ? "verified" : "heuristic",
    replaces: false,
  };
  state.tests.push(decl);
}
