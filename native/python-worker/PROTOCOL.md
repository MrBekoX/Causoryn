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
| `verified` | Hedef AYNI modülde tanımlı: modül düzeyi ad (def/class), `self.<m>` (sarmalayan sınıfın üye tablosu), `AynıModülSınıfı.<m>`. Decorator-handler ilişkisi (ROUTES_TO) her zaman verified'dır — dekoratör handler'ın kendisine sözdizimsel bağlıdır. |
| `heuristic` | Hedef IMPORT EDİLEN modül sembolü (analiz setinde ya da dışında). Kenar `ambiguity` taşır. **Tam type inference YOK — dürüst sınırlama (TŞ §7 Python satırı: monkey-patching, runtime DI).** |
| `unresolved` | Çözülemeyen çağrılar: yerel değişken/parametre üzerinden çağrı, built-in'ler (`list`, `isinstance`), tanımsız adlar. Hedef açık UnknownExternal node'dur; **uydurma hedef/kenar üretilmez**. |

Örnek zincir (fixture): `POST /orders → app.add_order` (ROUTES_TO,
verified) → `services.orders_service.create_order` (heuristic; import) →
`repositories.order_repository.save` (heuristic; import) ve
`create_order → _validate_order` (verified; aynı modül).

### Route kuralları (seçili L3 — "python-decorator-route-pattern")

- `@carrier.get("/path")` / `post` / `put` / `patch` / `delete` / `head` /
  `options` / `trace` → Endpoint `{VERB} {path}`. Taşıyıcı adına (`app`,
  `router`, `api`, `bp`...) kısıt konmaz; dekoratör kullanımında bu adlar
  fiilen rota kaydı içindir (bilinen-ad kuralı).
- `@carrier.route("/path")` / `@carrier.api_route("/path")` → Flask tarzı:
  `methods=["GET","POST"]` kwarg'ındaki her method için bir Endpoint;
  belirtilmezse Flask varsayılanı **GET**. The methods list is de-duplicated
  in source order; each entry is bounded at 200 characters. More than 16
  distinct entries (`MAX_ROUTE_METHODS`) → only the first 16 are used and a
  warning says so (`<file>: the methods list of decorator '<carrier>.<attr>'
  on <handler> has <n> distinct entries; only the first 16 were used`).
- **Taşıyıcı basit ad DEĞİLSE** (ör. `@routers["main"].get("/x")`,
  subscript/nitelik zincirli taşıyıcı): endpoint ÜRETİLMEZ ve `warnings`'e
  açık not yazılır — "sessiz kesim yoktur" disiplini (takım denetimi
  bulgusu). HTTP-verb/route adlı attr içermeyen dekoratörler rota adayı
  olmadığından sessiz atlanır.
- Endpoint yolu LİTERAL string sabiti OLMALIDIR (`ast.Constant`); değişken
  / ifadesel yol → endpoint ÜRETİLMEZ + `warnings`'e açık not (sessiz kesim
  yoktur).
- A lone surrogate in a route literal (path or `methods` entry, for example
  `"\ud800"`) cannot be written as UTF-8: it is replaced by its `\uXXXX`
  escape text (`\ud800`), deterministically, before the path is bounded at
  512 characters; the rest of the batch is analyzed as usual.
- Modül düzeyi çağrılar (`app = FastAPI()` vb.) caller'sızdır → CALLS
  üretilmez (`unsupportedConstructs: "module-level-calls"`).

### `unsupportedConstructs` (bu dilimde modellenmeyenler)

`monkey-patching`, `runtime-dependency-injection`,
`dynamic-import (importlib/__import__)`, `local-variable-type-inference`
(yerel değişkene atanan nesnenin metot çağrısı çözülmez),
`module-level-calls (no caller)`, `decorator-arg-non-literal-path`,
`function-level-imports (module-level import table only)`,
`pytest-configuration-overrides (python_files / python_classes /
python_functions of pytest.ini or pyproject.toml are not read)`.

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
`"classification": "heuristic"` when the discovery rule is not exact (see the
table). Discovery follows
pytest's default rules (docs.pytest.org, "Conventions for Python test
discovery": files `test_*.py` or `*_test.py`, `test`-prefixed functions,
`Test`-prefixed classes without `__init__`):

| Construct | Is a Test when |
|---|---|
| module-level `def`/`async def test*` | the file is `test_*.py` or `*_test.py` (pytest's defaults): `verified`; or `tests.py` / below a `tests`/`test` directory (a convention only, projects configure `python_files` for it): `heuristic`; never `conftest.py` / `__init__.py` |
| method `test*` of class `Test*` | test module (same two classes as above, inherited by the methods), the class defines neither `__init__` nor `__new__`; a nested `Test*` class only inside a collected class |
| method `test*` of a module-level `TestCase` subclass | any file; base chain of at most 16 in-workspace hops (followed across files, a pure function of the class graph, independent of declaration order) reaches `unittest.TestCase` / `unittest.IsolatedAsyncioTestCase`: `verified`; an unproven base whose name ends in `TestCase` (for example `django.test.TestCase`): `heuristic` |

Not tests: a `test_*` function in a non-test module, a nested `def test_*`, a
`Test*` class with `__init__`, a method without the `test` prefix. `CONTAINS`
comes from the File (functions) or the Class (methods).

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
`INHERITS bases truncated:` warning. `typing.Protocol`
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
name the target by the imported name (`.name`, `..name`). A module importing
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
