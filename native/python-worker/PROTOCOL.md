# Python Worker stdin/stdout Protokolü — v1

> Kanıt: TŞ v2.1 §7 (Python FastAPI/Django — "Python AST + framework
> rules", "L1/L2, seçili L3"), §8 (Unified Evidence & Knowledge Graph
> sözleşmesi), §22 ("Python selected route; unresolved dynamic import;
> deterministic export" golden testleri), §23 (DoD: positive/negative/
> partial fixture + evidence). Desen kaynağı: `native/roslyn-worker/
> PROTOCOL.md` v1. Alan adları, `packages/domain/src/snapshot.ts`'teki
> createSnapshot GİRDİ sözleşmesiyle (SnapshotNodeInput /
> SnapshotEdgeInput / SnapshotEvidenceInput — NodeRef uçlu, ID'siz)
> birebir hizalıdır.

**Causoryn Python sidecar worker** — LLM çalıştırmayan, yerel ve
deterministik Python çözümleyicisi. Yalnızca Python stdlib kullanır
(`ast` + `hashlib` + `json` + `sys` — sıfır dış bağımlılık). Süreç
stdin'den satır satır istek okur, her isteğe tek satır JSON yanıt döner
ve analiz boyunca kullanıcı workspace'ine HİÇBİR YAZMA yapmaz (ADR-008;
analiz tamamen bellek-içindedir).

