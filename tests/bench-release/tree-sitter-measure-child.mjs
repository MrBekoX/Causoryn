/**
 * One measurement scenario of tests/bench-release/tree-sitter-jvm-php-measure.test.ts, run in a
 * fresh Node process so that peak memory and crashes are attributable to exactly one scenario.
 *
 * Usage: node tree-sitter-measure-child.mjs <json spec>
 * The spec is `{ scenario, language, grammarsDir, ... }`; one JSON result line goes to stdout.
 *
 * The runtime and the grammars are loaded from bytes (`Parser.init({ wasmBinary })`,
 * `Language.load(Uint8Array)`): no file path reaches the Emscripten loader, no network is used
 * (`fetch` is replaced by a counter that throws), and the grammar files are only ever read as data
 * and handed to web-tree-sitter.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const spec = JSON.parse(process.argv[2] ?? "{}");
const require = createRequire(import.meta.url);

// V8 flags the scenario asks for, set before any WebAssembly module is compiled (the alternative to
// passing them on the command line of the child).
if (Array.isArray(spec.v8Flags)) {
  const v8 = await import("node:v8");
  for (const flag of spec.v8Flags) v8.setFlagsFromString(flag);
}

let fetchCalls = 0;
globalThis.fetch = () => {
  fetchCalls += 1;
  throw new Error("network is not allowed in the measurement");
};

const GRAMMAR_FILES = {
  java: "tree-sitter-java.wasm",
  kotlin: "tree-sitter-kotlin.wasm",
  php: "tree-sitter-php.wasm",
};

function nowMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

function mib(bytes) {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

function memorySnapshot() {
  const usage = process.memoryUsage();
  return {
    rssMiB: mib(usage.rss),
    arrayBuffersMiB: mib(usage.arrayBuffers),
    heapUsedMiB: mib(usage.heapUsed),
    maxRssMiB: mib(process.resourceUsage().maxRSS * 1024),
  };
}

// ---------------------------------------------------------------------------------------------
// Source generators (deterministic; no randomness)
// ---------------------------------------------------------------------------------------------

const SMALL = {
  java: `package com.example.shop;

import java.util.List;
import java.util.ArrayList;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import org.junit.jupiter.api.Test;

public interface Auditable {
    void audit(Order order);
}

@RestController
public class OrderController extends BaseController implements Auditable, java.io.Serializable {
    private final OrderService service;

    public OrderController(OrderService service) {
        this.service = service;
    }

    @GetMapping("/orders/{id}")
    public Order get(long id) {
        Order order = service.find(id);
        if (order == null) {
            throw new IllegalStateException("missing " + id);
        }
        for (int k = 0; k < 3; k++) {
            audit(order);
        }
        return order;
    }

    @Override
    public void audit(Order order) {
        List<String> notes = new ArrayList<>();
        notes.add(order.toString());
    }
}

class OrderControllerTest {
    @Test
    void getsAnOrder() {
        new OrderController(null).get(1L);
    }
}
`,
  kotlin: `package com.example.shop

import io.ktor.server.routing.get
import io.ktor.server.routing.routing
import io.kotest.core.spec.style.StringSpec

interface Auditable {
    fun audit(order: Order)
}

data class Order(val id: Long, val total: Int)

object Defaults {
    const val LIMIT = 10
}

class OrderService(private val repo: OrderRepository) : BaseService(), Auditable {
    fun find(id: Long): Order? {
        val order = repo.get(id)
        if (order == null) {
            return null
        }
        for (k in 0..3) {
            audit(order)
        }
        return order
    }

    override fun audit(order: Order) {
        println(order)
    }
}

fun Application.module() {
    routing {
        get("/orders/{id}") {
            call.respondText("ok")
        }
    }
}

class OrderServiceTest : StringSpec({
    "finds an order" {
        OrderService(FakeRepo()).find(1L)
    }
})
`,
  php: `<?php

namespace App\\Http\\Controllers;

use App\\Services\\OrderService;
use Illuminate\\Support\\Facades\\Route;
use PHPUnit\\Framework\\TestCase;

interface Auditable
{
    public function audit(Order $order): void;
}

trait Loggable
{
    public function log(string $message): void
    {
        error_log($message);
    }
}

class OrderController extends BaseController implements Auditable
{
    use Loggable;

    public function __construct(private OrderService $service)
    {
    }

    public function show(int $id): Order
    {
        $order = $this->service->find($id);
        if ($order === null) {
            throw new \\RuntimeException("missing $id");
        }
        foreach ([1, 2, 3] as $k) {
            $this->audit($order);
        }
        return $order;
    }

    public function audit(Order $order): void
    {
        $this->log((string) $order->id);
    }
}

Route::get('/orders/{id}', [OrderController::class, 'show']);

class OrderControllerTest extends TestCase
{
    public function testShowReturnsAnOrder(): void
    {
        $this->assertNotNull((new OrderController(new OrderService()))->show(1));
    }
}
`,
};

const BLOCK = {
  java: (i) => `
@RestController
public class OrderController${i} extends BaseController implements Auditable, java.io.Serializable {
    private final OrderService service;

    public OrderController${i}(OrderService service) {
        this.service = service;
    }

    @GetMapping("/orders${i}/{id}")
    public Order get(long id) {
        Order order = service.find(id);
        if (order == null) {
            throw new IllegalStateException("missing " + id);
        }
        for (int k = 0; k < 3; k++) {
            audit(order);
        }
        return order;
    }

    @Override
    public void audit(Order order) {
        List<String> notes = new ArrayList<>();
        notes.add(order.toString());
    }
}
`,
  kotlin: (i) => `
class OrderService${i}(private val repo: OrderRepository) : BaseService(), Auditable {
    fun find(id: Long): Order? {
        val order = repo.get(id)
        if (order == null) {
            return null
        }
        for (k in 0..3) {
            audit(order)
        }
        return order
    }

    override fun audit(order: Order) {
        println(order)
    }
}
`,
  php: (i) => `
class OrderController${i} extends BaseController implements Auditable
{
    use Loggable;

    public function __construct(private OrderService $service)
    {
    }

    public function show(int $id): Order
    {
        $order = $this->service->find($id);
        if ($order === null) {
            throw new \\RuntimeException("missing $id");
        }
        foreach ([1, 2, 3] as $k) {
            $this->audit($order);
        }
        return $order;
    }

    public function audit(Order $order): void
    {
        $this->log((string) $order->id);
    }
}
`,
};

const HEADER = {
  java: "package com.example.big;\n\nimport java.util.List;\nimport java.util.ArrayList;\n",
  kotlin: "package com.example.big\n\nimport java.util.List\n",
  php: "<?php\n\nnamespace App\\Big;\n\nuse App\\Services\\OrderService;\n",
};

/** About `targetBytes` UTF-8 bytes of realistic declarations in one file. */
function generateLarge(language, targetBytes) {
  const parts = [HEADER[language]];
  let size = Buffer.byteLength(parts[0], "utf8");
  for (let i = 0; size < targetBytes; i += 1) {
    const block = BLOCK[language](i);
    parts.push(block);
    size += Buffer.byteLength(block, "utf8");
  }
  return parts.join("");
}

