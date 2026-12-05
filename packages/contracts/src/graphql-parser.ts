import { Buffer } from "node:buffer";

import { ContractDiscoveryError } from "./errors.js";
import { GraphqlLexer, type GraphqlToken } from "./graphql-lexer.js";
import { assertSpecSize } from "./parse-safety.js";
import { MAX_TEXT_NESTING } from "./spec-limits.js";

/**
 * GraphQL SDL parser (GraphQL specification, October 2021, sections 3 "Type
 * System" and 2 "Language"). Hand-written recursive descent with ONE token of
 * lookahead over the pull-based {@link GraphqlLexer}: no regular expressions,
 * no backtracking, so work is linear in the input.
 *
 * Bounds (consistent with the other formats):
 * - input size: {@link MAX_SPEC_BYTES} UTF-8 bytes -> `contracts/limit-exceeded`;
 * - nesting (list types, default / directive values, executable selection
 *   sets): {@link MAX_TEXT_NESTING} -> `contracts/depth-exceeded`; recursion is
 *   therefore at most that deep;
 * - any syntax error -> `contracts/spec-invalid` with line/column and a fixed
 *   description, never source text.
 *
 * Documented slice: descriptions and directives are parsed and discarded;
 * default values are parsed (to find their end) and only their presence is
 * kept; directive definitions are recognised, not modelled. Executable
 * definitions (operations, fragments) are skipped with balanced-bracket
 * scanning and only counted. The legacy comma form `implements A, B` (removed
 * from the spec) is rejected: commas are ignored tokens, so it reads as an
 * unexpected name.
 */

export interface GraphqlInputValueNode {
  readonly name: string;
  /** Normalised type reference without blanks, e.g. `[Int!]!`. */
  readonly type: string;
  readonly hasDefault: boolean;
  readonly line: number;
  readonly endLine: number;
}

export interface GraphqlFieldNode {
  readonly name: string;
  readonly type: string;
  readonly args: readonly GraphqlInputValueNode[];
  readonly line: number;
  readonly endLine: number;
}

interface NamedNode {
  readonly name: string;
  /** `extend ...` form. */
  readonly extension: boolean;
  /** Line of the defining keyword (`type`, or `extend` for extensions). */
  readonly line: number;
  /** Line of the closing token of the definition. */
  readonly endLine: number;
}

export interface GraphqlObjectNode extends NamedNode {
  readonly kind: "object" | "interface";
  readonly interfaces: readonly string[];
  readonly fields: readonly GraphqlFieldNode[];
}

export interface GraphqlInputNode extends NamedNode {
  readonly kind: "input";
  readonly fields: readonly GraphqlInputValueNode[];
}

export interface GraphqlEnumNode extends NamedNode {
  readonly kind: "enum";
  readonly values: readonly string[];
}

export interface GraphqlUnionNode extends NamedNode {
  readonly kind: "union";
  readonly members: readonly string[];
}

export interface GraphqlScalarNode extends NamedNode {
  readonly kind: "scalar";
}

export interface GraphqlSchemaNode {
  readonly kind: "schema";
  readonly extension: boolean;
  readonly line: number;
  readonly endLine: number;
  readonly operations: readonly { readonly operation: "query" | "mutation" | "subscription"; readonly typeName: string }[];
}

export interface GraphqlDirectiveNode {
  readonly kind: "directive";
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
}

export type GraphqlDefinitionNode =
  | GraphqlObjectNode
  | GraphqlInputNode
  | GraphqlEnumNode
  | GraphqlUnionNode
  | GraphqlScalarNode
  | GraphqlSchemaNode
  | GraphqlDirectiveNode;

export interface GraphqlDocument {
  readonly definitions: readonly GraphqlDefinitionNode[];
  /** Operations and fragments that were skipped (they are not contracts). */
  readonly executableSkipped: number;
}

const OPERATION_TYPES = new Set(["query", "mutation", "subscription"]);
const EXECUTABLE_KEYWORDS = new Set(["query", "mutation", "subscription", "fragment"]);