- **Taşıma:** yerel stdio; satır-bazlı JSON (her mesaj birebir tek satır).
- **Kodlama:** BOM'suz UTF-8; worker binary buffer (`sys.stdin.buffer` /
  `sys.stdout.buffer`) ile çalışır — Windows konsol kod sayfasından
  bağımsızdır. JSON içi yeni satırlar `\n` kaçış dizisidir, framing
  bozulmaz. Adapter env allowlist'i `PYTHONIOENCODING`'i BİLBLİÇLI
  TAŞIMAZ — değer, allowlist dışında parent'tan bağımsız her zaman
  `"utf-8"` olarak sabitlenir (aşağıdaki log kanalı maddesi);
  `PYTHONPATH` de bilinçli taşınmaz (worker saf stdlib'tir).
- **stdout disiplini (kırmızı çizgi):** stdout'ta YALNIZCA protokol
  satırları taşınır; tüm loglar `stderr`'e yazılır (`[python-worker] `
  öneki ile). **Log kanalı UTF-8'dir:** worker kendi stderr'ini
  `reconfigure(encoding="utf-8", errors="backslashreplace")` ile sabitler
  (a lone surrogate in a log line is escaped instead of raising) ve adapter spawn env'inde
  `PYTHONIOENCODING=utf-8` değerini parent'tan bağımsız sabitler — piped
  stderr locale kod sayfasına (Windows ANSI) düşemez (takım denetimi
  bulgusu; kabul testi: "stderr UTF-8 kodlanır — PYTHONIOENCODING olmasa
  bile").
- **Kodlama kuralı:** JSON anahtarları domain'deki alan adlarıyla aynıdır
  (camelCase); opsiyonel alanlar `null` yerine YOK olarak yazılır — tek
  istisna `id` alanıdır (hata yanıtlarında açıkça `null` taşınır).
- **Bytecode disiplini:** adapter worker'ı `python -B` ile başlatır;
  worker hiçbir dosyaya yazmaz (`__pycache__` dahil).

## 1. Mesaj çerçeveleme

```
stdout ← {"id":...,"status":"ready",...}\n     (istek başına tam olarak bir satır)
stderr ← [python-worker] ...                   (loglar; protokolün parçası değil)
```

- İstemci, worker sürecini başlatır ve stdin'e istek satırları yazar.
- Her boş olmayan satır bir istektir; boş satırlar sessizce atlanır.
- Worker süreci istemci stdin'i kapattığında (EOF) `0` çıkış kodu ile biter.
  Yalnızca stdio kabuğu kırılırsa (`BrokenPipeError`/`OSError`) `1` ile biter.

## 2. İstek — `type: "analyze"`

```json
{
  "id": "fixture-orders-1",
  "type": "analyze",
  "protocolVersion": "1",
  "files": [
    { "path": "services/orders_service.py", "content": "... kaynak kod ..." }
  ]
}
```

| Alan | Tür | Kural |
|---|---|---|
| `id` | string \| sayı | **Zorunlu.** Yanıtta birebir echo edilir (bool kabul edilmez). |
| `type` | string | **Zorunlu.** Yalnızca `"analyze"` desteklenir. |
| `protocolVersion` | string | Opsiyonel. Varsa `"1"` olmalıdır. |
| `files` | dizi | **Zorunlu, en az 1.** Bellek-içi kaynak çantası. |
| `files[].path` | string | **Zorunlu.** Workspace-relative POSIX yolu. Mutlak yol, sürücü harfi, `\` karakteri, `""`/`.`/`..` segmentleri reddedilir. Aynı yol iki kez verilemez. |
| `files[].content` | string | **Zorunlu.** Tam kaynak kod. |
| `runnerConfig` | nesne | Opsiyonel. The pytest configuration files of the workspace (see "Test runner model" below): `{"files": [{"path", "content"}], "unreadable": ["path", ...]}`. `files[].path` is a workspace-relative POSIX path whose last segment is one of `pytest.toml`, `.pytest.toml`, `pytest.ini`, `.pytest.ini`, `pyproject.toml`, `tox.ini`, `setup.cfg` (at most 1000 entries, each at most 2 000 000 bytes of valid text, no duplicate path); `unreadable` lists configuration files that exist but could not be read in full. Absent: the same as `{"files": []}`, that is, the caller found no configuration file. Another shape → `INVALID_ARGUMENT` (`LIMIT_EXCEEDED` for the size limits). |
| `maxNodes` | tam sayı | Opsiyonel (güvenlik bulgusu 4 deseni). Yanıt node bütçesi; `1..250000` aralığında olmalı, dışı `INVALID_ARGUMENT`. Verilmezse `MAX_RESPONSE_NODES` uygulanır. |

İstek nesnesinde bilinmeyen alan → `INVALID_ARGUMENT` (kesin şema reddi);
`files[]` öğesinde bilinmeyen alan → aynı davranış.

### Kaynak sınırları (TŞ §9 resource budget; K-010: yalnızca boyut limitleri)

| Sınır | Değer | Aşım davranışı |
|---|---|---|
| `MAX_REQUEST_LINE_BYTES` | 64.000.000 bayt | Satır newline'a kadar DISCARD edilir; `id: null` + `LIMIT_EXCEEDED` yanıtı yazılır, döngü devam eder. |
| `MAX_FILE_COUNT` | 5.000 dosya/istek | İstek reddedilir: `LIMIT_EXCEEDED`. |
| `MAX_FILE_CONTENT_BYTES` | 2.000.000 bayt/dosya (TŞ §20 `maxFileBytes` ile uyumlu) | İstek reddedilir: `LIMIT_EXCEEDED`. |
| `MAX_RESPONSE_NODES` | 250.000 node/yanıt | Sert tavan ya da istek bütçesi dolunca aşan node'lar YAYINLANMAZ; uçları yayınlanmayan kenarlar da düşer (dangling yok). Yanıta `RESPONSE_TRUNCATED` tanısı düşer ve `status: "partial"` olur — sessiz kesim yoktur. |
| `MAX_RESPONSE_BYTES` | 40.000.000 bayt/yanıt | Node, kenar, evidence ve uyarılar serileştirilmiş boyutlarıyla bütçeye yazılır. Bütçe bitince başka hiçbir şey kabul edilmez (File node'ları hariç, her dosya için bir tane; kenarlar sarkmaz), çağrı yürüyüşü durur ve yanıta `RESPONSE_TRUNCATED` tanısı (`relativePath ""`, line 0, `response size budget exceeded (40000000 bytes of nodes, edges, evidence and warnings); …`) ve `status: "partial"` düşer. Bütçe adapter'ların varsayılan 64 MiB yanıt satırı sınırının altında kalır. |
| `MAX_RESPONSE_LINE_BYTES` | 60.000.000 bayt/yanıt satırı | Daha uzun bir satır yerine istek `id`'sini (kodlanabiliyorsa) echo eden bir `LIMIT_EXCEEDED` satırı (`response line exceeded the 60000000 byte limit`) yazılır. |

Sınırlar sabittir (protokol v1'de istekte yapılandırılamaz) ve aynı
girdiye deterministik davranışı korur.

**Derinlik savunması (takım denetimi netleştirmesi):** birincil savunma
CPython parser'ının yapısal sınırlarıdır — aşırı derin iç içe yapılar
`ast.parse` aşamasında `SyntaxError` ("too many levels of indentation" /
"too many nested parentheses") ile reddedilir → dosya başına `SyntaxError`
tanısı + yalnızca File node (L0), analiz `partial` sürer ve süreç yaşamaya
devam eder (kabul testi: tests/python-worker.test.ts "aşırı derin iç içe
yapı"). İkincil katman olarak AST gezinme derinliği `MAX_AST_DEPTH`'i aşan alt
ağaçlar atlanır ve dosya başına bir kez `ADAPTER_INTERNAL` tanısı yazılır.
`MAX_AST_DEPTH` is 500 (at most half the interpreter recursion limit), so
the walk keeps headroom below the recursion limit; long operator chains
such as `a + b + ...` parse without parentheses and reach this limit. A
`RecursionError` that still occurs during the declaration or call pass is
isolated per file (per callable in the call pass): the file gets an
`ADAPTER_INTERNAL` diagnostic ("AST traversal exceeded the interpreter
recursion budget; ...") and the rest of the batch is analyzed.

Rendered expression text (`ast.unparse` of call targets and decorators in
UnknownExternal names, rationales and warnings) is capped at 200
characters; a longer rendering is cut and suffixed with `...#<12 hex
digits of its SHA-256>`. An expression too deep for `ast.unparse` is
rendered from its source segment instead; that fallback splits the file into
lines once per pass (the same splitting and slicing as
`ast.get_source_segment`), and an `ast.unparse` attempt that must hit the
recursion limit (at least three frames per call / attribute / subscript level
on top of the call walk's frames) is skipped, with the same output.

Rendering an expression whose source is longer than 200 bytes is charged at
its source size against two budgets: `MAX_RENDER_SOURCE_BYTES_PER_FILE`
(256,000 bytes) and `MAX_RENDER_SOURCE_BYTES_PER_REQUEST` (1,000,000 bytes).
Past either, such an expression is named by its source range instead,
`<expression at path:line:col..end_line:end_col>` (distinct per expression,
bounded like any rendering); the cut is sticky for the file, and for the
request once its budget is spent, so it is deterministic. Real code stays far
below both budgets (CPython's Lib renders at most 8.6 KB in one file), so its
output is unchanged.

Declared qualified names (Function, Method and Class nodes) and literal route
paths are bounded the same way at 512 characters (`MAX_QUALIFIED_NAME_CHARS`).
Import-derived UnknownExternal names use the 200-character bound; rationales
and ambiguity candidates quote the bounded node name. Texts within a bound are
emitted unchanged, and bounding adds no diagnostic.

**Süreç yaşamlılığının gerçek mekanizması (takım denetimi tur-2
netleştirmesi):** bildirim/çağrı gezinmesi REKÜRSİFTİR (`_declare` /
`_walk_calls`) — beklenmedik derinlik `RecursionError` üretebilir ve
geziniğin kendisi "iteratif" değildir. Süreç bununla ölmez çünkü
`handle_line`'ın analiz gövdesini saran `except Exception` savunması her
beklenmeyen istisnayı istek-başına hata yanıtına çevirir ve döngüyü ayakta
tutar. Aynı şekilde derin iç içe JSON satırının `json.loads`'unun
fırlattığı `RecursionError` açıkça yakalanır → `INVALID_ARGUMENT` yanıtı,
döngü devam eder (kabul testi: "derin iç içe JSON satırı").

## 3. Yanıt — `status: "ready" | "partial"`

Analiz tamamlandığında:

```json
{
  "id": "fixture-orders-1",
  "protocolVersion": "1",
  "status": "ready",
  "worker": { "analyzerId": "python-worker", "analyzerVersion": "0.2.0" },
  "capabilities": {
    "astParse": true, "symbolResolution": true, "containsEdges": true,
    "callEdges": true, "importEdges": true,
    "routeDetection": "python-decorator-route-pattern",
    "frameworkLinkers": false
  },
  "coverageRatio": 0.6429,
  "unsupportedConstructs": [...],
  "warnings": ["app.py: the route path of decorator 'flask_app.get' is not a literal string; ..."],
  "diagnostics": [{ "relativePath": "broken.py", "code": "SyntaxError", "message": "...", "line": 1 }],
  "nodes": [...], "edges": [...], "evidence": [...]
}
```

- `status: "ready"` → tanı yok; `"partial"` → en az bir tanı var
  (TŞ §7: "Parser başarısızsa yalnızca kanıtlanabilen bilgi sunulur").
  Tanı kaynakları: dosya başına `SyntaxError` (satır 1 tabanlı; bilinmiyorsa
  0), `ADAPTER_INTERNAL` (derinlik/parse savunması, line 0),
  `RESPONSE_TRUNCATED` (node veya yanıt boyutu bütçesi, line 0, relativePath "").
  Parser mesajları (`SyntaxError` ve `AST parsing could not be completed: …`)
  200 karakterde aynı `...#<12 hex>` işaretiyle sınırlanır.
- `coverageRatio` = verified kenar / toplam kenar (4 ondalık; TS adapter
  kuralı). Kenar yoksa 1.0.
- `evidence` = yayımlanan kenarların taşıdığı kanıtların küme içinde tekil
  (dedupe) listesi. Kenarın kendisi `evidence` alanında aynı kayıtları taşır.

### Node alanları (domain GraphNode karşılığı — ID'siz)

```json
{
  "kind": "Function",
  "qualifiedName": "services.orders_service.create_order",
  "language": "python",
  "relativePath": "services/orders_service.py",
  "span": { "startLine": 14, "endLine": 22 },
  "attributes": { "sourceHash": "...", "method": "POST", "path": "/orders" }
}
```

- `span` — optional (protocol v1 stays compatible: clients ignore an unknown
  field, and an older worker simply omits it). The 1-based, inclusive line
  range of the declaration from the `ast` positions `lineno`..`end_lineno` of
  the `def` / `async def` / `class` statement (Function, Method, Class nodes).
  Decorators are not part of the range (since Python 3.8 `lineno` is the
  `def`/`class` line); it is the same range as the node's CONTAINS `ast-span`
  evidence. A node declared more than once in one file (a property getter and
  its setter, a redefined function) gets the smallest range that covers every
  declaration, so the result does not depend on visit order. File, Endpoint and
  UnknownExternal nodes carry no `span`. The adapter
  (`adapters/python/src/node-span.ts`) accepts it only as positive integers with
  `startLine <= endLine` inside the analyzed file and binds it to that file's
  `relativePath` and source hash as the node `location`; anything else is
  dropped with one warning and the node keeps its file anchor.
- `kind` — TŞ §8 27-node kataloğuyla sınırlıdır; worker liste dışı kind
  üretemez (çıkış anında sert doğrulama). Kullanılanlar: `File`,
  `Function`, `Method`, `Class`, `Test`, `Endpoint`, `UnknownExternal`.
- `qualifiedName` kuralları:
  - **File:** relativePath'in kendisi (roslyn kuralıyla aynı).
  - **Modül adı türetme:** `app.py` → `app`; `services/orders_service.py` →
    `services.orders_service`; `pkg/__init__.py` → `pkg`.
  - **Modül düzeyi fonksiyon:** `<modül>.<ad>` (ör. `app.get_orders`).
  - **Sınıf:** `<modül>.<Sınıf>`; **metot:** `<modül>.<Sınıf>.<ad>`;
    iç içe sınıf noktayla birleşir.
  - **İç içe fonksiyon** (fonksiyon gövdesinde def): `<sarmalayan qn>.<ad>`
    — sınıf üyesi sayılmaz (`Function` kind).
  - **Endpoint:** `"{VERB} {path}"` (ör. `"GET /orders"`) — roslyn Endpoint
    kuralıyla aynı.
  - **UnknownExternal:** çağrı ifadesinin kaynak metni; noktalı zincir
    çözülebiliyorsa zincir (ör. `logger.info`, `_ORDERS.values`), yoksa
    `ast.unparse` çıktısı. **Dil bilgisi olmayan sembol uydurulmaz.**
- `attributes` — File: `sourceHash` (UTF-8 SHA-256, 64 hex); Endpoint:
  `method` + `path` (önde `/` ile); Function / Method / Test: `cyclomatic`
  (aşağıdaki "Cyclomatic complexity" bölümü; Test'te `framework` yanında).
  Diğer kind'lerde `{}`.
- `language` — tüm node'larda `"python"` (UnknownExternal dahil; çağrı
  noktası Python kaynağıdır).

### Cyclomatic complexity — `attributes.cyclomatic` (additive, `ANALYZER_VERSION` 0.2.0)

Every `Function`, `Method` and `Test` node carries `attributes.cyclomatic`, a
JSON integer `1 <= n <= 100000`: `1 + D`, where D is the number of decision
points inside the node's own body (the decision-point table below, shared by
all analyzers). A pure
function of the source text, identical on every platform. A client that ignores
the field keeps working; the version bump (`python-worker@0.2.0`, and
`PYTHON_WORKER_ADAPTER_VERSION`) makes an earlier snapshot, which lacks the
metric, stale in the analyzer fingerprint.