/** A hostile shape of depth `n`, wrapped so that the file is otherwise valid for its language. */
function generateDeep(language, shape, n) {
  const open = (s) => s.repeat(n);
  if (language === "java") {
    const body =
      shape === "parens"
        ? `int x = ${open("(")}1${open(")")};`
        : shape === "blocks"
          ? `${open("{")}${open("}")}`
          : shape === "chain"
            ? `int x = 1${" + 1".repeat(n)};`
            : `int[] x = ${open("{")}${open("}")};`;
    return `class A {\n  void f() {\n    ${body}\n  }\n}\n`;
  }
  if (language === "kotlin") {
    const body =
      shape === "parens"
        ? `val x = ${open("(")}1${open(")")}`
        : shape === "blocks"
          ? `${open("{ ")}${open("}")}`
          : shape === "chain"
            ? `val x = 1${" + 1".repeat(n)}`
            : `val x = ${open("listOf(")}1${open(")")}`;
    return `class A {\n  fun f() {\n    ${body}\n  }\n}\n`;
  }
  const body =
    shape === "parens"
      ? `$x = ${open("(")}1${open(")")};`
      : shape === "blocks"
        ? `${open("{")}${open("}")}`
        : shape === "chain"
          ? `$x = 1${" . 1".repeat(n)};`
          : `$x = ${open("[")}1${open("]")};`;
  return `<?php\nfunction f() {\n  ${body}\n}\n`;
}