class GraphqlParser {
  readonly #lexer: GraphqlLexer;
  #token: GraphqlToken;
  #lastEndLine = 1;
  #executableSkipped = 0;

  constructor(text: string) {
    this.#lexer = new GraphqlLexer(text);
    this.#token = this.#lexer.next();
  }

  /* -- token helpers --------------------------------------------------- */

  #fail(description: string): never {
    return this.#lexer.fail(description, this.#token.line, this.#token.column);
  }

  #tooDeep(): never {
    throw new ContractDiscoveryError(
      "contracts/depth-exceeded",
      `GraphQL nesting depth limit exceeded (> ${String(MAX_TEXT_NESTING)}) at line ${String(this.#token.line)}, column ${String(this.#token.column)}`,
    );
  }

  #advance(): GraphqlToken {
    const consumed = this.#token;
    this.#lastEndLine = consumed.endLine;
    this.#token = this.#lexer.next();
    return consumed;
  }

  #isPunct(value: string): boolean {
    return this.#token.kind === "punct" && this.#token.value === value;
  }

  #isName(value?: string): boolean {
    return this.#token.kind === "name" && (value === undefined || this.#token.value === value);
  }

  #skipPunct(value: string): boolean {
    if (!this.#isPunct(value)) return false;
    this.#advance();
    return true;
  }

  #expectPunct(value: string): void {
    if (!this.#skipPunct(value)) this.#fail(`expected "${value}"`);
  }

  #expectName(): string {
    if (this.#token.kind !== "name") this.#fail("expected a name");
    return this.#advance().value;
  }

  #expectKeyword(value: string): void {
    if (!this.#isName(value)) this.#fail(`expected "${value}"`);
    this.#advance();
  }

  #skipDescription(): boolean {
    if (this.#token.kind !== "string" && this.#token.kind !== "blockString") return false;
    this.#advance();
    return true;
  }

  /* -- types, values, directives -------------------------------------- */

  #parseType(depth: number): string {
    if (depth > MAX_TEXT_NESTING) this.#tooDeep();
    let text: string;
    if (this.#skipPunct("[")) {
      text = `[${this.#parseType(depth + 1)}]`;
      this.#expectPunct("]");
    } else {
      text = this.#expectName();
    }
    return this.#skipPunct("!") ? `${text}!` : text;
  }

  #parseValue(depth: number): void {
    if (depth > MAX_TEXT_NESTING) this.#tooDeep();
    const token = this.#token;
    if (token.kind === "punct") {
      if (token.value === "$") {
        this.#advance();
        this.#expectName();
        return;
      }
      if (token.value === "[") {
        this.#advance();
        while (!this.#isPunct("]")) this.#parseValue(depth + 1);
        this.#advance();
        return;
      }
      if (token.value === "{") {
        this.#advance();
        while (!this.#isPunct("}")) {
          this.#expectName();
          this.#expectPunct(":");
          this.#parseValue(depth + 1);
        }
        this.#advance();
        return;
      }
      this.#fail("expected a value");
    }
    if (token.kind === "eof") this.#fail("unexpected end of document");
    this.#advance();
  }

  #skipDirectives(): void {
    while (this.#skipPunct("@")) {
      this.#expectName();
      if (this.#skipPunct("(")) {
        do {
          this.#expectName();
          this.#expectPunct(":");
          this.#parseValue(0);
        } while (!this.#isPunct(")"));
        this.#advance();
      }
    }
  }

  /* -- members --------------------------------------------------------- */

  #parseInputValue(): GraphqlInputValueNode {
    this.#skipDescription();
    const line = this.#token.line;
    const name = this.#expectName();
    this.#expectPunct(":");
    const type = this.#parseType(0);
    let hasDefault = false;
    if (this.#skipPunct("=")) {
      hasDefault = true;
      this.#parseValue(0);
    }
    this.#skipDirectives();
    return { name, type, hasDefault, line, endLine: this.#lastEndLine };
  }

  /** `( InputValueDefinition+ )`; empty when the next token is not `(`. */
  #parseArguments(): GraphqlInputValueNode[] {
    const args: GraphqlInputValueNode[] = [];
    if (!this.#skipPunct("(")) return args;
    do {
      args.push(this.#parseInputValue());
    } while (!this.#isPunct(")"));
    this.#advance();
    return args;
  }

  #parseField(): GraphqlFieldNode {
    this.#skipDescription();
    const line = this.#token.line;
    const name = this.#expectName();
    const args = this.#parseArguments();
    this.#expectPunct(":");
    const type = this.#parseType(0);
    this.#skipDirectives();
    return { name, type, args, line, endLine: this.#lastEndLine };
  }

  #parseImplements(): string[] {
    const interfaces: string[] = [];
    if (!this.#isName("implements")) return interfaces;
    this.#advance();
    this.#skipPunct("&");
    interfaces.push(this.#expectName());
    while (this.#skipPunct("&")) interfaces.push(this.#expectName());
    return interfaces;
  }

  /** `{ Member+ }` when the next token is `{`; the member parser reads one member. */
  #parseBlock<T>(parseMember: () => T): T[] {
    const members: T[] = [];
    if (!this.#skipPunct("{")) return members;
    do {
      members.push(parseMember());
    } while (!this.#isPunct("}"));
    this.#advance();
    return members;
  }

  /* -- definitions ----------------------------------------------------- */

  #parseObjectLike(kind: "object" | "interface", extension: boolean, line: number): GraphqlObjectNode {
    this.#advance(); // type | interface
    const name = this.#expectName();
    const interfaces = this.#parseImplements();
    this.#skipDirectives();
    const fields = this.#parseBlock(() => this.#parseField());
    return { kind, name, extension, interfaces, fields, line, endLine: this.#lastEndLine };
  }

  #parseInput(extension: boolean, line: number): GraphqlInputNode {
    this.#advance();
    const name = this.#expectName();
    this.#skipDirectives();
    const fields = this.#parseBlock(() => this.#parseInputValue());
    return { kind: "input", name, extension, fields, line, endLine: this.#lastEndLine };
  }

  #parseEnum(extension: boolean, line: number): GraphqlEnumNode {
    this.#advance();
    const name = this.#expectName();
    this.#skipDirectives();
    const values = this.#parseBlock(() => {
      this.#skipDescription();
      const value = this.#expectName();
      if (value === "true" || value === "false" || value === "null") {
        this.#fail("an enum value must not be true, false or null");
      }
      this.#skipDirectives();
      return value;
    });
    return { kind: "enum", name, extension, values, line, endLine: this.#lastEndLine };
  }

  #parseUnion(extension: boolean, line: number): GraphqlUnionNode {
    this.#advance();
    const name = this.#expectName();
    this.#skipDirectives();
    const members: string[] = [];
    if (this.#skipPunct("=")) {
      this.#skipPunct("|");
      members.push(this.#expectName());
      while (this.#skipPunct("|")) members.push(this.#expectName());
    }
    return { kind: "union", name, extension, members, line, endLine: this.#lastEndLine };
  }

  #parseScalar(extension: boolean, line: number): GraphqlScalarNode {
    this.#advance();
    const name = this.#expectName();
    this.#skipDirectives();
    return { kind: "scalar", name, extension, line, endLine: this.#lastEndLine };
  }

  #parseSchema(extension: boolean, line: number): GraphqlSchemaNode {
    this.#advance();
    this.#skipDirectives();
    const operations = this.#parseBlock(() => {
      this.#skipDescription();
      const operation = this.#expectName();
      if (!OPERATION_TYPES.has(operation)) this.#fail('expected "query", "mutation" or "subscription"');
      this.#expectPunct(":");
      return { operation: operation as "query" | "mutation" | "subscription", typeName: this.#expectName() };
    });
    return { kind: "schema", extension, operations, line, endLine: this.#lastEndLine };
  }

  #parseDirectiveDefinition(line: number): GraphqlDirectiveNode {
    this.#advance();
    this.#expectPunct("@");
    const name = this.#expectName();
    this.#parseArguments();
    if (this.#isName("repeatable")) this.#advance();
    this.#expectKeyword("on");
    this.#skipPunct("|");
    this.#expectName();
    while (this.#skipPunct("|")) this.#expectName();
    return { kind: "directive", name, line, endLine: this.#lastEndLine };
  }

  /** Skips one operation / fragment / anonymous query by balanced bracket scanning. */
  #skipExecutable(): void {
    let nesting = 0;
    let inSelection = false;
    for (;;) {
      const token = this.#token;
      if (token.kind === "eof") this.#fail("unexpected end of document in an operation");
      if (token.kind === "punct") {
        if (token.value === "{" || token.value === "(" || token.value === "[") {
          if (token.value === "{" && nesting === 0) inSelection = true;
          nesting += 1;
          if (nesting > MAX_TEXT_NESTING) this.#tooDeep();
        } else if (token.value === "}" || token.value === ")" || token.value === "]") {
          if (nesting === 0) this.#fail("unbalanced closing bracket");
          nesting -= 1;
        }
      }
      this.#advance();
      if (inSelection && nesting === 0) break;
    }
    this.#executableSkipped += 1;
  }

  #parseDefinition(): GraphqlDefinitionNode | undefined {
    const hasDescription = this.#skipDescription();
    const token = this.#token;
    const line = token.line;
    if (token.kind === "punct" && token.value === "{") {
      if (hasDescription) this.#fail("a description is not allowed before an operation");
      this.#skipExecutable();
      return undefined;
    }
    if (token.kind !== "name") this.#fail("expected a definition");
    const keyword = token.value;
    if (EXECUTABLE_KEYWORDS.has(keyword)) {
      if (hasDescription) this.#fail("a description is not allowed before an operation");
      this.#skipExecutable();
      return undefined;
    }
    if (keyword === "extend") {
      if (hasDescription) this.#fail("a description is not allowed before extend");
      this.#advance();
      if (this.#token.kind !== "name") this.#fail("expected a definition keyword after extend");
      return this.#parseTypeSystem(this.#token.value, true, line);
    }
    return this.#parseTypeSystem(keyword, false, line);
  }

  #parseTypeSystem(keyword: string, extension: boolean, line: number): GraphqlDefinitionNode {
    switch (keyword) {
      case "schema":
        return this.#parseSchema(extension, line);
      case "scalar":
        return this.#parseScalar(extension, line);
      case "type":
        return this.#parseObjectLike("object", extension, line);
      case "interface":
        return this.#parseObjectLike("interface", extension, line);
      case "union":
        return this.#parseUnion(extension, line);
      case "enum":
        return this.#parseEnum(extension, line);
      case "input":
        return this.#parseInput(extension, line);
      case "directive":
        if (extension) this.#fail("a directive definition cannot be extended");
        return this.#parseDirectiveDefinition(line);
      default:
        return this.#fail(extension ? "expected a definition keyword after extend" : "expected a definition keyword");
    }
  }

  parseDocument(): GraphqlDocument {
    const definitions: GraphqlDefinitionNode[] = [];
    while (this.#token.kind !== "eof") {
      const definition = this.#parseDefinition();
      if (definition !== undefined) definitions.push(definition);
    }
    return { definitions, executableSkipped: this.#executableSkipped };
  }
}

/**
 * Parses SDL text into a bounded syntax tree. Throws `ContractDiscoveryError`
 * (`contracts/limit-exceeded`, `contracts/depth-exceeded`,
 * `contracts/spec-invalid`); messages contain no source text.
 */
export function parseGraphqlSdl(text: string): GraphqlDocument {
  if (typeof text !== "string") {
    throw new ContractDiscoveryError("contracts/invalid-input", "text must be a string");
  }
  assertSpecSize(Buffer.byteLength(text, "utf8"));
  return new GraphqlParser(text).parseDocument();
}