Counted, once per occurrence: `if` and each `elif`; the conditional expression
`x if c else y`; `for` / `async for` and `while`; every comprehension and
generator `for` clause and every `if` clause of it; every `except` handler (also
`except*`); every `match` case except a wildcard-only `case _` (a guard adds +1
to any case, also `case _ if g`; a capture pattern `case x` is not `_` and counts
+1); a boolean operation `and` / `or` adds its number of operands minus one
(`a and b and c` is +2). Not counted: `else`, `finally`, `try`, `with`,
`assert`, `break` / `continue` / `return`, the walrus operator, chained
comparisons, `lambda` itself.

Every `def` has a body, so every Function/Method/Test carries the key: an
abstract method or stub whose body is `...`, `pass` or a docstring has the
value 1 (never a missing key). `Class`, `File`, `Endpoint` and `UnknownExternal`
nodes carry none.

Nested constructs (spec section 3). The declaration pass emits a `def`, `async
def` or `class` only when it is a direct statement of a module, class or
function body; those are separate nodes, and their decision points belong to
them. Everything else counts toward the enclosing function: every `lambda`,
every comprehension, and a `def` / `class` under an `if` / `for` / `while` /
`try` / `with` / `match` block (the declaration pass skips it, it is no node).
The decorators, default values, annotations and base classes of a nested `def` /
`class` are evaluated by the enclosing function and count toward it. The body
of a nested class belongs to the `Class` node, which carries no metric, so its
decision points are counted nowhere (its methods are `Method` nodes).

A node declared more than once (a property getter and its setter, a redefined
function) is one node: its value is `1 + the sum of D` over all declarations
(addition is commutative, so the visit order does not matter).

Bounds. The count is one iterative walk over the already parsed tree (an
explicit stack, no recursion, no second parse): a body nested deeper than the
interpreter recursion limit is counted like any other, and the stack of the
interpreter does not grow. The work per body is limited to 4,000,000 visited
nodes and counting stops as soon as the value reaches 100000; above either
limit the value is reported as 100000 with no diagnostic and no error code.

### Edge alanları (domain GraphEdge karşılığı — ID'siz)

```json
{
  "kind": "CALLS",
  "from": { "kind": "Function", "qualifiedName": "app.add_order", "relativePath": "app.py" },
  "to":   { "kind": "Function", "qualifiedName": "services.orders_service.create_order",
            "relativePath": "services/orders_service.py" },
  "resolution": "heuristic",
  "evidence": [ { "kind": "ast-span", "span": {...}, "analyzerId": "python-worker",
                  "analyzerVersion": "0.2.0", "rationale": "CALLS: ... (heuristic; ...)." } ],
  "ambiguity": { "candidates": ["services.orders_service.create_order"],
                 "reason": "imported module symbol; Python name binding is dynamic, ..." }
}
```

- `from`/`to` domain **NodeRef** biçimidir (kind + qualifiedName +
  relativePath); ID alanı YOKTUR — ID'ler TŞ §8 invariant (iii) gereği
  domain normalizer'da deterministik üretilir. **Worker KİMLİK ÜRETMEZ.**
- UnknownExternal uçlar relativePath TAŞIMAZ (analiz seti dışı sembol;
  roslyn EnsureExternal kuralı).
- Worker'ın ürettiği kenar türleri: `CONTAINS`, `CALLS`, `ROUTES_TO`,
  `IMPORTS`, `INHERITS`, `TESTS` (the last three: see "Graph facts" below;
  `capabilities.importEdges` is `true`).
- TŞ §8 invariant (ii): dangling edge yok — UnknownExternal hedef, kenar
  eklenirken açık node olarak node kümesine girer.

### Evidence alanları (domain Evidence karşılığı — ID'siz)

```json
{
  "kind": "ast-span",
  "span": { "relativePath": "...", "startLine": 19, "endLine": 19, "sourceHash": "<sha256-hex>" },
  "analyzerId": "python-worker",
  "analyzerVersion": "0.2.0",
  "rationale": "CALLS: app.add_order → ... (heuristic; tam type inference yok)."
}
```

- `span` her zaman mevcuttur; satırlar 1 tabanlıdır ve istekteki dosya
  içeriği ile birebir eşleşir (kabul koşusu bunu dosya metninden hesaplar).
- Kanıt türleri: `ast-span` (CONTAINS + CALLS), `route-attribute`
  (ROUTES_TO) — TŞ §8 kanıt türleri kümesinden. Python'da semantik model
  motoru YOKTUR; "semantic-symbol" kanıtı BU worker'da ÜRETİLMEZ (dürüst
  etiket kuralı: AST isim bağlamı semantik çözümleme değildir).

### Resolution kuralı (TŞ §8 — dürüstlük tablosu)

| resolution | Ne zaman |
|---|---|
| `verified` | Hedef AYNI modülde tanımlı ve çağıran kapsamın adı o tanıma bağlıdır (aşağıdaki "Call rules"): modül düzeyi ad (def/class), `self.<m>`, `AynıModülSınıfı.<m>`. Decorator-handler ilişkisi (ROUTES_TO) yalnızca yolun tamamı kanıtlandığında üretilir ("Route rules"). |
| `heuristic` | Hedef IMPORT EDİLEN modül sembolü (analiz setinde ya da dışında), ya da adı başka bir nesneye bağlanabilen bir hedef (aşağıdaki kurallar). Kenar `ambiguity` taşır; ad birden fazla hedefe bağlanabiliyorsa `ambiguity.candidates` hepsini listeler ve her aday için bir kenar yazılır. **Tam type inference YOK — dürüst sınırlama (TŞ §7 Python satırı: monkey-patching, runtime DI).** |
| `unresolved` | Çözülemeyen çağrılar: built-in'ler (`list`, `isinstance`), tanımsız adlar, çağrılan değeri bu kapsamın yerel değişkeni olan çağrılar. Hedef açık UnknownExternal node'dur; **uydurma hedef/kenar üretilmez**. |

Örnek zincir (fixture): `POST /orders → app.add_order` (ROUTES_TO,
verified) → `services.orders_service.create_order` (heuristic; import) →
`repositories.order_repository.save` (heuristic; import) ve
`create_order → _validate_order` (verified; aynı modül).

### Call rules (scopes, rebinding, decorators, `self` dispatch, nested defs)

Python resolves a name read in a scope as local, free (a local of an enclosing
function) or global (language reference 4.2, "Naming and binding"). The worker
builds the lexical scopes of every file without recursion and without running
anything (`scopes.py`, cross-checked against the standard `symtable` module on
the standard library) and proves a call by the rules below; whatever it cannot
prove is `heuristic` with every candidate named, or `unresolved`.

- **Local names.** A name that the calling scope binds (a parameter, an
  assignment, a `for`, `with` or `except` target, a function-level import, a
  nested `def` or `class`, a pattern capture, a walrus, a `del`), or that an
  enclosing function binds (a free variable), is never the module-level
  declaration. Class bodies are not scopes for the functions nested in them;
  the first iterable of a comprehension is evaluated in the enclosing scope;
  a walrus in a comprehension binds in the enclosing function; `global` makes
  the name the module's again. A call of a local value is `unresolved`.
