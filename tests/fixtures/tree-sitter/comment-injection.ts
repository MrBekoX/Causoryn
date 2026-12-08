/**
 * Writes comments between the tokens of a source, to test that a decision of the worker does not read a comment. A comment is a tree-sitter extra: a named node that may stand between
 * any two tokens of any rule, so `a.b(c)` is the same code as `a /* x *\/ . /* x *\/ b /* x *\/ ( /* x *\/ c /* x *\/ ) /* x *\/`. The injection is checked against the parse: a comment goes
 * where the grammar takes it as an extra, so the tree of the code (the nodes that are no extras) stays the one of the original.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { Language, Parser, type Node } from "web-tree-sitter";
import { WORKER_DIST_DIR } from "../../helpers/tree-sitter-worker-process.js";

export type InjectionLanguage = "java" | "kotlin" | "php";

/**
 * Where a comment goes: after a token, before it, or both; `line` writes a line comment (`// c` or `# c`, then a newline) after a token; `flood` writes `FLOOD` block comments after a token, more
 * than the window of any positional read of the worker (the widest reads a dozen children), so a read that counts comments among the children it looks at is moved out of its window.
 */
export type InjectionMode = "block" | "both" | "line" | "flood";

/** How many comments `flood` writes at a point. */
export const FLOOD = 13;

/** Token types that no comment may be written inside or next to: strings and templates are text, tags and variable names are one token to the lexer. */
const NO_COMMENT_INSIDE = /string|template|heredoc|nowdoc|character|text|php_tag|php_end_tag|variable_name|comment|escape|interpolation|shell|use_site_target|label/u;

const parsers = new Map<InjectionLanguage, Promise<Parser>>();

async function parserOf(language: InjectionLanguage): Promise<Parser> {
  let parser = parsers.get(language);
  if (parser === undefined) {
    parser = (async () => {
      const dir = path.join(WORKER_DIST_DIR, "tree-sitter");
      await Parser.init({ wasmBinary: readFileSync(path.join(dir, "web-tree-sitter.wasm")) });
      const instance = new Parser();
      instance.setLanguage(await Language.load(readFileSync(path.join(dir, `tree-sitter-${language}.wasm`))));
      return instance;
    })();
    parsers.set(language, parser);
  }
  return parser;
}

/** The shape of the code of a tree: the type and depth of every node that is no extra, in document order. */
function skeleton(root: Node): string {
  const out: string[] = [];
  const cursor = root.walk();
  let done = false;
  while (!done) {
    const node = cursor.currentNode;
    if (!node.isExtra) out.push(`${node.type}:${cursor.currentDepth}`);
    if (cursor.gotoFirstChild()) continue;
    while (!cursor.gotoNextSibling()) {
      if (!cursor.gotoParent()) {
        done = true;
        break;
      }
    }
  }
  return out.join(" ");
}

/** One place a comment can go: the offset in the source and the token it follows or precedes. */
export interface CommentPoint {
  readonly offset: number;
  readonly token: string;
  readonly kind: "after" | "before";
}

function tokens(language: InjectionLanguage, root: Node): Node[] {
  const found: Node[] = [];
  const stack: string[] = [];
  const cursor = root.walk();
  let done = false;
  while (!done) {
    const node = cursor.currentNode;
    stack[cursor.currentDepth] = node.type;
    if (node.childCount === 0 && !node.isExtra && !node.isMissing && node.endIndex > node.startIndex && !(language === "kotlin" && node.text === "@")) {
      let skip = false;
      for (let depth = 0; depth <= cursor.currentDepth; depth += 1) if (NO_COMMENT_INSIDE.test(stack[depth] ?? "")) skip = true;
      if (!skip) found.push(node);
    }
    if (cursor.gotoFirstChild()) continue;
    while (!cursor.gotoNextSibling()) {
      if (!cursor.gotoParent()) {
        done = true;
        break;
      }
    }
  }
  return found;
}

function commentOf(language: InjectionLanguage, mode: InjectionMode): string {
  if (mode === "line") return language === "php" ? " # c\n" : " // c\n";
  return mode === "flood" ? " /**/".repeat(FLOOD) : " /**/";
}

function insert(source: string, offsets: readonly number[], comment: string): string {
  let out = "";
  let last = 0;
  for (const offset of [...offsets].sort((a, b) => a - b)) {
    out += source.slice(last, offset) + comment;
    last = offset;
  }
  return out + source.slice(last);
}

/** The points of `source` where one comment keeps the tree of the code (a point where it would not, such as after the `@` of a Kotlin annotation, is not a point). */
export async function commentPoints(language: InjectionLanguage, source: string, mode: InjectionMode = "block"): Promise<CommentPoint[]> {
  const parser = await parserOf(language);
  const tree = parser.parse(source);
  if (tree === null) throw new Error("the source did not parse");
  const original = skeleton(tree.rootNode);
  const comment = commentOf(language, mode);
  const points: CommentPoint[] = [];
  for (const token of tokens(language, tree.rootNode)) {
    const candidates: CommentPoint[] = [{ offset: token.endIndex, token: token.text, kind: "after" }];
    if (mode === "both") candidates.push({ offset: token.startIndex, token: token.text, kind: "before" });
    for (const point of candidates) {
      // A point is kept when the comments of the points kept so far and this one still leave the tree of the code as it is (two comments can break what one does not, as a line comment does).
      const changed = parser.parse(insert(source, [...points, point].map((kept) => kept.offset), comment));
      if (changed !== null && skeleton(changed.rootNode) === original) points.push(point);
      changed?.delete();
    }
  }
  tree.delete();
  return points;
}

/** `source` with a comment at every one of `points` (all of them when omitted); the result must have the tree of the code of `source`, which is checked. */
export async function withComments(language: InjectionLanguage, source: string, mode: InjectionMode, points?: readonly CommentPoint[]): Promise<string> {
  const parser = await parserOf(language);
  const chosen = points ?? (await commentPoints(language, source, mode));
  const out = insert(source, chosen.map((point) => point.offset), commentOf(language, mode));
  const before = parser.parse(source);
  const after = parser.parse(out);
  const same = before !== null && after !== null && skeleton(before.rootNode) === skeleton(after.rootNode);
  before?.delete();
  after?.delete();
  if (!same) throw new Error("the comments changed the tree of the code, so the comparison would be about another program");
  return out;
}

/** The text around an offset, for a failure message. */
export function around(source: string, offset: number): string {
  return JSON.stringify(source.slice(Math.max(0, offset - 24), offset) + "|" + source.slice(offset, offset + 24));
}