// ---------------------------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------------------------

async function loadTreeSitter(memory) {
  const started = nowMs();
  const ts = await import("web-tree-sitter");
  const importMs = nowMs() - started;
  const coreBytes = readFileSync(require.resolve("web-tree-sitter/web-tree-sitter.wasm"));
  const initStarted = nowMs();
  const options = { wasmBinary: coreBytes };
  if (memory !== undefined) {
    options.wasmMemory = new WebAssembly.Memory({
      initial: memory.initialPages,
      maximum: memory.maximumPages,
    });
  }
  await ts.Parser.init(options);
  const initMs = nowMs() - initStarted;
  return { ts, importMs, initMs };
}

async function loadGrammar(ts, grammarsDir, language) {
  const bytes = readFileSync(path.join(grammarsDir, GRAMMAR_FILES[language]));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const started = nowMs();
  const lang = await ts.Language.load(new Uint8Array(bytes));
  const loadMs = nowMs() - started;
  return { lang, loadMs, sha256, byteLength: bytes.length };
}

/** Iterative walk (no recursion): node count, error nodes, maximum depth, top-level named types. */
function walk(tree) {
  const started = nowMs();
  const cursor = tree.walk();
  let nodes = 0;
  let errors = 0;
  let missing = 0;
  let depth = 0;
  let maxDepth = 0;
  const kinds = new Map();
  for (;;) {
    const node = cursor.currentNode;
    nodes += 1;
    if (node.type === "ERROR") errors += 1;
    if (node.isMissing) missing += 1;
    if (depth === 1 && node.isNamed) kinds.set(node.type, (kinds.get(node.type) ?? 0) + 1);
    if (cursor.gotoFirstChild()) {
      depth += 1;
      if (depth > maxDepth) maxDepth = depth;
      continue;
    }
    while (!cursor.gotoNextSibling()) {
      if (!cursor.gotoParent()) {
        cursor.delete();
        return {
          nodes,
          errors,
          missing,
          maxDepth,
          walkMs: nowMs() - started,
          topLevel: Object.fromEntries([...kinds.entries()].sort()),
        };
      }
      depth -= 1;
    }
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function describeError(error) {
  const e = error instanceof Error ? error : new Error(String(error));
  return { name: e.name, message: e.message.slice(0, 200) };
}

// ---------------------------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------------------------

async function scenario(spec) {
  const baseline = memorySnapshot();
  const startedAt = nowMs();
  const { ts, importMs, initMs } = await loadTreeSitter(spec.memory);
  const afterInit = memorySnapshot();
  const grammar = await loadGrammar(ts, spec.grammarsDir, spec.language);
  const afterLoad = memorySnapshot();
  const parser = new ts.Parser();
  parser.setLanguage(grammar.lang);

  const abi = {
    languageAbiVersion: grammar.lang.abiVersion,
    runtimeLanguageVersion: ts.LANGUAGE_VERSION,
    runtimeMinCompatibleVersion: ts.MIN_COMPATIBLE_VERSION,
    nodeTypeCount: grammar.lang.nodeTypeCount,
    compatible:
      grammar.lang.abiVersion >= ts.MIN_COMPATIBLE_VERSION &&
      grammar.lang.abiVersion <= ts.LANGUAGE_VERSION,
  };
  const loaded = {
    grammarSha256: grammar.sha256,
    grammarBytes: grammar.byteLength,
    nodeImportMs: round(importMs),
    runtimeInitMs: round(initMs),
    languageLoadMs: round(grammar.loadMs),
    memoryBaseline: baseline,
    memoryAfterRuntimeInit: afterInit,
    memoryAfterLanguageLoad: afterLoad,
  };

  switch (spec.scenario) {
    case "init": {
      const tree = parser.parse(SMALL[spec.language]);
      const result = { abi, loaded, smoke: tree === null ? null : walk(tree) };
      tree?.delete();
      return finish(result, startedAt);
    }
    case "small": {
      const source = SMALL[spec.language];
      const times = [];
      let tree = null;
      for (let run = 0; run < 25; run += 1) {
        tree?.delete();
        const t0 = nowMs();
        tree = parser.parse(source);
        times.push(nowMs() - t0);
      }
      const result = {
        abi,
        loaded,
        sourceBytes: Buffer.byteLength(source, "utf8"),
        parseMsMedian: round(median(times)),
        parseMsFirst: round(times[0] ?? 0),
        rootType: tree?.rootNode.type,
        rootHasError: tree?.rootNode.hasError,
        walk: tree === null ? null : walk(tree),
      };
      tree?.delete();
      return finish(result, startedAt);
    }
    case "large": {
      const source = generateLarge(spec.language, spec.bytes);
      const before = memorySnapshot();
      const t0 = nowMs();
      const tree = parser.parse(source);
      const parseMs = nowMs() - t0;
      const afterParse = memorySnapshot();
      const walked = tree === null ? null : walk(tree);
      const afterWalk = memorySnapshot();
      const rootHasError = tree?.rootNode.hasError;
      tree?.delete();
      parser.delete();
      const afterDelete = memorySnapshot();
      return finish(
        {
          abi,
          loaded,
          sourceBytes: Buffer.byteLength(source, "utf8"),
          sourceChars: source.length,
          parseMs: round(parseMs),
          throughputMiBPerSec: round(Buffer.byteLength(source, "utf8") / 1048576 / (parseMs / 1000)),
          rootHasError,
          walk: walked,
          memoryBeforeParse: before,
          memoryAfterParse: afterParse,
          memoryAfterWalk: afterWalk,
          memoryAfterDelete: afterDelete,
        },
        startedAt,
      );
    }
    case "deep": {
      const source = generateDeep(spec.language, spec.shape, spec.depth);
      const t0 = nowMs();
      let tree = null;
      let parseError = null;
      try {
        tree = parser.parse(source);
      } catch (error) {
        parseError = describeError(error);
      }
      const parseMs = nowMs() - t0;
      let walked = null;
      let walkError = null;
      if (tree !== null) {
        try {
          walked = walk(tree);
        } catch (error) {
          walkError = describeError(error);
        }
      }
      const result = {
        abi,
        shape: spec.shape,
        depth: spec.depth,
        sourceBytes: Buffer.byteLength(source, "utf8"),
        parseMs: round(parseMs),
        parseError,
        rootHasError: tree?.rootNode.hasError,
        walk: walked,
        walkError,
        memoryAfter: memorySnapshot(),
      };
      tree?.delete();
      return finish(result, startedAt);
    }
    case "text": {
      // Text that cannot come from a UTF-8 file decoded with replacement, plus the ones that can.
      const cases = {
        replacementCharacters: "class A { void f() { String s = \"��\"; } }\n",
        nulCharacter: "class A { void f() { int x = 1;\u0000 } }\n",
        loneHighSurrogate: "class A { void f() { String s = \"\uD800\"; } }\n",
        loneLowSurrogate: "class A { void f() { String s = \"\uDC00\"; } }\n",
        bom: "﻿class A { }\n",
        emptyInput: "",
        onlyWhitespace: "   \n\n\t  \n",
        astralCharacters: "class A { String s = \"\u{1F600}\u{1F600}\"; int x = 1; }\n",
        veryLongIdentifier: `class A { int ${"a".repeat(1_000_000)} = 1; }\n`,
        veryLongStringLiteral: `class A { String s = "${"x".repeat(1_000_000)}"; }\n`,
        veryLongLine: `class A { void f() { g(${"1,".repeat(300_000)}1); } }\n`,
      };
      const outcomes = {};
      for (const [name, source] of Object.entries(cases)) {
        const t0 = nowMs();
        try {
          const tree = parser.parse(source);
          outcomes[name] = {
            ok: tree !== null,
            ms: round(nowMs() - t0),
            hasError: tree?.rootNode.hasError,
            rootChildren: tree?.rootNode.childCount,
          };
          tree?.delete();
        } catch (error) {
          outcomes[name] = { ok: false, error: describeError(error) };
        }
      }
      return finish({ abi, outcomes }, startedAt);
    }
    case "cancel": {
      const source = generateLarge(spec.language, spec.bytes);
      const sourceBytes = Buffer.byteLength(source, "utf8");
      const outcomes = {};

      // (a) never cancel: how often is the callback called, and is the count the same twice?
      const counts = [];
      for (let run = 0; run < 2; run += 1) {
        let calls = 0;
        let lastOffset = 0;
        let maxStep = 0;
        const t0 = nowMs();
        const tree = parser.parse(source, null, {
          progressCallback: (state) => {
            calls += 1;
            maxStep = Math.max(maxStep, state.currentOffset - lastOffset);
            lastOffset = state.currentOffset;
            return false;
          },
        });
        counts.push({ calls, lastOffset, maxStep, ms: round(nowMs() - t0), finished: tree !== null });
        tree?.delete();
      }
      outcomes.neverCancel = counts;

      // (b) cancel on the first call.
      {
        let calls = 0;
        const t0 = nowMs();
        const tree = parser.parse(source, null, {
          progressCallback: () => {
            calls += 1;
            return true;
          },
        });
        outcomes.cancelImmediately = { returnedNull: tree === null, calls, ms: round(nowMs() - t0) };
        tree?.delete();
        parser.reset();
      }

      // (c) cancel at a deterministic offset (a quarter of the input), twice.
      const limit = Math.floor(sourceBytes / 4);
      const quarter = [];
      for (let run = 0; run < 2; run += 1) {
        let calls = 0;
        let seenOffset = 0;
        const t0 = nowMs();
        const tree = parser.parse(source, null, {
          progressCallback: (state) => {
            calls += 1;
            seenOffset = state.currentOffset;
            return state.currentOffset >= limit;
          },
        });
        quarter.push({ returnedNull: tree === null, calls, stoppedAtOffset: seenOffset, ms: round(nowMs() - t0) });
        tree?.delete();
        parser.reset();
      }
      outcomes.cancelAtQuarter = { limitOffset: limit, runs: quarter };

      // (d) the parser works again after a cancel + reset.
      {
        const tree = parser.parse(SMALL[spec.language]);
        outcomes.reuseAfterCancel = { rootType: tree?.rootNode.type, hasError: tree?.rootNode.hasError };
        tree?.delete();
      }

      // (e) a callback that throws.
      {
        let thrown = null;
        try {
          parser.parse(source, null, {
            progressCallback: () => {
              throw new Error("boom");
            },
          });
        } catch (error) {
          thrown = describeError(error);
        }
        parser.reset();
        let afterThrow = null;
        try {
          const tree = parser.parse(SMALL[spec.language]);
          afterThrow = { rootType: tree?.rootNode.type, hasError: tree?.rootNode.hasError };
          tree?.delete();
        } catch (error) {
          afterThrow = { error: describeError(error) };
        }
        outcomes.callbackThrows = { thrown, afterThrow };
      }
      return finish({ abi, sourceBytes, outcomes }, startedAt);
    }
    case "memcap": {
      // The module was initialised with a bounded WebAssembly.Memory (spec.memory).
      const source = generateLarge(spec.language, spec.bytes);
      let parseError = null;
      let tree = null;
      const t0 = nowMs();
      try {
        tree = parser.parse(source);
      } catch (error) {
        parseError = describeError(error);
      }
      const parseMs = nowMs() - t0;
      let afterFailure = null;
      try {
        const small = parser.parse(SMALL[spec.language]);
        afterFailure = { ok: small !== null, rootType: small?.rootNode.type };
        small?.delete();
      } catch (error) {
        afterFailure = { error: describeError(error) };
      }
      return finish(
        {
          abi,
          sourceBytes: Buffer.byteLength(source, "utf8"),
          memoryLimitMiB: spec.memory === undefined ? null : (spec.memory.maximumPages * 65536) / 1048576,
          parseMs: round(parseMs),
          parsed: tree !== null,
          parseError,
          afterFailure,
          memoryAfter: memorySnapshot(),
        },
        startedAt,
      );
    }
    default:
      throw new Error(`unknown scenario ${String(spec.scenario)}`);
  }
}

function round(value) {
  return Math.round(value * 100) / 100;
}

function finish(result, startedAt) {
  return { ...result, fetchCalls, totalChildMs: round(nowMs() - startedAt), finalMemory: memorySnapshot() };
}

try {
  const result = await scenario(spec);
  process.stdout.write(`${JSON.stringify({ ok: true, spec: { scenario: spec.scenario, language: spec.language }, result })}\n`);
} catch (error) {
  process.stdout.write(
    `${JSON.stringify({ ok: false, spec: { scenario: spec.scenario, language: spec.language }, error: describeError(error), fetchCalls })}\n`,
  );
  process.exitCode = 3;
}