- **Rebinding.** A module- or class-level name is `verified` only when every
  binding of it in the body is a `def` or `class` statement (the last one that
  sits directly in the body wins) and nothing else rebinds it afterwards: an
  assignment, a `for` or `with` target, an import (also in `try`/`except`), a
  `del`, a function that declares the name `global` and assigns it, or a star
  import that may bind it (a star import of a module that is not in the request
  always may; a module that changes its `__all__` by a call, `__all__.append(...)`,
  `extend`, `insert`, or by an item store, exports names that are not known).
  Otherwise the call is `heuristic`. A definition under `if`/`try`/`with` that
  redefines a name that the same body defines directly (`def f` under
  `if sys.version_info >= (3, 9):` after a direct `def f`) is the same node: the
  node of the name covers every definition, so an edit of the guarded body maps
  to it.
- **Decorators.** `@d def f` binds `f` to `d(f)`. A call to `f` stays
  `verified` only when every decorator is known to return the function itself,
  or a wrapper made of standard-library frames only (the table in
  `decorators.py`: `staticmethod`, `classmethod`, `abc.abstractmethod`,
  `functools.cache` / `lru_cache` / `wraps`, `typing.overload`, `unittest.skip*`,
  `pytest.mark.*`, ...), or a workspace function whose every `return` returns its
  first parameter. Any other decorator (an unknown name, a decorator factory, a
  wrapper written in the workspace, `functools.singledispatch`, `property`)
  makes the call `heuristic`. A decorated class follows the same rule with the
  class table `dataclasses.dataclass` (also called), `functools.total_ordering`,
  `typing.final`, `typing.runtime_checkable`, `enum.unique`, `enum.verify`,
  `unittest.skip*` and `pytest.mark.*`; any other class decorator (for example
  `attr.s`) may return another class, so a call of that class is `heuristic`.
- **`self` dispatch.** `self.m()` runs the `m` of the class of the running
  instance. The edge to the member of the enclosing class is `verified` only
  when no subclass in the request binds `m`, no method of the class family
  assigns an instance attribute `m`, no method writes attributes by a computed
  name or defines `__getattribute__`/`__setattr__`, and `m` is not
  name-mangled (`__m`); otherwise it is `heuristic` and lists the overrides.
  The class graph that decides this holds the classes of every scope, so:
  - a subclass defined in a function body (a test that defines
    `class Dummy(Plugin)`) counts as a subclass, and so does one under `if`,
    `try`/`except`, `with`, `for`, `while` or `match` at any level of a module,
    class or function body (`if sys.platform == ...: class Impl(Base)`, a
    fallback class in `except ImportError`), and so does a class that a def or
    a class below such a statement defines (a test function or a factory under
    `if`/`try`, a method of a class under `with`: the guard applies to
    everything below it);
  - for every subclass D, any other ancestor of D outside the calling class
    and its own ancestors that binds `m` counts too (a sibling mixin that comes
    before the class in the MRO of D: `class View(Mixin, Base)`); an external
    base is not treated as binding. A base that the worker cannot resolve but
    that names an attribute of a module of the request (`mixins.RenderMixin`,
    where the module binds it by `RenderMixin = JsonMixin` or a try/except), a
    same-module name bound by an assignment or a guarded class, a name that an
    import of a module of the request binds together with another binding (an
    import fallback in `try`/`except ImportError` or `if`/`else`, also as the
    module of an attribute: `impl.JsonMixin` with `impl` imported twice) and a
    name that is bound by no statement of the module while it star-imports a
    module of the request (`from mixins import *`) counts as binding when it
    stands before the base that leads to the calling class in the bases of a
    subclass of it (the alias may name a class that overrides `m`). A name
    that a single import binds resolves to its class and is not an alias; an
    import of a module outside the request never counts. A base that is a
    call (`class ApiView(renderer("json"), BaseView)`) may return a class that
    binds any name: it counts like such an alias when it stands before the
    base that leads to the calling class;
  - a class whose base is a parameter, a local variable or a computed
    expression (`class Sub(cls)`, `with_metaclass(M, B)`; not an import of an
    outside package, not a module-level name) may derive from any class, so it
    counts when its own body binds `m`;
  - a class decorator of the request that writes on its argument
    (`setattr(cls, ...)`, `cls.attr = ...`), an attribute store on a
    module-level class from outside its body (`Service.step = ...`,
    `setattr(Service, ...)`) and a call of such a function on the class
    (`patch(Service)`) make a call of an attribute they write (any attribute
    when the name is computed) `heuristic`. The decorator, the callee and the
    class may be a bare name or a dotted name whose first name is an import
    (`@hooks.log_methods`, `instrument.instrument(service.Service)`,
    `service.Service.step = ...`, `setattr(service.Service, ...)`; the module is
    found through the import origins, also `import a.b.c`, `from pkg import
    hooks`, `import hooks as h`). A decorator or class that is reached through
    an attribute of an object (not an import), a metaclass `__new__` that wraps
    the namespace, and a class made by `type(name, bases, ns)` stay unsupported;
  - a `nonlocal` statement moves its bindings to the enclosing function scope
    that binds the name, so a nested def that `nonlocal` rebinds has several
    bindings and a call to it is not `verified`.
- **Nested defs.** A call inside a nested `def`, `lambda` or comprehension is
  attributed to the function that contains the call text: a nested `def` is its
  own caller (its Function node), a lambda or comprehension is part of the
  function that contains it, and the enclosing function of a nested `def` makes
  none of the calls in the nested body The body of a class
  nested in a function runs when the class statement does, so its calls (not
  those of its methods) belong to that function; a class body at module level
  has no caller. `self.m()` in a nested function resolves like in the method
  when `self` is the first parameter of the enclosing method (a free variable).

### Route rules (FastAPI, Starlette before 1.0, Flask)

A decorator `@carrier.verb("/path")` registers the handler on `carrier`; the
path the application serves exists only after every prefix on the way up is
applied by the framework's own rule (`routegraph.py`). A route is emitted only
when that whole path is proven; in every other case no Endpoint is emitted and
`warnings` says why (`<file>: decorator '<carrier>.<attr>' on <handler> gives no
endpoint: <reason>`; a non-literal path and a carrier that is no simple name keep
their earlier warning texts).

- **Containers.** An application, router or blueprint is a module-level name
  that one assignment binds to `fastapi.FastAPI`, `fastapi.APIRouter`,
  `flask.Flask`, `flask.Blueprint` or `starlette.applications.Starlette` (also
  through aliases and `module.Class` spellings, the constructors named by their
  import origin), or a `FastAPI(...)`/`Flask(...)`/`Starlette(...)` application
  that is local to a function. A carrier that is not such a container (an
  in-house object with a `get` or `route` method, a subclass, a router returned
  by a function, a name that is rebound) gives no route.
- **FastAPI.** `APIRouter(prefix=P)` stores `P + path`; `parent.include_router(child,
  prefix=X)` serves `parent.prefix + X + path`; `app.mount(M, sub)` serves
  `M.rstrip("/") + path` and replaces the sub-application's own paths; a router
  that nothing includes serves nothing; a router included twice serves each
  path. `prefix` must start with `/` and not end with `/`, else the framework
  refuses it (no route is emitted). Verbs are `get put post delete options head
  patch trace` and `api_route`; the path is the first argument or `path=`.
- **Flask.** A blueprint's rule is joined with its effective prefix as
  `prefix.rstrip("/") + "/" + rule.lstrip("/")` (the prefix itself for an empty
  rule). The effective prefix is the `url_prefix` of `register_blueprint(...)`
  when given (even `""`), else the blueprint's own `url_prefix`; a nested
  blueprint's prefix is joined to its parent's effective prefix in the same way
  (`flask/sansio/blueprints.py`). Verbs are `route` and `get post put patch
  delete`; the rule is the first argument or `rule=`. A rule that does not start
  with `/` is refused by Flask (no route).
- **Starlette.** `@app.route(path, methods=[...])` of a Starlette application
  (the decorator was removed in Starlette 1.0).
- **Methods.** `methods=` is read from a literal list, tuple or set of strings, or
  from a module-level constant holding one; entries are upper-cased and
  de-duplicated in source order. Without `methods`, `GET`. Anything else
  (a computed value, an empty collection) gives no route. Flask's automatic
  `HEAD` and `OPTIONS` are not emitted.
- **Registrations that are read.** The handler is a plain `def` statement of a
  module body (or a function that holds a local application). At module level an
  `include_router`, `register_blueprint` or `mount` is read only as a plain
  statement of the module body, with a literal prefix and a container argument.
  A conditional include, one in a function that is not an application factory
  (next bullet), a prefix that is a variable, and an include that precedes the
  handler in the same file (before FastAPI 0.165 an included router is a copy:
  a later handler is not part of it) give no route. An application that is passed
  to `Mount(...)`, `Host(...)`, `DispatcherMiddleware(...)`, `WSGIMiddleware(...)`
  or a `mount` that is not read is served below an unknown path: no route; this
  holds for a local application of a function too. An application that a call
  builds is the same: the argument of such a callee that is a call of a function
  of the request (`app.mount("/v1", create_v1())`, `Mount("/v1", app=create_v1())`,
  `DispatcherMiddleware(root, {"/api": make_api()})`), a name that one assignment
  binds to such a call, or a call whose function returns the result of another
  one (up to twelve hops) marks every application that the function returns
  (`return app` in its own body) as passed, a module-level one too: its
  routes are served below the path and give no route. The hops follow what
  the value is: every assignment of a name (`sub = create_v1()` and later
  `sub = create_v2()`), the iterable of a loop or of a comprehension that binds
  the name (`for prefix, sub in SUB_APPS.items()`, `.values()`, `[Mount(p, app=a)
  for p, a in ...]`: the receiver of a call that is not a function of the request is
  followed like its arguments), the values stored into a dict afterwards
  (`mounts[prefix] = sub`, `mounts.update(...)`, `mounts.setdefault(...)`), a name
  that a module of the request imports (`from v1 import app`, `v1.app`), the elements
  of a tuple, list or dict, a comprehension, and a wrapper call: a call that is not a
  function of the request serves what its arguments denote
  (`CORSMiddleware(api)`, `GZipMiddleware(CORSMiddleware(api))`). A call
  through a value (a loop target, `FACTORIES[key]()`, a parameter, `self.build()`)
  may reach any factory: it marks the applications that every function of the
  request returns which the module, or a module it imports from, mentions as a
  value (a dict or list of factories, an argument) too. Where a mount takes a
  value that the worker cannot read, it escapes broadly instead: a loop over modules of
  the request (`for m in (v1, v2): app.mount(p, m.app)`) marks every container of those
  modules; an attribute of a loop or comprehension target whose iterable lists nothing
  that is read (`for plugin in load(): app.mount(plugin.prefix, plugin.app)`) marks
  what every module of the request binds that attribute name to; a dict that is
  itself the argument of the mount and that a function fills with its own parameter
  (`def register(prefix, app): mounts[prefix] = app`) marks every application of the
  request. A dict or list that is bound to a literal is followed through the values that
  are stored into it afterwards; only the broad escape of a dict filled from parameters
  needs the dict to be the argument of the mount itself (a dict that merely reaches a
  constructor, `FastAPI(swagger_ui_parameters=cfg)`, marks nothing by it). The cost of one mount
  walk is bounded: what the functions that a module mentions as values return is
  expanded once per (module, hops left), not once per call through a value. An
  application that is returned through a method of a class, or that a helper takes
  as a parameter (`def mount_all(app, sub)`), is not followed.
- **A Flask application behind `DispatcherMiddleware`.**
  `X.wsgi_app = DispatcherMiddleware(X.wsgi_app, {...})` (the `app=` keyword
  too; the prometheus_client idiom) leaves X served at its own paths: werkzeug
  `dispatcher.py` serves the first argument for every path that no mount key
  matches. The first argument is not passed to a mount; the other arguments are.
  A route of X (or of a blueprint that X registers) whose path is a mount key
  or lies below one (`/metrics`, `/metrics/info`; a rule with a converter after
  the key too) is shadowed by the mount and gives no route. Mount keys that are
  not string literals make X unread (no route). Any other
  `DispatcherMiddleware(...)` call passes its application arguments to a mount.
- **Application factories** (`routefactory.py`). The registrations that a
  top-level `def F` makes on its own application are links of the graph when all
  of this holds: they are plain statements of the body of `F` (not in a branch, a
  loop, a `try`, a `with` or a nested function); the receiver is a local name that
  one statement of the body binds, before them, to a proven constructor
  (`Flask(...)`, `FastAPI(...)`, ...) and that is not `global` or `nonlocal`; no
  `return` precedes them; the application is not passed to another function
  before them (a call of a workspace function that only uses that parameter as the
  receiver of attributes, like `db.init_app(app)` of the Flask tutorial, is not a
  pass; a write of an attribute that registers something is); `F` is a plain
  undecorated `def` that is not a generator; the blueprint or router is proven as
  at module level, through a module-level import or an import of `F` itself
  (`from . import auth` then `auth.bp`; the prefix, `url_prefix`, `name=` and
  nested rules are the module-level ones); and `F` runs. `F` runs when a call of
  it is read anywhere in the request (a name resolved through one import of its
  scope or the module itself, outside its own body, also in a function that is
  never called), or when it has the name that `flask` calls without being told.
  `find_best_app` (`flask/cli.py`, 2.3.3 and 3.1.3) takes `app` or `application`
  of the module if it is a `Flask`, else the only `Flask` instance of the module,
  else calls `create_app` and then `make_app` (an `inspect.isfunction` that takes
  no argument); the worker therefore accepts a Flask application built by a
  function called `create_app` or `make_app` that is bound once in its module,
  needs no argument, in a module that binds neither `app` nor `application`, has no
  star import and binds no name to a value that may be a `Flask` (a `Flask(...)`
  call, a call of a workspace function or class, a known application). A FastAPI
  factory has no such convention (`uvicorn --factory` takes any name): it needs a
  call. When one condition fails, the registration is no link, the route has no
  path and the warning names the reason (`its registration in F() is not proven to
  run: ...`). Routes that a decorator defines directly on the local application
  of `F` keep the rule above (no condition on `F`).
- **`add_api_route` and `add_url_rule`** (`routeadd.py`). A plain statement `carrier.add_api_route(path, endpoint,
  methods=...)` of FastAPI registers the route as `api_route` does (`methods`
  default `["GET"]`, the router prefix and the includes apply; `root_path` of the
  application changes nothing). `carrier.add_url_rule(rule, endpoint, view_func,
  methods=...)` of Flask (an application or a blueprint) serves `methods` if given,
  else the `methods` attribute of the view, else `GET`. The carrier is a
  module-level container, or the local application of a factory that runs (the
  conditions above except the pass of the application); the path is a literal;
  the view is read only in these forms:
  a plain workspace function (a module-level `def` that no decorator replaces,
  reached by its name, by an import of the module or by `module.name`; a
  `<name>.methods = ...` or `setattr(<name>, ...)` anywhere in the request caps
  it); or `Cls.as_view(name, ...)` of a workspace class with exactly one base,
  `flask.views.MethodView` (one route per HTTP method among `get post head options
  delete put trace patch` that the class body defines by a plain `def`, the
  handler being that method) or `flask.views.View` (`GET`, the handler being its
  `dispatch_request`). A class that sets `methods`, `decorators` or
  `provide_automatic_options`, overrides `dispatch_request` of a `MethodView`,
  has another base class or class keyword or a decorator, binds an HTTP method name
  other than by one `def`, is written from outside its body, a call with an
  explicit `methods=` together with a class view, a view stored in a variable, a
  lambda, a call without `view_func` and a non-literal `methods` or path give no
  route and a warning (`<file>: '<carrier>.<attr>' (line N) gives no endpoint:
  <reason>`). A call that is not a plain statement of a module body or of a
  top-level function, and a call in a function that is not a running factory, give no route.
- A literal route path may carry a lone surrogate: it is replaced by its `\uXXXX`
  escape text, deterministically, before the path is bounded at 512 characters;
  the methods list is de-duplicated, each entry bounded at 200 characters, and more
  than 16 distinct entries (`MAX_ROUTE_METHODS`) keep the first 16 with a warning
  (`<file>: the methods list of decorator '<carrier>.<attr>' on <handler> has <n>
  distinct entries; only the first 16 were used`).
- Modül düzeyi çağrılar (`app = FastAPI()` vb.) caller'sızdır → CALLS
  üretilmez (`unsupportedConstructs: "module-level-calls"`).

### `unsupportedConstructs` (bu dilimde modellenmeyenler)

`monkey-patching`, `runtime-dependency-injection`,
`dynamic-import (importlib/__import__)`, `local-variable-type-inference`
(yerel değişkene atanan nesnenin metot çağrısı çözülmez),
`module-level-calls (no caller)`, `decorator-arg-non-literal-path`,
`function-level-imports (module-level import table only)`,
`pytest-configuration-overrides (only python_files, python_classes, python_functions, testpaths,
norecursedirs and the --ignore, --ignore-glob and --import-mode words of addopts are read;
a configuration option that changes collection and is not read makes the tests heuristic)`.

### Graph facts — `Test`, `TESTS`, `INHERITS`, `IMPORTS` (additive, protocol v1)

These are catalog kinds that v1 already declared; a client that ignores them
keeps working, and `PROTOCOL_VERSION` is unchanged (`ANALYZER_VERSION` is 0.2.0
since the cyclomatic complexity metric, see its section).
Conventions mirror `adapters/typescript` (gap-closure CD2). Everything is
static: no import is executed, no file outside the request is read, and the
facts are bounded (iterative discovery, base-chain depth 16, re-export hops 8,
dotted chains of at most 32 parts, the first 256 bases of a class, at most 200
unresolved-fact warnings per request, then one notice).

**Emission order.** Per request: declarations (nodes, `CONTAINS`, `ROUTES_TO`),
then `CALLS` and `TESTS` for all files, and only then `IMPORTS` and `INHERITS`
for all files. The order is the response-budget priority: the facts that existed
before the graph facts keep their budget, so a workspace that was `ready` with
all its `CALLS` never loses them to new `IMPORTS`/`INHERITS` edges; when the
budget runs out, the graph facts are what is cut. The cut is announced once,
after the last emitting pass, by the `RESPONSE_TRUNCATED` diagnostic (status
`partial`), and edges never dangle. The output is sorted, so the order changes
nothing while the budget holds.

**`Test` nodes (replace the Function/Method node of the definition).**
`qualifiedName` keeps the module-qualified scheme
(`tests.test_orders.TestOrders.test_inner`); `attributes` is
`{"framework": "pytest" | "unittest", "cyclomatic": <int>}`, plus
`"classification": "heuristic"` when the collection is not provable (see the
runner model below). The worker answers one question: which tests does a bare
`pytest` (or `python -m unittest discover`) run from the workspace root collect?
It follows the rules of pytest's own source (`_pytest/python.py`,
`_pytest/main.py`, `_pytest/config/findpaths.py`), not a name pattern.

#### Test runner model

*Request.* The optional `runnerConfig` field is `{"files": [{"path", "content"}],
"unreadable": [path]}`: the pytest configuration files the caller found (the
worker never reads the file system; it receives only `*.py` otherwise). The
adapter reads the names in the order below at the workspace root and at every
directory that holds a Python file, bounded by `MAX_CONFIG_FILES` (1000). An
absent `runnerConfig` means "the caller found no configuration files"; a path in
`unreadable` (too large, not UTF-8) makes the configuration unknown.

*Configuration.* In a directory the first existing file of `pytest.toml`,
`.pytest.toml`, `pytest.ini`, `.pytest.ini`, `pyproject.toml` (only with a
`[tool.pytest.ini_options]` table), `tox.ini` (only with a `[pytest]` section),
`setup.cfg` (only with `[tool:pytest]`) wins (pytest 9 order; older versions know
the same names without the two toml files). A directory below the root that has a
configuration file of its own may also be the directory of a run, so a file below
it is judged under both configurations; when they disagree the test is heuristic.

*Selection.* `python_files` (default `test_*.py`, `*_test.py`; matched with
pytest's `fnmatch_ex`, a pattern with a path separator matches the full path),
`python_classes` (default prefix `Test`, also a glob), `python_functions` (default
prefix `test`), `testpaths` (used only when the run has no argument and the
directory has a configuration file), `norecursedirs` (default `*.egg .* _darcs
build CVS dist node_modules venv {arch}`), and the words `--ignore`, `--ignore-glob` and `--import-mode` of
`addopts`. The words of `addopts` are read as pytest's parser reads short options
(`_pytest/config/__init__.py` `consider_preparse`, argparse): a word that starts with
one dash walks its letters; the flags `s V h x v q l` continue the word; `k m c o`
(and `W r`, which change nothing here) take the rest of the word, or the next word
when nothing follows the letter, as their value, so `-ksmoke`, `-qk smoke`, `-vmsmoke`
and a TOML list item `-m smoke` are `-k` and `-m`; any other letter (`-nauto` of
xdist) ends the walk. `-p NAME`, `-pNAME` and a TOML list item `-p NAME` are read
like `consider_preparse` does (the name is stripped); `-p no:NAME` (a plugin is
disabled; only for the plugins whose removal can drop a test: `python`, `unittest`,
`pytest_python`, `pytest_unittest`, the essential plugins `mark`, `main`, `runner`,
`fixtures`, `helpconfig`, a name that ends in `conftest.py`, and a module of the
request; blocking any other plugin (`cacheprovider`, `asyncio`, `randomly`, `warnings`,
`doctest`, ...) changes nothing, pytest 9.2.0 and 8.4.2 `consider_pluginarg`), a
joined `-p` (`-qpNAME`) and an empty name make the collection unknown. A
name that is a module of the request (any file whose dotted path ends with it) is
read like a `pytest_plugins` entry of a test module for every run that uses the
configuration file: a `pytest_collection_modifyitems` that may drop items, or a
path hook, in it or in what it star-imports or loads through `pytest_plugins`
makes every `Test` of that run `heuristic`. A plugin module (this one, a conftest, a module
that `pytest_plugins` or a star import reaches) is also scanned as a whole for code that
may change what the session selects without a collection hook: a store, a delete or a
`setattr` on `<x>.option.*` (also through a name bound to `<x>.option`; the mark plugin
deselects from `config.option.keyword` and `config.option.markexpr` in
`pytest_collection_modifyitems`), a write to `<config>.args`, a mutation of the `args`
parameter inside a `pytest_*` function (`pytest_load_initial_conftests` may rewrite
the arguments), a pluginmanager `register` / `import_plugin` / `consider_*` of an
object that is not an instance of a class of the same module (a class with a base that is
not a class of the module or `object`, or that has such a class as a base, inherits hooks that
are not read: pluggy registers every method `dir()` lists), and `addinivalue_line` of a
collection or selection ini name (`norecursedirs`, `testpaths`, `python_files`, `python_classes`,
`python_functions`, `collect_imported_tests`, `consider_namespace_packages`, `doctest_glob`,
`addopts`, `confcutdir`, `pythonpath`) or `getini` of `norecursedirs` or `testpaths`, or
`addinivalue_line` with a name that is not a literal and not the target of a `for` over a literal
list or tuple of strings or of string pairs (`for key, value in (("markers", "..."), ...)`:
the names that the loop takes are read, and the loop caps only when one of them is such a name);
the reason is session-wide. A store, delete or `setattr` on `<x>.option.*` caps only for a field
that selects or collects (`keyword`, `markexpr`, `deselect`, `ignore`, `ignore_glob`, `importmode`,
`lf`, `failedfirst`, `newfirst`, `stepwise*`, `file_or_dir`, `pyargs`, `confcutdir`, `noconftest`,
`keepduplicates`, `collect_in_virtualenv`, `collectonly`, `doctestmodules`, `doctestglob`,
`override_ini`, `inifilename`, `rootdir`, `plugins`, `args`) or a name that is not a literal;
`config.option.verbose`, `tbstyle` or a plugin's own field (`astropy_header`, `numprocesses`) change
nothing. `<x>.option` (or `known_args_namespace`, or a name bound to it by `=` or `:`) passed to any call
other than `getattr`, `hasattr`, `isinstance`, `print`, `repr` or `str` may be written there: it caps.
A module of the request that the plugin imports (one hop; a helper that it calls with
the config) is scanned the same way, except that only a `pluginmanager` receiver counts
as a registration (an application's own pluggy manager, `tox.plugin.manager`, does not).
Reading an option (`config.option.markexpr`, `getoption`) and adding a literal
`markers` or `filterwarnings` line change nothing, and neither does a plugin that
only defines `pytest_addoption`, `pytest_pyfunc_call` or such a harmless
`pytest_configure`, nor a name outside the request (an installed plugin, as for
`pytest_plugins`). The nearest `conftest.py` up to the root contributes `collect_ignore`
and `collect_ignore_glob` lists with literal strings (the top-level assignment).
What may change the lists afterwards is read too, and only the files it names
become `heuristic`: the string literals of `append`, `extend` and `insert`
calls, of `+=`, of item stores and of assignments under `if`/`try`/`with` or in a
function ("may be ignored" paths and, for `collect_ignore_glob`, globs, joined to
the directory of the conftest and matched like `_pytest/main.py`
`pytest_ignore_collect`, for the file and for every directory above it). A
non-literal argument or value, an alias (`x = collect_ignore`) or any other use
makes every test below the conftest `heuristic`. Any other option that
changes collection (`-k`, `-m`, `-o`, `--deselect`, `--pyargs`, `-c`,
`--noconftest`, ... in any spelling above) or a conftest hook that filters items (`pytest_ignore_collect`,
`pytest_collect_file`, `pytest_collect_directory`, `pytest_pycollect_makeitem`,
`pytest_collection_modifyitems` that removes items, defined, assigned or imported
in the conftest) makes the collection unknown. Hooks are found wherever the
module binds them: a def (also in a class body, a plugin class that
`pluginmanager.register` adds, or under `if`/`try`/`with`/a loop/`match`), an
import or an assignment of the name. A conftest also gets the attributes of the
modules it star-imports (pluggy reads `dir(plugin)`): a star import is resolved to
a module of the request (an absolute name by the end of its dotted path, a
relative one from the directory of the file) and scanned, with the star imports
and `pytest_plugins` of that module; a star import that names no module of the
request makes the tests below the conftest `heuristic`, except the standard
library and `pytest` (they bind no hook). The modules that a conftest's
`pytest_plugins` names are read like the conftest: a literal entry (a string, a
list, tuple or set of strings, also assigned under a condition or extended by a
call) that names a module of the request (any file whose dotted path ends with
the entry) is scanned for the same hooks, and its own `pytest_plugins` too; a hook
there, a module that cannot be parsed, or a non-literal value makes the tests
below the conftest `heuristic`. An entry outside the request (an installed plugin
such as `pytester`) changes nothing. Unknown or conditional means `heuristic`; a
rule that excludes a file or directory means no `Test` node at all. An import of
`collect_ignore` or `collect_ignore_glob` into a conftest (or one that a
star-imported module binds) makes the tests below it `heuristic`.

*Session-wide hooks.* pytest calls `pytest_collection_modifyitems` through
`config.hook` for every item of the session, so a `pytest_collection_modifyitems`
that may drop items in any conftest (not only those above a file), in a module that
a conftest star-imports or loads through `pytest_plugins`, or in a plugin module
that a test module loads through its own `pytest_plugins` (read in test modules too),
makes every `Test` of the request `heuristic`; so does a path hook of a plugin
that a test module loads, and a non-literal `pytest_plugins` of a test module.
pluggy binds the arguments by name, so the list is the parameter named `items`
wherever it stands (or `session.items`). Any use of it other than reading
(`for`, `len`, indexing, `sort`/`reverse`/`append`, `add_marker` on its elements)
is a removal: a store or delete on it, a call on it that is not one of those, an
alias, a return. A same-module helper that receives the list is read once with the
same rule (the parameter bound by position or keyword); a call that cannot be
followed (an imported helper, a second hop, `*args`) counts as a removal.

*Conflicts.* In the default `prepend` import mode two collected modules with the
same basename outside packages cannot both import (pytest reports an import error
for the later one and stops). Which one is the later depends on the order of
`testpaths` and of the arguments, so every member of such a group is `heuristic`.
`--import-mode importlib` lifts this.

*Classes and functions.* A `Test*` class is collected unless it defines
`__init__` or `__new__` (own or inherited from an in-workspace base), has a false
`__test__` (own or inherited; a non-literal `__test__` makes it heuristic), is an
abstract class (an `ABC`/`ABCMeta` proof with abstract methods; a class with a
concrete subclass in the workspace stays a test through that subclass), or is
decorated with something the worker cannot read (`@dataclass` removes it; an
unknown decorator makes it heuristic). The same `__test__ = False` rule applies
to functions and modules. A function or method that is a fixture
(`@pytest.fixture`, `@pytest_asyncio.fixture`, also through aliases) is not a
test; a decorator of unknown effect makes the function heuristic.

*unittest.* A `TestCase` subclass (proof: an in-workspace base chain of at most 16
hops reaching `unittest.TestCase` / `unittest.IsolatedAsyncioTestCase`) is
collected by pytest in any collected file regardless of its name, and by
`python -m unittest discover` when the file is `test*.py` inside a chain of
packages with `__init__.py`. A `TestCase` in a file that neither pytest nor
unittest discovery would load is `heuristic`; an unproven base whose name ends in
`TestCase` (for example `django.test.TestCase`) is `heuristic`.
A module that binds `load_tests` at top level, or whose package chain has an
`__init__.py` that does (the loader calls it and uses the suite it returns), is not
proven by unittest discovery: a test that only that discovery would load is
`heuristic`.

| Construct | Is a Test when |
|---|---|
| module-level `def`/`async def test*` | the file is collected under the model above; `verified` when the rule is exact, `heuristic` when a conditional rule, a conflict or unknown configuration decides; `tests.py` / below a `tests` directory is `heuristic` unless a `python_files` pattern selects it; never `conftest.py` / `__init__.py` |
| method `test*` of class `Test*` | collected module, class collected as above; a nested `Test*` class only inside a collected class |
| method `test*` of a `TestCase` subclass | proof above: `verified`; unproven base ending in `TestCase`, or a file no runner loads: `heuristic` |

Not tests: a `test_*` function in a non-test module, a nested `def test_*`, a
`Test*` class with `__init__`/`__new__`, a method without the `test` prefix,
a fixture. `CONTAINS` comes from the File (functions) or the Class (methods).
Tests that pytest only reaches through an import into a collected module, a
generated name (`setattr`, `parametrize` ids are not nodes) or an inherited class
body of another module are not modelled and stay missing.

**`TESTS`** (Test → in-workspace symbol): one edge per CALLS edge of a Test
whose target is neither `UnknownExternal` nor a `Test`, with the same target,
resolution, ambiguity and a `TESTS:` rationale (`ast-span` evidence on the
call). A `heuristic` Test classification (unproven TestCase base, or a
`tests.py` / tests-directory module) weakens a `verified` call to `heuristic`.

**`INHERITS`** (Class → base): one edge per base expression (`Base[int]`
names its value, keyword arguments such as `metaclass=` are not bases, a bare
`object` is skipped). Same-module classes, imported classes (also through
dotted chains `pkg.mod.Base`, aliases and package `__init__` re-exports) →
`verified` to the `Class` node (a class defined inside a function body is not a
module or class attribute, so no base expression resolves to it); external
dotted names → `heuristic` to `UnknownExternal` with an ambiguity; builtin class
names not bound in the module (a fixed table, the union over Python 3.8 to
3.14, not the running interpreter's) → `heuristic` to
`UnknownExternal "builtins.<name>"`; anything else (calls, undefined names,
names of a workspace module that does not define the class) → `unresolved` + an
`UnknownExternal` node + a warning. Repeated bases of one class yield one edge;
only the first 256 bases are analysed, announced by one
`INHERITS bases truncated:` warning. Bases are resolved with Python scope rules (see "Call rules"): a name bound in an
enclosing function scope or rebound at module level before the class statement
(an assignment, a second class or def, a conditional import) is not the workspace
class of that name: a workspace candidate whose binding is stable is `verified`,
one whose binding may denote another object is `heuristic` with the candidate in
the ambiguity and the reason in the rationale. The binding is stable in the module
that defines the class too: a class that its own module rebinds after the class
statement (a `try`/`except` accelerator import, an assignment, a later import or
star import, a `global` write; for a nested class `Outer.Inner` also the name
`Outer` and the body of `Outer`) is `heuristic` when another module names it. A
name that a package `__init__` re-exports by an import is followed to the class,
but the hop is capped (the edge is `heuristic`) when the `__init__` binds the name
by anything other than top-level import statements (an import under
`try`/`if`/`with` or in a loop, an assignment, a def or class) or a function
declares it `global`; several top-level imports are fine (the last wins). A base
defined in a function body resolves only inside that body.
`typing.Protocol`
and `abc.ABC` bases are plain `INHERITS`: Python has no `implements` clause and
a Protocol is structural; the worker emits no `IMPLEMENTS`.

**`IMPORTS`** (File → File | UnknownExternal): module-level `import` /
`from … import` statements, including those inside module-level
`if`/`try`/`with`/loop blocks (never function or class bodies). Targets are
workspace files by dotted module name (`a/b/__init__.py` beats `a/b.py`);
`from a.b import c` targets the submodule `a.b.c` when it is a workspace
module, else `a.b`; relative imports resolve against the file's package
directory. An existing workspace file → `verified`; a module whose root is not
a workspace module → `heuristic` to `UnknownExternal "<module>"` with an
ambiguity; a PEP 420 namespace package (a workspace directory of modules
without `__init__.py`) → `heuristic` to `UnknownExternal "<package>"` with a
namespace ambiguity and no warning; a relative import that finds no file (or
climbs above the workspace), or a missing submodule of a workspace package →
`unresolved` + warning, where `from . import name` / `from .. import name`
name the target by the imported name (`.name`, `..name`). An import under a configuration guard (`TYPE_CHECKING`, `sys.version_info`,
`sys.platform`, `sys.implementation`, `hexversion`), in an `except`/`else` branch of a
`try`, in a non-constant `if` branch or in a loop body may not run: a workspace
target is `heuristic` with the reason as ambiguity (a constant `if True` / `if 0`
branch and the `try` body or `finally` keep `verified`). `from pkg import name`
where the package `__init__` binds `name` imports the package (`verified`) and only
maybe the submodule (`heuristic`). A file in a directory without `__init__.py` that
imports a module that also exists as a sibling file (the script directory is
`sys.path[0]`) gets a `heuristic` edge to each candidate.
A module importing
itself produces no edge. A file whose directory or stem is not an identifier
(`settings.local.py`, `my-pkg/mod.py`) defines no importable module. Source-root
layouts (`src/pkg/...`) are not detected: module names are workspace-relative.

## 4. Hata yanıtı — `status: "error"`

```json
{
  "id": null,
  "protocolVersion": "1",
  "status": "error",
  "error": { "code": "INVALID_ARGUMENT", "message": "..." }
}
```

- İstek düzeyi sorunlar (şema ihlali, mutlak yol, `..` kaçışı, duplicate
  yol, bilinmeyen `type`, bilinmeyen `protocolVersion`, bozuk JSON —
  derin iç içe JSON'un `RecursionError`'u dahil — ve UTF-8 bozuk satır)
  tüm isteği reddeder; döngü DEVAM EDER — sonraki satır işlenir.
- `id`, satır ayrıştırılabilirse istemcinin gönderdiği değerle echo
  edilir; ayrıştırılamazsa/geçersizse `null`. Bozuk satır döngüyü düşürmez.
- A string `id`, a `files[].path` or a `files[].content` that holds a lone
  surrogate (for example from a `\ud800` JSON escape) is rejected with
  `INVALID_ARGUMENT` (`... must be valid Unicode text (it contains a lone
  surrogate)`); such an `id` is answered with `id: null`.
- A response that still cannot be encoded as UTF-8 is replaced by an
  `INTERNAL_ERROR` line (`the response could not be encoded as UTF-8 (it
  contains a lone surrogate)`) that echoes the request `id` when the id itself
  can be encoded; the process keeps running.
- Decoding, analysis and serialization of each request are guarded: any other
  failure (`MemoryError`, `RecursionError`, …) becomes an `INTERNAL_ERROR`
  line with a fixed message (`the request could not be answered`, or `the
  response could not be serialized`), and stderr gets one log line naming only
  the error type. An uncaught error ends the worker with one log line
  (`worker stopped by an unexpected error (<type>)`); no traceback is printed,
  so no install path or user name reaches the adapters' stderr excerpts.
- Kodlar yalnızca TŞ §10.1 + K-008 kümesinden: `INVALID_ARGUMENT`,
  `INTERNAL_ERROR`, `LIMIT_EXCEEDED` (kaynak sınırları — yukarıdaki
  tablo). Worker kendi hata kodu icat etmez.
- Dosya düzeyi ayrıştırma sorunları HATA DEĞİLDİR → `status:"partial"` +
  `diagnostics`; bozuk dosyadan yalnızca File node (sourceHash'li) yayımlanır,
  sağlam dosyaların grafiği üretilmeye devam eder.

## 5. Sürüm alanı

- `protocolVersion` istekte opsiyoneldir; mevcutsa `"1"` olmalıdır.
  Desteklenmeyen sürüm `INVALID_ARGUMENT` döner.
- Yanıt her zaman `protocolVersion: "1"` taşır; `worker.analyzerVersion`
  worker.py `ANALYZER_VERSION` (0.2.0) ile senkron tutulur ve
  `Evidence.analyzerVersion`'a yazılır. TS adapter sabiti
  (`PYTHON_WORKER_ADAPTER_VERSION`) aynı değeri taşır.
- Kırılabilir değişiklik (alan adı/anlamsal değişim) → sürüm artışı; yeni
  alan eklemek sürüm artışı gerektirmez.

## 6. Determinizm sözleşmesi (TŞ §8 invariant iv/vi)

- Aynı `files` girdisi → birebir aynı yanıt satırı (kabul koşusu bunu iki
  koşum arasında bayt-bayt doğrular — `tests/python-worker.test.ts`).
- Kaynaklar relativePath sırasıyla işlenmez; node/edge/evidence çıktısı
  kanonik anahtarla sıralanır (node: kind+qualifiedName+relativePath;
  edge: kind+uçlar+resolution; evidence: canonical JSON). Saat okunmaz;
  ortam okunmaz (stdlib dışı import yok).
- `ast.parse` deterministiktir; `ast.unparse` (UnknownExternal kaynak
  metni için) aynı sürümde deterministiktir. Çıktı `ensure_ascii=False`,
  kompakt ayraçlarla UTF-8 yazılır.

## 7. Kabül koşusu (fixture)

`examples/fixture-python-app/` (3 dosya: app.py, services/
orders_service.py, repositories/order_repository.py) stdin üzerinden
gönderilir; kabul testleri `tests/python-worker.test.ts` ve
`adapters/python/test/python-adapter.test.ts` (`npx vitest run <dosya>`,
kökten). Test bootstrap'ı python'ı HER TURDA yoklar; worker script yoksa
suite AÇIKÇA fail eder — eksik teslimat sessiz skip/yeşil ile
geçiştirilmez; skip yalnızca python bulunamadığında meşrudur
(çalıştırılamadı olarak raporlanır):

- **Pozitif:** `POST /orders → app.add_order →
  services.orders_service.create_order →
  repositories.order_repository.save` zinciri; `create_order →
  _validate_order`, `self._stamp`, modül fonksiyonu `save` verified CALLS;
  `GET /orders`, `POST /orders` ROUTES_TO verified (route-attribute);
  her verified kenar ≥1 evidence ve span satırı/hash'i fixture metniyle
  eşleşir; node/edge türleri TŞ §8 kataloğu içinde.
- **Negatif:** boş/eksik `files`, eksik `content`, bilinmeyen alanlar,
  `..` segmenti, mutlak yol, sürücü harfi, backslash, boş segment,
  duplicate path, eksik/geçersiz `id`, bilinmeyen `type`,
  bilinmeyen `protocolVersion`, maxNodes aralık dışı → `INVALID_ARGUMENT`
  + id echo; bozuk JSON satırından (5000 katman derin JSON dahil —
  RecursionError catch'i) sonra worker yaşamaya devam eder.
  Sınırlar: 2 MB içerik ve 5001 dosya → `LIMIT_EXCEEDED`.
- **Partial:** sözdizimi hatası → `status:"partial"` + dosya+satır taşıyan
  tanı; bozuk dosyadan uydurma bildirim yok; sağlam dosyanın grafiği
  üretilir. `maxNodes` bütçesi → `RESPONSE_TRUNCATED` + dangling yok.
- **Determinizm:** aynı istek iki koşuda birebir aynı yanıt satırı.
