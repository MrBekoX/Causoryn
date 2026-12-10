# Roslyn Worker stdin/stdout Protokolü — v1

> Kanıt: TŞ v2.1 §7 (Roslyn sidecar, "L2, controller/minimal API L3"), §8
> (Unified Evidence & Knowledge Graph sözleşmesi), §23 (Faz B). Alan adları,
> `packages/domain/src/snapshot.ts`'teki createSnapshot GİRDİ sözleşmesiyle
> (SnapshotNodeInput / SnapshotEdgeInput / SnapshotEvidenceInput — NodeRef
> uçlu, ID'siz) birebir hizalıdır; graph-schema.ts'teki GraphNode'tan fark,
> kimlik alanının `location` yerine `relativePath` olmasıdır.

**Causoryn Roslyn sidecar worker** — LLM çalıştırmayan, yerel ve
deterministik C#/ASP.NET Core çözümleyicisi. Süreç stdin'den satır satır
istek okur, her isteğe tek satır JSON yanıt döner ve analiz boyunca kullanıcı
workspace'ine HİÇBİR YAZMA yapmaz (ADR-008; derleme tamamen bellek-içindedir).

- **Çalışma zamanı ve derleyici.** Worker `net10.0` hedefler ve `.NET 10` ile çalışır.
  `Causoryn.RoslynWorker.csproj`, `Microsoft.CodeAnalysis.CSharp` sürümünü `5.12.0` olarak sabitler.
- **Taşıma:** yerel stdio; satır-bazlı JSON (her mesaj birebir tek satır).
- **Kodlama:** BOM'suz UTF-8; JSON içi yeni satırlar `\n` kaçış dizisidir,
  bu yüzden framing bozulmaz.
- **stdout disiplini (kırmızı çizgi):** stdout'ta YALNIZCA protokol satırları
  taşınır; tüm loglar `stderr`'e yazılır (`[roslyn-worker] ` öneki ile).
- **Kodlama kuralı:** JSON anahtarları domain'deki alan adlarıyla aynıdır
  (camelCase); opsiyonel alanlar `null` yerine YOK olarak yazılır — tek
  istisna `id` alanıdır (hata yanıtlarında açıkça `null` taşınır).

## 1. Mesaj çerçeveleme

```
stdout ← {"id":...,"status":"ready",...}\n     (istek başına tam olarak bir satır)
stderr ← [roslyn-worker] ...                   (loglar; protokolün parçası değil)
```

- İstemci, worker sürecini başlatır ve stdin'e istek satırları yazar.
- Her boş olmayan satır bir istektir; boş satırlar sessizce atlanır.
- Worker süreci istemci stdin'i kapattığında (EOF) `0` çıkış kodu ile biter.
  Yalnızca stdio kablosu kırılırsa (`IOException`) `1` ile biter.

## 2. İstek — `type: "analyze"`

```json
{
  "id": "fixture-orders-1",
  "type": "analyze",
  "protocolVersion": "1",
  "files": [
    { "path": "Controllers/OrdersController.cs", "content": "... kaynak kod ..." }
  ],
  "referenceDirs": ["C:/dizin/dll/ler"]
}
```

| Alan | Tür | Kural |
|---|---|---|
| `id` | string \| sayı | **Zorunlu.** Yanıtta birebir echo edilir. |
| `type` | string | **Zorunlu.** Yalnızca `"analyze"` desteklenir. |
| `protocolVersion` | string | Opsiyonel. Varsa `"1"` olmalıdır. |
| `files` | dizi | **Zorunlu, en az 1.** Bellek-içi kaynak çantası. |
| `files[].path` | string | **Zorunlu.** Workspace-relative POSIX yolu. Mutlak yol, `""`/`.`/`..` segmentleri reddedilir. Aynı yol iki kez verilemez. |
| `files[].content` | string | **Zorunlu.** Tam kaynak kod. |
| `referenceDirs` | string[] | Opsiyonel. Ek MetadataReference dizinleri (ör. NuGet DLL'leri). Mevcut olmayan dizin uyarı üretir, hata değil. Only fully qualified local paths are used; an entry that is, or has an ancestor directory that is, a symbolic link or junction is rejected with a warning (the C# adapter sends real paths). `.dll` entries smaller than 128 bytes (empty files, FIFOs) or larger than 64 MiB are skipped without being opened. |
| `maxNodes` | tam sayı | Opsiyonel (güvenlik bulgusu 4). Yanıt node bütçesi; `1..MaxResponseNodes` aralığında olmalı, dışı `INVALID_ARGUMENT`. Verilmezse `MaxResponseNodes` uygulanır. |
| `projects` | dizi | Optional MSBuild project model (see "Projects" below). Absent → every file shares one compilation. |

İstek nesnesinde bilinmeyen alan → `INVALID_ARGUMENT` (kesin şema reddi,
Zod strictObject disipliniyle aynı).

### Kaynak sınırları (TŞ §9 resource budget; K-010: yalnızca boyut limitleri)

| Sınır | Değer | Aşım davranışı |
|---|---|---|
| `MaxRequestLineChars` | 64.000.000 char (UTF-8'de kötümser bayt üst sınırı; 64 MB bayt bütçesini aşamaz) | Satır newline'a kadar DISCARD edilir; `id: null` + `LIMIT_EXCEEDED` yanıtı yazılır, döngü devam eder. |
| `MaxFileCount` | 5.000 dosya/istek | İstek reddedilir: `LIMIT_EXCEEDED`. |
| `MaxFileContentBytes` | 2.000.000 bayt/dosya (TŞ §20 `maxFileBytes` ile uyumlu) | İstek reddedilir: `LIMIT_EXCEEDED`. |
| `MaxResponseNodes` | 250.000 node/yanıt (güvenlik bulgusu 4; istek `maxNodes` ile altında seçilebilir) | Sert tavan ya da istek bütçesi dolunca aşan node'lar YAYINLANMAZ; uçları yayınlanmayan kenarlar da düşer (dangling yok). Yanıta `RESPONSE_TRUNCATED` tanısı düşer ve `status: "partial"` olur — sessiz kesim yoktur. |
| `MaxEmittedTextLength` | 1024 char/metin | Every text the worker copies out of the source is capped: qualified names (namespace prefixes, types, members, symbol display names), call texts of unresolved calls, base-type texts, Endpoint route paths and `MapMethods` verbs, and ambiguity candidates. A longer text becomes its first characters + `~` + the first 16 lowercase hex digits of the SHA-256 (UTF-8) of the whole text, at most 1024 characters in total; the cut never splits a surrogate pair. Deterministic, and distinct long texts stay distinct. Texts within the cap are emitted unchanged; capping adds no diagnostic. |
| `MaxAmbiguityCandidates` | 64 aday/belirsiz çağrı noktası | Only the first 64 `CandidateSymbols` of an overload or constructor overload ambiguity are listed (each capped as above); the `reason` then ends with `Only the first 64 of <n> candidates are listed.` |
| `MaxResponseChars` / `MaxDiagnosticResponseChars` | 60.000.000 char/yanıt, en çok 16.000.000'i derleyici tanıları için | The serialized JSON length of every node, edge, evidence record (counted twice: in the edge and in the top-level `evidence` list), warning and compiler diagnostic, plus the envelope and a span reserve, is charged against this budget; compiler diagnostics may use at most `MaxDiagnosticResponseChars` of it. Once it is reached nothing more is admitted: further nodes, edges, evidence, warnings and diagnostics are NOT emitted (edges never dangle; an edge already emitted keeps the evidence it has), later analysis phases are skipped, one warning `further warnings were not emitted: the response size budget was reached` is added, and the response gets a `RESPONSE_TRUNCATED` diagnostic (`relativePath: ""`, `line: 0`, message `response size budget reached (60000000 serialized characters, at most 16000000 of them for compiler diagnostics); … were not emitted`) and `status: "partial"`. The budget stays below the C# adapter's default response line cap (`DEFAULT_RESPONSE_MAX_CHARS`, 64 × 1024 × 1024 characters) for short, medium and long names, so a truncated response is still accepted as partial; the indexer then keeps the C# files of that run out of its file-facts cache. Output for normal code is byte-identical. |

Sınırlar sabittir (protokol v1'de istekte yapılandırılamaz) ve aynı girdiye
deterministik davranışı korur. Çalışma zamanı ayrıca parser/gezinme için
geniş stack'li thread kullanır; AST gezinme derinliği 1000'i aşan alt
ağaçlar atlanır ve dosya başına bir kez `ADAPTER_INTERNAL` tanısı + uyarı
verilir (analiz `partial` olur — süreç StackOverflow ile ölmez). Declarations
(namespaces, types and their members) have the same 1000-level limit, checked
right after parsing; each part of a dotted namespace name counts as one level.
A file that nests deeper is removed from the analysis set before compiling: it
gets one `ADAPTER_INTERNAL` diagnostic (`declaration nesting depth exceeded the
1000 limit; the file was removed from the analysis set`) plus one warning, and
the response is `partial`. Roslyn builds declarations with recursion that has
no stack guard. Roslyn compiles in parallel on thread-pool threads; the
worker's runtimeconfig gives every runtime thread the same 256 MB stack as the
main loop (`System.Threading.DefaultStackSize`).

### Referans keşfi (otomatik)

Worker, istekte `referenceDirs` yoksa kurulum kökünden iki ref-pack'i arar:
`packs/Microsoft.NETCore.App.Ref/<en-yeni>/ref/netX.Y` ve
`packs/Microsoft.AspNetCore.App.Ref/<en-yeni>/ref/netX.Y`. Kök adayları
sırayla: `DOTNET_ROOT` ortam değişkeni → dotnet host konumu (yalnızca host
`dotnet(.exe)` ise) → standart kurulum yolu (Windows: `%ProgramFiles%\dotnet`;
Unix: `/usr/share/dotnet`, `/usr/lib/dotnet`).

- Pack'ler bulunursa tüm üst-dizin DLL'leri referans olarak eklenir ve
  `warnings`'e açık not yazılır.
- BCL pack'i yoksa: yalnızca `System.Private.CoreLib` eklenir (çalışma
  zamanı düşüşü) — kaynak-içi CALLS/CONTAINS etkilenmez, BCL türevleri
  çözümsüz kalır ve uyarı yazılır.
- A `DOTNET_ROOT` that is not a fully qualified local path (relative, UNC
  or device path) is ignored before any file system access and reported
  with the warning `DOTNET_ROOT is not a fully qualified local path and was
  ignored`.
- Every reference is loaded on its own: a DLL that cannot be opened or read
  (removed, locked, no permission) is skipped with the warning
  `reference '<file>' could not be loaded and was skipped (<exception>)`;
  the rest of the analysis continues.
- ASP.NET pack'i yoksa: controller/minimal API öznitelikleri semantik
  çözümlenemez → bilinen-ad kuralı heuristic ROUTES_TO üretir (aşağıda).
  Bu bir uyarı olarak da bildirilir.

### Projects (optional `projects` field)

SDK-style projects get `global using` directives generated by the .NET SDK at
build time (`<ImplicitUsings>enable</ImplicitUsings>`, `Using` items), and
MSBuild compiles every project separately. The adapter
(`adapters/csharp-roslyn/src/project-model.ts`) evaluates `.csproj` and
`Directory.Build.props` files read-only inside the workspace and sends the
result; the worker never reads project files itself.

```json
"projects": [
  {
    "path": "src/App/App.csproj",
    "assemblyName": "App",
    "globalUsings": [
      { "name": "System" },
      { "name": "System.Math", "static": true },
      { "name": "System.Text.StringBuilder", "alias": "SB" }
    ],
    "projectReferences": ["src/Lib/Lib.csproj"],
    "preprocessorSymbols": ["DEBUG", "NET10_0", "NET10_0_OR_GREATER"]
  }
]
```

| Field | Type | Rule |
|---|---|---|
| `path` | string | **Required.** Workspace-relative POSIX path of a `.csproj` file; same path rules as `files[].path`. Paths are unique and at most one project per directory. |
| `assemblyName` | string | Optional; `^[A-Za-z0-9_][A-Za-z0-9_.-]{0,255}$`. Default: the project file name without extension (duplicates get a `.2`, `.3` suffix and a warning). |
| `globalUsings` | object[] | Optional, ≤ 512. `name`: dotted C# name (identifier segments only); `alias`: one identifier; `static`: boolean. An entry whose `name` is not a dotted C# name, whose `alias` is not one identifier, or that is `static` together with an `alias` is dropped with a warning (it never reaches the generated tree); an unknown field, a missing `name` or more than 512 entries still reject the request. |
| `projectReferences` | string[] | Optional, ≤ 512. Workspace-relative `.csproj` paths. |
| `excludedSources` | string[] | Optional, ≤ 5000 (the file limit; more rejects the request with `LIMIT_EXCEEDED`). Workspace-relative POSIX paths of request files inside the project's directory that the project does not compile: a `Compile Remove`, `EnableDefaultCompileItems=false`, `EnableDefaultItems=false`, a `DefaultItemExcludes` entry, or the SDK's own excludes (`bin/**`, `obj/**`, `**/.*/**`, `**/*.user`, ...). The worker leaves these files out of the analysis (no node, no edge, no diagnostic of theirs) and says so in one warning. Entries outside the project's directory are ignored. Absent: every file of the directory is compiled. |
| `compileItemsUncertain` | boolean | Optional. A `Compile Remove` the adapter could not evaluate (an MSBuild expression in its spec that is not an unconditional literal project property; a property that a `<Choose>` block or a followed `<Import>` also sets is not one, whatever its value in the project body, a `Choose` block that holds a `Compile` item other than a literal `Remove`, a pattern that matches only when the case is ignored, an `<Import>` of a file that holds `Compile` items under a condition it cannot evaluate (any condition that reads a property other than `$(Configuration)` is one), an imported file that sets a compile-set property) or a compile-set property it could not read (`EnableDefaultCompileItems`, `EnableDefaultItems`, `DefaultItemExcludes` under a condition or with an expression). The `CONTAINS` and `TESTS` edges of every test in the project's files are `heuristic` (`ambiguity.reason`: the project has a Compile item the adapter cannot evaluate). A `Compile Include` the adapter cannot evaluate does not set this flag: an `Include` only adds files, so the evaluated set stays a subset of MSBuild's (a warning says the files it adds may be missing). Absent or `false`: the compile set is known. |
| `compileUncertainSources` | string[] | Optional, ≤ 5000, paths like `excludedSources`. Request files that a `Compile Remove` with a literal spec (after the unconditional literal project properties in it are expanded) may remove in some builds: its `Condition` the adapter cannot evaluate, its condition or group reads `$(Configuration)` (a Remove that applies in one configuration only), it stands inside a `<Choose>` block, or it stands in an `<Import>`ed file whose own condition the adapter cannot evaluate (the project-wide `compileItemsUncertain` is set as well). The files its spec matches (the case ignored) that the project otherwise compiles. Per file, not per project: the tests of these files are `heuristic` (as with `compileItemsUncertain`), a controller route or Minimal API registration declared in them gets **no endpoint** and a warning, like a route inside `#if`, and their `CALLS`, `INHERITS` and `IMPLEMENTS` edges are `heuristic` (`ambiguity.reason`: the file may not be compiled by the project). Other files of the project keep their facts. Absent: none. |
| `preprocessorSymbols` | string[] | Optional, ≤ 1024 (more rejects the request with `LIMIT_EXCEEDED`). The conditional-compilation symbols of the Debug configuration the project's files are parsed with: the project's `DefineConstants` (including `Directory.Build.props`), `DEBUG` and `TRACE` of the configuration, and the target-framework symbols (`NET10_0`, `NET10_0_OR_GREATER`, `NETCOREAPP3_1_OR_GREATER`, `NETSTANDARD2_0`, `NETFRAMEWORK`, ...). Each entry is one C# identifier of at most 256 characters; other entries are dropped with one warning; the list is sorted and de-duplicated. Absent: the worker parses with no symbol defined (the behaviour before this field existed). The adapter (`adapters/csharp-roslyn/src/preprocessor-symbols.ts`) computes the list from the MSBuild evaluation; the worker never reads project files itself. |

Unknown fields, invalid project names or paths → `INVALID_ARGUMENT`; more than
1024 projects or a list over its bound → `LIMIT_EXCEEDED`. Invalid global
usings are dropped instead: the first one of a project gets a detailed warning
(`global using '<name>' of project '<path>' was skipped: it is not a dotted C#
name` / `… it has an alias that is not a C# identifier (…)` / `… it is both
static and aliased`), the rest one count (`<n> further global usings of project
'<path>' were skipped for the same kinds of reasons`). The identifier pattern
classifies UTF-16 code units, so a character outside the Basic Multilingual
Plane (a surrogate pair, which C# does not accept in identifiers either) makes
a name invalid; the adapter refuses such names before sending. The C# adapter
keeps every project within these bounds before sending: at most 512 global
usings (the SDK defaults first, then the other items in evaluation order) and
at most 512 ProjectReferences (the last ones in ordinal order are dropped),
each cut reported with a warning, so one large project does not get the whole
request rejected.

Semantics:

- A source file belongs to the project whose directory is its nearest ancestor
  (MSBuild default compile globbing). Files outside every project share one
  compilation, exactly as when `projects` is absent. A file the project does not
  compile (`excludedSources`) belongs to no compilation: it is not analysed.
  The adapter (`adapters/csharp-roslyn/src/compile-items.ts`) evaluates the
  items in MSBuild order: `Directory.Build.props` (before the SDK glob, so its
  `Compile Remove` removes nothing the glob adds later), the SDK glob
  `**/*.cs` minus `$(DefaultItemExcludes);**/.*/**` (read from the SDK's
  `Microsoft.NET.Sdk.DefaultItems.props` / `.targets`, version 10.0.115 on disk),
  then the project's own items, in document order, with the literal `Compile`
  items of a plain `<Import>` (a literal path, `$(MSBuildThisFileDirectory)` and
  `$(MSBuildProjectDirectory)` expanded, `Condition` absent, an `Exists('literal')`
  or an evaluable comparison) applied at the import's position; an import whose
  file holds no `Compile` item changes nothing, and an import the adapter cannot
  resolve is not followed. The nearest `Directory.Build.targets` comes last
  (`Microsoft.Common.targets` imports it after the project body): its
  properties (`EnableDefaultCompileItems`, ...), literal `Compile` items and
  `ProjectReference` items are read; its `Using` items are not modeled. Linked
  files (`Compile Include` outside the project directory) are not read.
- Every project is its own compilation, so global usings, entry points
  (top-level statements vs `Main`, CS7022) and duplicate type names of one
  project never leak into another.
- `globalUsings` become one synthetic in-memory tree per project
  (`global using global::Name;`, `global using static global::Name;`,
  `global using Alias = global::Name;`), generated only from the validated
  names and sorted (plain, static, alias; then ordinal). The tree is not a
  workspace file: it produces no File node, and an Error/Warning diagnostic
  inside it (for example a namespace whose reference pack is missing) is
  reported in `warnings` as `generated global using of project '<path>'
  reported <code>: <message>` instead of being dropped.
- `projectReferences` and their transitive closure (the SDK default) are added
  as compilation references, dependencies first. References to projects that
  own no analyzed source are skipped; references to paths not in `projects`
  are skipped with a warning; a reference that closes a cycle is ignored with
  a `ProjectReference cycle` warning. All compilations share the same metadata
  references, so a call into a referenced project resolves to that project's
  own source symbol (verified CALLS edge to its Method node).

## 3. Yanıt — `status: "ready" | "partial"`

Analiz tamamlandığında:

```json
{
  "id": "fixture-orders-1",
  "protocolVersion": "1",
  "status": "ready",
  "worker": { "analyzerId": "roslyn-worker", "analyzerVersion": "0.2.0" },
  "capabilities": {
    "astParse": true, "symbolResolution": true, "containsEdges": true,
    "callEdges": true, "importEdges": true,
    "routeDetection": "aspnetcore-controller-attribute-and-minimal-api-call-pattern",
    "frameworkLinkers": false
  },
  "coverageRatio": 1.0,
  "unsupportedConstructs": [...],
  "warnings": ["reference pack loaded: ..."],
  "diagnostics": [{ "relativePath": "...", "code": "CS0246", "message": "...", "line": 15 }],
  "nodes": [...], "edges": [...], "evidence": [...]
}
```

- `status: "ready"` → tanı yok; `"partial"` → en az bir Warning/Error tanısı
  var (TŞ §7: "Parser başarısızsa yalnızca kanıtlanabilen bilgi sunulur").
  Tanılar Roslyn `GetDiagnostics` (parse+declaration+semantic+body) içinden
  Warning+Error seviyesinde toplanır; `line` 1 tabanlıdır, bilinmiyorsa 0.
- `coverageRatio` = verified kenar / toplam kenar (4 ondalık; TS adapter
  kuralı). Analiz seti dışı çağrılar (ör. `List<T>.Add`) UnknownExternal
  üzerinde **verified** sayılır (checker dayanaklı — TS adapter kuralı),
  yani coverage onları düşürmez.
- `evidence` = kenarların taşıdığı kanıtların küme içinde tekil (dedupe)
  listesi. Kenarın kendisi `evidence` alanında aynı kayıtları taşır.

### Node alanları (domain GraphNode karşılığı — ID'siz)

```json
{
  "kind": "Class",
  "qualifiedName": "Causoryn.Fixture.Orders.Services.OrdersService",
  "language": "csharp",
  "relativePath": "Services/OrdersService.cs",
  "span": { "startLine": 9, "endLine": 31 },
  "attributes": { "sourceHash": "...", "method": "GET", "path": "/api/Orders/{id}" }
}
```

- `span` — optional (protocol v1 stays compatible: clients ignore an unknown
  field, and an older worker simply omits it). The 1-based, inclusive line
  range of the declaration: Roslyn `SyntaxTree.GetLineSpan` of the
  declaration syntax (`TypeDeclarationSyntax` / `EnumDeclarationSyntax` for
  Class/Interface/Type, the method / constructor / property declaration for
  Method, the top-level `LocalFunctionStatementSyntax` for Function). The range
  is the node's `Span`: attribute lists are included, leading trivia such as
  XML doc comments is not; it is the same range as the node's CONTAINS
  `ast-span` evidence. A node that only appears as a resolved call target of
  the analysis set (for example a local function declared inside a method,
  which the declaration walk does not register) gets the span of the symbol's
  own declaring syntax in its file, never the call site. A node declared more
  than once in one file (method
  overloads, two `partial` declarations of a type in the same file) gets the
  smallest range that covers every declaration, so the result does not depend
  on visit order. `partial` declarations in different files are different
  nodes (the node key includes `relativePath`). File, Endpoint and
  UnknownExternal nodes carry no `span`. The adapter
  (`adapters/csharp-roslyn/src/node-span.ts`) accepts it only as positive
  integers with `startLine <= endLine` inside the analyzed file and binds it to
  that file's `relativePath` and source hash as the node `location`; anything
  else is dropped with one warning and the node keeps its file anchor.

- `kind` — TŞ §8 27-node kataloğuyla sınırlıdır; worker liste dışı kind
  üretemez (çıkış anında sert doğrulama). Kullanılanlar: `File`, `Class`,
  `Interface`, `Type`, `Function`, `Method`, `Test`, `Endpoint`, `UnknownExternal`.
- `qualifiedName` kuralları:
  - Tip: `AdAlani.TipAdi` (global namespace'te: `TipAdi`); nested tipler
    kapsayan tiplerin adlarıyla birleşir (`AdAlani.Dis.Ic`, ECMA-334 §15.3.9),
    böylece aynı basit adlı iki nested tip ya da bir nested tip ile aynı adlı
    üst düzey tip tek düğümde birleşmez ve bir kenar yanlış tipe gitmez. Üyeler
    sahibin nitelikli adını taşır (`AdAlani.Dis.Ic.Uye`); analiz seti dışındaki
    (UnknownExternal) nested tip üyeleri de aynı kuralla adlanır, ad alanı bir kez
    yazılır (`System.Collections.Generic.List.Enumerator.MoveNext`). C# 14 `extension(...)`
    bloğu bir tip değildir: üyeleri kapsayan static sınıfın üyesi olarak
    kaydedilir (boş adlı bir kapsayıcı yoktur). `record` → `Class`, `record struct`/`struct`/`enum` →
    `Type`, `interface` → `Interface`. Generic arity eki taşınmaz
    (bilinçli yaklaşım, dedupe anahtarı qualifiedName olduğundan aşırı
    yüklemeler gibi davranır).
  - Metot: `AdAlani.Tip.MetotAdi`; kurucular `AdAlani.Tip.constructor`;
    property'ler `AdAlani.Tip.OzellikAdi`.
  - Top-level local function: `Program.<ad>` (sentetik Program sınıfı kuralı).
  - Test: test yönteminin `qualifiedName` ve `relativePath` değerleri
    (`AdAlani.Tip.MetotAdi`); Test düğümü yöntemin `Method` düğümünün
    **yerine geçer** (Go/Python/Rust sidecar'larıyla aynı kural): aynı adda
    ikinci bir `Method` düğümü yoktur, bu yüzden ada göre sembol çözümü
    `AMBIGUOUS_SYMBOL` vermez. Aşırı yüklemeler tek Test düğümünde birleşir
    (aynı adlı test olmayan bir aşırı yükleme `Method` düğümü olarak kalır).
  - UnknownExternal: `AdAlani.Tip.Uye` (analiz seti dışı sembol) veya çağrı
    ifadesinin kaynak metni (hiç çözümlenemeyen çağrılar).
  - Every `qualifiedName` except a File node's (its `relativePath`) and every
    Endpoint `path` is at most 1024 characters (`MaxEmittedTextLength` in
    the limits table).
- `attributes` — File: `sourceHash` (UTF-8 SHA-256, 64 hex); Endpoint:
  `method` + `path` (önde `/` ile, ör. `"/api/Orders/{id}"`); Test:
  `framework` (`xunit` | `nunit` | `mstest`; yalnızca ad kuralıyla tanınan ve
  birden çok çerçeveye uyabilen öznitelikte `unknown`); Function / Method / Test:
  gövdesi olan bildirimlerde `cyclomatic` (aşağıdaki "Cyclomatic complexity"
  bölümü; Test'te `framework` yanında).

### Cyclomatic complexity — `attributes.cyclomatic` (additive, `AnalyzerVersion` 0.2.0)

Every `Function`, `Method` and `Test` node whose declaration has a body carries
`attributes.cyclomatic`, a JSON integer `1 <= n <= 100000`: `1 + D`, where D is
the number of decision points inside the node's own body (the table below,
shared by all analyzers). A pure function of the source text, identical on every
platform. A client that ignores the field keeps working; the version bump
(`roslyn-worker@0.2.0`, csproj `Version`, and `CSHARP_ROSLYN_ADAPTER_VERSION`)
makes an earlier snapshot, which lacks the metric, stale in the analyzer
fingerprint.

Counted, once per occurrence: `if` (each `else if` is an `if` of its own);
the conditional expression `?:`; `for`, `foreach` (also with a deconstruction),
`while`, `do`; every `case` label of a switch statement (stacked labels each
count; `default:` and the discard `case _:` add nothing); every switch
expression arm except the discard `_` arm; every `when` clause (of a case label
or an arm, also on a discard); every `catch` clause and every `catch ... when`
filter (+1 more); `&&` and `||`. Not counted: `??`, `??=`, `?.`, `finally`,
`try`, `using`, `lock`, `await`, `yield`, `is` / `and` / `or` / `not` patterns
and every other expression.

A declaration without a body carries **no** key (never 0): interface members,
`abstract` and `extern` methods and properties, the defining part of a `partial`
method, auto-properties (`{ get; set; }`, also with an initializer). Expression
bodies (`=> ...`) and accessor bodies are bodies. Constructor initializers
(`: base(...)`), field initializers and property initializers lie outside every
body and are counted by no node. A property is a `Method` node: its value covers
the expression body or the bodies of all its accessors.

Nested constructs (spec section 3). Separate nodes are the members the
declaration walk registers (methods, constructors, properties, tests), a local
function of top-level statements (`Program.<name>` Function node) and a local
function inside a body that a resolved call targets (the call phase derives its
`Function` node). The decision points of those belong to them, not to the host.
Lambdas, anonymous methods and local functions that no resolved call targets
(no node is emitted for them) count toward the enclosing node. Top-level
statements themselves belong to no node and are counted nowhere.

A node declared more than once has several bodies, and two cases differ. The
bodies of a `Method` or `Test` node form one unit (method overloads, the parts
of a partial method, property accessors, instance and static constructors): the
value is `1 + the sum of D` over all its declarations that have a body. The
bodies of a `Function` node (a local function) share the node only by naming:
it is keyed `<Type>.<name>` (`Program.<name>` for top-level statements) without
its host method, so same-named local functions of different methods of one type
(or of different top-level-statement functions) land on one node. Its value is
the **maximum** of the bodies' own `1 + D`, never the sum, so twenty trivial
`Helper` locals do not add up to a hotspot. Both rules are order independent
(addition and maximum are commutative). A local function declared once is
unaffected. No declaration with a body, no key.

Bounds. The count runs after the call phase, once per declaration, over the
syntax tree that is already parsed (no second parse), with Roslyn's iterative
descendant enumeration: a deeply nested expression does not grow the thread
stack. The work per declaration is limited to 4,000,000 visited syntax nodes and
counting stops as soon as the value reaches 100000; above either limit the value
is reported as 100000 with no diagnostic and no error code. The response size
budget (F9) reserves the length of the attribute when a node is admitted.

### Edge alanları (domain GraphEdge karşılığı — ID'siz)

```json
{
  "kind": "CALLS",
  "from": { "kind": "Method", "qualifiedName": "...OrdersController.GetById", "relativePath": "..." },
  "to":   { "kind": "Method", "qualifiedName": "...OrdersService.GetById", "relativePath": "..." },
  "resolution": "verified",
  "evidence": [ { "kind": "semantic-symbol", "span": {...}, "analyzerId": "roslyn-worker", "analyzerVersion": "0.2.0", "rationale": "..." } ],
  "ambiguity": { "candidates": ["HttpGet"], "reason": "..." }
}
```

- `from`/`to` domain **NodeRef** biçimidir (kind + qualifiedName +
  relativePath); ID alanı YOKTUR — ID'ler TŞ §8 invariant (iii) gereği
  domain normalizer'da (packages/domain `createSnapshot`) deterministik
  üretilir. **Worker KİMLİK ÜRETMEZ** (TŞ §7.1: canonical ID merkezi
  normalizer'dadır). B2'deki TS adapter bu çıktıyı workspaceId ile
  `createSnapshot`'a besler; dangling edge bütünlüğü orada zorlanır.
- Worker'ın ürettiği kenar türleri: `CONTAINS`, `CALLS`, `ROUTES_TO`,
  `INHERITS`, `IMPLEMENTS`, `IMPORTS`, `TESTS`. Son ikisi protokol v1'e
  **geriye uyumlu eklemedir** (bkz. "Test ve IMPORTS kenarları" altta):
  `protocolVersion` `"1"` kalır, yeni kind'lar zaten §8 kataloğundadır ve
  eski istemci bilinmeyen alan görmez; yalnızca kümeye yeni üyeler girer.

### Evidence alanları (domain Evidence karşılığı — ID'siz)

```json
{
  "kind": "semantic-symbol",
  "span": { "relativePath": "...", "startLine": 31, "endLine": 31, "sourceHash": "<sha256-hex>" },
  "analyzerId": "roslyn-worker",
  "analyzerVersion": "0.2.0",
  "rationale": "CALLS: ... Roslyn semantic model ile ... sembolüne çözümlendi (verified)."
}
```

- `span` her zaman mevcuttur; satırlar 1 tabanlıdır ve kaynak dosya içeriği
  ile birebir eşleşir (kabul koşusu bunu dosya metninden hesaplar).
- Kanıt türleri: `ast-span` (CONTAINS + çözümlenemeyen CALLS), `semantic-symbol`
  (çözümlenmiş CALLS/IMPORTS/TESTS ve öznitelik tipi bağlanan Test CONTAINS),
  `route-attribute` (ROUTES_TO) — TŞ §8 kanıt türleri
  kümesinden.

### Test ve IMPORTS kenarları (v1 geriye uyumlu ek)

Kurallar TypeScript adapter'ıyla aynıdır (`adapters/typescript`: BDD `Test`
düğümleri, `TESTS`, `IMPORTS`; CD2).

- **Test düğümü.** Yönteme bağlanan bir özniteliğin tipi SemanticModel ile
  bilinen test özniteliklerinden birine (veya onlardan türeyen bir sınıfa)
  çözülürse yöntem bir testtir: xUnit `Xunit.FactAttribute` /
  `Xunit.TheoryAttribute`; NUnit `NUnit.Framework.TestAttribute` /
  `TestCaseAttribute` / `TestCaseSourceAttribute` / `TheoryAttribute`; MSTest
  `Microsoft.VisualStudio.TestTools.UnitTesting.TestMethodAttribute` /
  `DataTestMethodAttribute`. Öznitelik tipi bağlanamazsa (paket restore
  edilmemiş) yalnız öznitelik **basit adı** (`Fact`, `Theory`, `Test`,
  `TestCase`, `TestCaseSource`, `TestMethod`, `DataTestMethod`; isteğe bağlı
  `Attribute` soneki) eşlenir ve kenarlar `heuristic` işaretlenir. Başka bir
  tipe bağlanan aynı adlı öznitelik test sayılmaz.
- **Test düğümü Method düğümünün yerine geçer.** Test yöntemi için `Method`
  düğümü ve `Class → CONTAINS → Method` kenarı **üretilmez**; yerine tek bir
  `Test` düğümü ve `Class → CONTAINS → Test` kenarı gelir: `verified` (kanıt
  `semantic-symbol`) ya da `heuristic` (kanıt `ast-span`,
  `ambiguity.candidates` = olası öznitelik tipleri). `partial` bir yöntem tek
  testtir: öznitelik hangi parçada olursa olsun düğüm uygulayan (gövdeli)
  parçanın dosyasındadır, iki parça da o düğüme çözülür.
- Test yönteminin gövdesindeki (lambda'lar ve kayıtsız yerel fonksiyonlar
  dahil) her `CALLS` kenarının **tek çağıranı** `Test` düğümüdür (TS'de `Test`
  gövdenin çağıranıdır): çağrı başına tek kenar, tek kanıt, çift sayım yok.
  `Test → TESTS → hedef` kenarı yalnızca semantic model'in **analiz seti
  içindeki** bir sembole çözdüğü çağrı/nesne oluşturma için üretilir; hedef
  `verified`, test `heuristic` tanındıysa kenar `heuristic` (çağrı kanıtlı,
  "test mi" kanıtsız). Analiz seti dışı (`UnknownExternal`), çözümlenemeyen
  veya kendisi test olan hedefler için `TESTS` üretilmez; "hedef test mi" kararı
  **sembol kimliğiyle** verilir (adı bir testle aynı olan yardımcı aşırı
  yükleme `Method` düğümüdür ve `TESTS` hedefi olarak kalır). Test
  dosyasındaki yardımcı yöntemler hedef olabilir (TS'deki gibi).
- **IMPORTS** (`capabilities.importEdges: true`): `File → IMPORTS → File`.
  Bir dosya, semantic model'in bir tipe (ya da bir tipin üyesine → o tipe,
  alias ise hedefine) çözdüğü her ad için, o tipin bildirildiği analiz seti
  içindeki dosyalara kenar alır (`partial` tip: bildiren her dosya). Tek
  başına `using` kenar üretmez; analiz seti dışı tipler (BCL, paketler)
  kenar üretmez (TS'deki `UnknownExternal` import düğümlerinin karşılığı
  yoktur). Kenar `verified`, kanıt `semantic-symbol`, aralık = o hedef
  dosyaya ilk çözümlenmiş başvuru (belge sırası); (kaynak, hedef) çifti
  başına tek kenar, kendine kenar yok. Sınırlı iş (çok derin bir ifade veya
  tip argümanı zinciri içindeki her adı çözmek ikinci dereceden maliyetlidir):
  dosya **bölgelere** ayrılır (bir kapsayıcının — derleme birimi, namespace,
  tip — kapsayıcı olmayan her çocuğu: `using`, öznitelik listesi, taban
  listesi, kısıt yan tümcesi; bir üyenin her çocuğu: imza parçaları, gövde,
  metot gövdesinde her ifade ayrı bölge). Yüksekliği `MaxTraversalDepth`'i
  (1000, çağrı aşamasıyla aynı sınır) aşan bölge bütünüyle atlanır, üyenin
  imzası gibi kalan bölgeler çözülmeye devam eder. Dosya başına en çok
  100.000 ad ve 3.000.000 iş birimi (çözülen her ad, bölgesinin yüksekliği
  kadar) harcanır; aşılırsa kalan adlar çözülmez. Sınırlardan biri aşıldığında
  o dosyada o zamana dek bulunan kenarlar korunur ve dosya + sınır başına tek
  kez zorunlu bir `ADAPTER_INTERNAL` tanısı (dosya yolu ve satır) ile
  `IMPORTS depth limit exceeded` / `IMPORTS scan limit reached` uyarısı düşer;
  yanıt `status: "partial"` olur (eksik IMPORTS kapsamı "ready" görünmez).
- **Yanıt bütçesi sırası (K-036).** Aşama sırası: bildirimler (Test düğümleri
  dahil) → hiyerarşi → çağrılar/`TESTS`/minimal API rotaları → controller
  rotaları → `IMPORTS`. `IMPORTS` bilerek en sondadır; F9 yanıt bütçesi
  tükenirse önce bu eklenen olgular kesilir, mevcut olgular (CALLS, ROUTES_TO,
  CONTAINS, TESTS) önceliklidir ve kesim son aşamadan sonra
  `RESPONSE_TRUNCATED` tanısıyla duyurulur (`tests/roslyn-worker-limits.test.ts`).
- `INHERITS` / `IMPLEMENTS` TS sözleşmesiyle uyumludur (sahip → hedef; çözülen
  hedef `verified`, analiz dışı çözülen hedef `UnknownExternal` üzerinde
  `verified`, çözülemeyen `unresolved`).

### Conditional compilation (`#if`)

The worker parses every file once, with the project's `preprocessorSymbols`
(Debug). A fact whose syntax stands in a branch of an `#if` / `#elif` / `#else`
group, or whose declaration header (attributes, modifiers, base list) overlaps
a branch, or whose declaration carries a whole group in its leading trivia,
exists only in the build configurations that select that branch. Rules:

- `CALLS`, `TESTS`, `CONTAINS` of a Test, `INHERITS` / `IMPLEMENTS`:
  `heuristic`, with `ambiguity.reason` = "The fact stands in a
  conditional-compilation region (#if/#elif/#else): it holds only in the build
  configurations that select its branch. ..." and `ambiguity.candidates` = the
  target. Code of a branch the symbols did not select is not parsed as code
  (the compiler skips it too), so it yields no fact.
- A call, object creation or base type whose receiver or type name is a `using`
  alias declared in such a branch (`#if A using Clock = X.SystemClock; #else
  using Clock = Y.SystemClock; #endif`) is `heuristic` with `ambiguity.reason` =
  "The name is bound through a using alias whose directive stands in a
  conditional-compilation region ..." (`SemanticModel.GetAliasInfo`).
- One edge per (kind, from, to) keeps the most certain evidence: a call inside a
  region next to the same call outside every region is `verified`, whichever
  is reached first (upgrade-only; evidence of both is kept).
- An `Endpoint` node has no resolution, so a route whose controller, action or
  registration stands in such a region is **not emitted**; a warning
  `Controller route not modeled: <member> — ... conditional-compilation region
  (#if) ...` / `Minimal API route not modeled: <file> '<call>' — ...` says why.
  Test nodes are emitted (their `CONTAINS` and `TESTS` edges are `heuristic`).

### Facts that exist in some builds or runs only

Beyond `#if`, three more families of fact are not proven in every build or run
(`WorkerAnalyzer.RuntimeConditions.cs`):

- **A route registered under a run-time condition** (Minimal API `MapGet`-family,
  `MapHealthChecks`, `MapControllers`-family) gets no `Endpoint` and a warning
  ("the registration runs only under a run-time condition ..."), whatever the
  condition tests (an environment name, a feature flag, a configuration value).
  The registration's ancestors up to the enclosing method, local function or
  compilation unit are walked (a lambda is passed through, so
  `if (x) app.UseEndpoints(e => e.MapGet(...))` is conditional). The condition
  counts for: an `if` or `else` branch, a `?:` arm, a switch section or arm, a
  `catch` clause, the right operand of `&&`, `||` or `??`, and a `?.` access. A
  condition that is a compile-time constant keeps the branch it selects and drops
  the other. A method or local function that holds a registration is conditional
  when the analysed sources call it and every call (at most four caller levels
  deep) runs under such a condition; a method nothing calls (a framework hook
  such as `Startup.Configure`) is not capped. **A route group or controller
  mount handed to a registering method** is gated the same way: the call that
  hands the group over (`app.MapGroup("/v2").MapTodos()`,
  `app.MapGroup("/dev").MapApi()`) is checked with the same rules, and so is the
  method that holds that call (every analysed call of it conditional). Each hand-over is
  instantiated by its own call: the instantiation made by a conditional call
  (also one made through a chain of hand-overs, one conditional link is enough),
  one that stands in `#if` or in a file the project may not compile gets no
  Endpoint and the run-time-condition warning, while another, unconditional call
  of the same method keeps its Endpoint. A loop body, an early `return` before the
  registration, and a registration inside a method that a framework or another
  assembly calls under a condition are **not** modeled. The same policy as the
  TypeScript adapter (`conditional-site.ts`) and the Python worker (`routeadd.py`).
- **A call the compiler removes or omits** is `heuristic` (with its `TESTS`
  edges), and so are the calls inside its argument list, with a fixed
  `ambiguity.reason`: a call to a partial method (void, no modifier, no `out`
  parameter) that no analysed part implements (C# standard 15.6.9; the worker
  runs no source generator, so an implementing part may exist in generated code;
  a partial method with a modifier must be implemented and is not capped; a
  definition that carries `Microsoft.Extensions.Logging.LoggerMessageAttribute`
  or `System.Runtime.InteropServices.JavaScript.JSImportAttribute` is implemented
  by that attribute's source generator, with or without an access modifier, so its
  calls stay `verified`; `LibraryImport` needs no entry, its generator rejects a
  partial method with no access modifier; any other attribute keeps the cap), and a
  call to a `[Conditional]` method none of whose symbols is defined in every
  configuration (C# standard 22.5.3.2): `DEBUG` is Debug-only, a symbol the
  project does not define is never defined; `TRACE`, the project's other
  `preprocessorSymbols` and a symbol the file `#define`s count as defined
  everywhere, so `Trace.WriteLine` stays `verified`. A `#define` counts only
  when it is active and stands outside every `#if` region (one inside a region
  defines its symbol in some builds only); the file's names are computed once per
  syntax tree.
- **A file the project may not compile** (`compileUncertainSources`): the
  `CALLS`, `INHERITS` and `IMPLEMENTS` edges whose syntax stands in it are
  `heuristic` (`ambiguity.reason`: the file may not be compiled by the project).
  `IMPORTS` edges are unchanged.

### Synthesized members

A member the compiler synthesizes (a delegate's `Invoke`, `ToString` / `Equals`
/ `GetHashCode` / `Deconstruct` / `PrintMembers` / `Clone` of a record, an
anonymous type's members) has no declaration of its own although Roslyn
reports its type's declaration as the syntax reference. A call to it resolves
to an `UnknownExternal` node (`verified`, like any member outside the analysis
set), never to a `Method` node that does not exist. Constructors keep their
rule (a call to an implicit constructor resolves to the class).

### Attribute-routed controllers (`ROUTES_TO` for controllers)

The rules are those of ASP.NET Core MVC 10.0.15 (`ControllerFeatureProvider`,
`DefaultApplicationModelProvider`, `AttributeRouteModel`,
`ApplicationModelFactory`); the worker models the complete rule or says nothing.

- **Controller** (`IsController`): a public, top-level (not nested), non-abstract,
  non-generic class that has no `[NonController]` (inherited) and whose name ends
  with `Controller` (case-insensitive) or that has `[Controller]` (inherited).
  `ControllerBase` carries `[Controller]`, so every class that derives from it
  is a controller. Abstract and generic base classes, internal, nested and
  static classes are not controllers; the routes of a base class belong to each
  concrete derived controller.
- **Action** (`IsAction`): a public, non-static, non-abstract, non-generic,
  ordinary (not accessor/operator) method of the controller or of a base class
  (an override replaces the method it overrides), not `[NonAction]` (inherited
  through overrides, also on framework methods such as `ControllerBase.Ok`),
  not an override of an `object` member, not `IDisposable.Dispose`.
- **Class routes**: the `IRouteTemplateProvider` attributes (`[Route]`,
  `[HttpGet]`, ... `[AcceptVerbs]`) of the first class of the hierarchy,
  starting at the controller, that declares any; a derived class's route
  attributes replace the base's. **Action routes**: the same walk over the
  overridden methods.
- **Selectors**: a route attribute with a template, `Order` or `Name` makes a
  selector of its own; a silent attribute (`[HttpGet]` alone) only adds its
  verbs to the selectors of the action (or, when it stands alone, makes the
  selector). A verb attribute has its verb; `[Route]` has none; `[AcceptVerbs]`
  has the listed verbs. Verbs come from the action selector, else from the
  controller selector, else any (`*`). An action without a route attribute and
  a controller without class routes is conventional routing (not modelled, one
  warning per controller).
- **Override chains** (`DefaultApplicationModelProvider.CreateActionModel`): the
  route attributes of an action are the method's own, else those of its root
  definition (`MethodInfo.GetBaseDefinition`, the first declaration of the
  virtual method); an override in the middle of a chain is skipped. `[ActionName]`
  and `[NonAction]` walk the whole chain (the framework reads them with
  `GetCustomAttributes(inherit: true)`).
- **Where the controllers are mounted**: `MapControllers`, `MapControllerRoute`,
  `MapDefaultControllerRoute` and `MapAreaControllerRoute` bound to
  `ControllerEndpointRouteBuilderExtensions` register the controller endpoints on
  the builder they are called on. The receiver is read like a Minimal API group
  receiver (`MapGroup` chains, locals, helper methods; a lambda parameter counts
  only as the argument of `UseEndpoints`). A route group prefix is joined to the
  controller's pattern like `RoutePatternFactory.Combine` (`prefix.TrimEnd('/') +
  "/" + pattern.TrimStart('/')`; an absolute `/x` or `~/x` action template is
  absolute only against the controller's route, the group prefix still applies).
  One endpoint set per distinct readable receiver prefix (the same receiver
  twice is one). **Several web applications in one set**: the mounts and the MVC
  options belong to one application each (its own endpoint builder and
  `IOptions<MvcOptions>`), and the request does not say which controller an
  application serves. Let E be the number of projects that build a host
  (`WebApplication`, `WebHost` or `Host` builder) and call `Run`/`RunAsync` on one,
  and M the number of projects that hold a `MapControllers`-family call bound to
  the framework, each counted separately. When E > 1 or M > 1: if the set holds
  more than one distinct controller mount (an unreadable one counts as one), no
  controller endpoint is emitted and one warning names the projects; if any
  `SuppressAsyncSuffixInActionNames` write exists, the option is unreadable (the
  `[action]` rule below). A receiver the worker cannot read, a call in an `#if` region
  or a prefix with consecutive `/` gives no endpoint through that call and a
  warning. No call at all: the set that builds and runs a `WebApplication`
  (`WebApplication.CreateBuilder` and `Run`/`RunAsync` of the application) gets
  `heuristic` `ROUTES_TO` edges and a warning (the controllers may never be
  mapped); a set without that entry point (a class library) keeps the routes as
  mounted at the root.
- **MVC options the worker reads** (`MvcOptions`): a use of
  `MvcOptions.Conventions` anywhere in the analysis set (an `Add` in
  `AddControllers`/`AddMvc`/`AddControllersWithViews`/`AddMvcOptions`/
  `Configure<MvcOptions>`, an `IConfigureOptions<MvcOptions>`), a class that
  implements `IApplicationModelProvider`, or an attribute class that implements
  one of the four model convention interfaces, can rewrite any template (a
  `RouteTokenTransformerConvention`, a route prefix convention): no controller
  endpoint is emitted and one warning names the first uses. `SuppressAsyncSuffixInActionNames`
  (default `true`): an unconditional constant assignment decides whether the
  `[action]` token keeps an `Async` suffix; a non-constant value, a conditional
  assignment, different values, or an `MvcOptions` bound from configuration is
  unreadable: no endpoint for the `[action]` templates of methods that end in
  `Async` (no `[ActionName]`), with a warning. Conventions or options applied by
  code outside the analysed sources are not visible.
- **Templates** (`AttributeRouteModel.CombineTemplates`, `CleanTemplate`): an
  action template starting with `/` or `~/` replaces the class template;
  otherwise they are joined with `/`; one leading `/` or `~/` and one trailing
  `/` are removed; an empty template is the controller prefix alone. Tokens
  `[controller]` (name without the `Controller` suffix), `[action]` (method name
  without an `Async` suffix, or `[ActionName]`) and `[area]` (`[Area]`) are
  replaced, `[[` / `]]` are escapes. A route with `//` (the framework throws at
  start-up) or an unknown token is not emitted (warning).
- **Resolution**: the `Endpoint` node has no resolution; `ROUTES_TO` to the
  action is `verified` when every attribute type was bound by the semantic model
  and the hierarchy is analysed; it is `heuristic` (with `ambiguity`) when an
  attribute was recognised by its name only, when the action is declared in a
  generic base class (the framework registers it for each closed type), or when
  the hierarchy contains a base class declared outside the analysed sources. A
  route attribute that is not the framework's (a derived or user-defined
  provider, a non-constant template) is reported by a warning and emits nothing.

### Minimal API routes

- Registrations: `MapGet`, `MapPost`, `MapPut`, `MapDelete`, `MapPatch`
  (verb), `MapMethods(pattern, verbs, handler)` (the verbs of the array; the
  static `HttpMethods.X` fields count), `Map` / `MapFallback` /
  `MapHealthChecks` (verb `*`; `MapFallback` without a pattern is
  `/{*path:nonfile}`) on the framework's `IEndpointRouteBuilder` extensions. A
  look-alike method (a user extension named `MapGet`) is not a route.
- **Groups**: `MapGroup(prefix)` chains are folded from the outer group to the
  registration with `RoutePatternFactory.Combine` (`left.TrimEnd('/') + "/" +
  right.TrimStart('/')`, the endpoint pattern last). A group variable counts when
  it is a local with one initializer and no later assignment; `app`
  (`WebApplication`), the lambda parameter of the framework's
  `UseEndpoints(Action<IEndpointRouteBuilder>)` (any other lambda parameter is a
  builder handed in by code the worker does not follow: no route, a warning), and
  pass-through generic extensions in the `Microsoft.AspNetCore` namespace
  (`RequireAuthorization`, `WithTags`, ...) are transparent. A method parameter
  of type `IEndpointRouteBuilder` / `RouteGroupBuilder` is a prefix known at
  its call sites: the registrations inside the method are instantiated for each
  call site that passes a readable prefix (depth ≤ 8). A prefix that cannot be
  read (non-constant, reassigned, stored in a field) emits no route for the
  registrations below it, and a warning names the call. A `MapGroup` prefix
  with consecutive `/` is rejected by the framework at registration: no route.
  A local is "reassigned" when an assignment, a `ref`/`out` argument or `++`/`--`
  targets it; this is computed once per scope.
- `verified` only when the prefix chain and the extension method were bound by
  the semantic model; otherwise `heuristic`. A registration in an `#if` region
  is not emitted (see Conditional compilation), nor is one that runs only under a run-time condition (see Facts that exist in some builds or runs only).

### Tests the runner runs

A method is a `Test` node only when the framework's own runner runs it as a
test of its class; a method it does not run stays a `Method` node. The rules are
the discovery rules of xUnit v2/v3 (`TestFrameworkDiscoverer.IsValidTestClass`,
`XunitTestFrameworkDiscoverer`), NUnit 4/5 (`NUnitTestCaseBuilder`,
`TestFixtureAttribute`) and MSTest 3/4 (`TypeValidator`, `TestMethodValidator`):

- **xUnit**: public classes only (nested public classes in public classes
  too); an abstract or generic base class is not a test class itself, its tests
  run under each concrete derived class (a `Test` node per derived class, the
  base's method stays a `Method` node); a test class in a generic class that is
  not closed by a derived class is not modelled. A public instance or static
  `[Fact]` / `[Theory]` method is listed (also generic and `async void`); a
  non-public method is not.
- **NUnit**: the fixture may be non-public; abstract fixtures run under their
  concrete derived fixtures; a non-public or static test method is listed (it
  fails at run time, but it is in the report); a generic test method or a
  generic fixture (`TestFixture(typeof(int))`) is listed under a name with the
  type arguments (`Name<Int32>`) that the worker does not model: no node.
- **MSTest**: a `[TestClass]` that is public (exported) and a public instance
  `[TestMethod]` (`async Task`/`void`); `[TestMethod]` without `[TestClass]`
  is not run. MSTest 4 (the attribute is declared in the assembly
  `MSTest.TestFramework`) aborts discovery of the whole assembly when one
  member is invalid (a non-public `[TestClass]`, a non-public, static or generic
  `[TestMethod]`, a non-abstract generic `[TestClass]`): the worker emits no
  `Test` node for that assembly and a warning. MSTest 3
  (`Microsoft.VisualStudio.TestPlatform.TestFramework`) silently skips invalid
  members.
- Custom attributes derived from a framework test attribute count as the
  framework's. A heuristic recognition (attribute not bound) stays `heuristic`.

### Resolution kuralı (TŞ §8)

| resolution | Ne zaman |
|---|---|
| `verified` | Semantic model kaynak sembolü çözümledi (set içinde ya da dışında — dış kaynaklar açık UnknownExternal node'da); controller/minimal API öznitelik/uzantı tipleri Microsoft.* köküne semantik çözümlendi. |
| `heuristic` | Bilinen ad kuralı dayanağı var (ör. çözümlenemeyen `[Fact]`/`[Test]`/`[TestMethod]` öznitelik adıyla tanınan test: `CONTAINS`/`TESTS`), semantik çözümleme yok (ör. ASP.NET ref pack'i bulunamadığında `[HttpGet]` adı); kenar `ambiguity` taşıyarak işaretlenir. |
| `unresolved` | Hiç çözümlenemedi (hata tipi/dinamik/aşırı yükleme belirsizliği); hedef açık UnknownExternal node'dur, **uydurma hedef üretilmez**. |

### `unsupportedConstructs` (bu dilimde modellenmeyenler)

`reflection/dynamic-dispatch`, `dynamic-di-configuration`, `source-generators`,
`function-local-declarations` (metot İÇİ local function; top-level olanlar
`Program.<ad>` Function node'u olur), `inline-anonymous-route-handlers`
(lambda handler → Endpoint korunur, kenar üretilmez + uyarı),
`constructor-initializer-chains` (`this(...)`/`base(...)`), `field-initializer-calls`
(caller'sız çağrılar) ve `convention-routing-templates` ([Route] özniteliği
olmayan controller'da endpoint üretilmez + uyarı).

## 4. Hata yanıtı — `status: "error"`

```json
{
  "id": null,
  "protocolVersion": "1",
  "status": "error",
  "error": { "code": "INVALID_ARGUMENT", "message": "..." }
}
```

- İstek düzeyi sorunlar (şema ihlali, mutlak yol, `..` kaçışı, duplicate yol,
  bilinmeyen `type`, bilinmeyen `protocolVersion`, bozuk JSON) tüm isteği
  reddeder; döngü DEVAM EDER — sonraki satır işlenir.
- `id`, satır ayrıştırılabilirse istemcinin gönderdiği değerle echo edilir;
  ayrıştırılamazsa `null`. Bozuk satır döngüyü düşürmez.
- Kodlar yalnızca TŞ §10.1 + K-008 kümesinden: `INVALID_ARGUMENT`,
  `INTERNAL_ERROR`, `LIMIT_EXCEEDED` (kaynak sınırları — yukarıdaki tablo).
  Worker kendi hata kodu icat etmez.
- Dosya düzeyi ayrıştırma/semantik sorunlar HATA DEĞİLDİR → `status:"partial"`
  + `diagnostics` (yukarıda).

## 5. Sürüm alanı

- `protocolVersion` istekte opsiyoneldir; mevcutsa `"1"` olmalıdır.
  Desteklenen sürüm desteklenmiyorsa `INVALID_ARGUMENT` döner.
- Yanıt her zaman `protocolVersion: "1"` taşır; `worker.analyzerVersion`
  csproj `<Version>0.2.0</Version>` ile senkron tutulur ve
  `Evidence.analyzerVersion`'a yazılır.
- Kırılabilir değişiklik (alan adı/anlamsal değişim) → sürüm artışı; yeni
  alan eklemek sürüm artışı gerektirmez.

## 6. Determinizm sözleşmesi (TŞ §8 invariant iv/vi)

- Aynı `files` girdisi → birebir aynı yanıt satırı (kabul koşusu bunu iki
  koşu arasında bayt-bayt doğrular).
- Kaynaklar relativePath'e göre Ordinal sıralanır; node/edge/evidence çıktısı
  kanonik anahtarla sıralanır; saat okunmaz; `referenceDirs` işlenme sırası
  sabittir.
- `projects`, their `globalUsings` and `projectReferences` are sorted
  ordinally before compilations are built; the same project model yields the
  same compilations and the same output.
- Referans DLL kümesi (otomatik keşif veya referenceDirs) semantiği
  etkileyebilir — analyzerFingerprint'e girme sorumluluğu B2 normalizer'dadır.

## 7. Kabül koşusu (fixture)

`examples/fixture-csharp-orders/` (4 dosya: Program.cs, Controllers/
OrdersController.cs, Services/OrdersService.cs, Repositories/OrderRepository.cs)
stdin üzerinden gönderilir; kabul testleri `tests/roslyn-worker.test.ts`
(`npx vitest run tests/roslyn-worker.test.ts`). Test bootstrap'ı dotnet
mevcutken derlemeyi HER TURDA koşturur (incremental) ve başarısız derlemede
suite'i AÇIKÇA fail eder — C# derleme regresyonu sessiz skip/yeşil ile
geçiştirilmez; skip yalnızca dotnet SDK bulunamadığında meşrudur
(çalıştırılamadı olarak raporlanır):

- **Pozitif:** `OrdersController.GetById → OrdersService.GetById →
  OrderRepository.GetAll` ve `.Create → .Save` CALLS zincirleri verified +
  evidence satırları fixture metniyle eşleşir; `GET /api/Orders/{id}`,
  `POST /api/Orders` (controller) ve `GET /health` (minimal API) ROUTES_TO
  kenarları verified; node/edge türleri TŞ §8 kataloğu içinde.
- **Negatif:** boş `files` / eksik `files` / `..` segmenti / mutlak yol /
  duplicate path / bilinmeyen üst-düzey alan / files[] bilinmeyen alan /
  eksik `id` / bilinmeyen `type` / bilinmeyen `protocolVersion` /
  bozuk JSON → `INVALID_ARGUMENT` + id echo; bozuk satırdan sonra worker
  yaşamaya devam eder. Sınırlar: 3 MB içerik ve 5001 dosya → `LIMIT_EXCEEDED`.
- **Partial:** sözdizimi hatası → `status:"partial"` + dosya/satır taşımayan
  değil, dosya+satır taşımaya devam eden tanılar; graph yine üretilir.
- **Determinizm:** aynı istek iki koşuda birebir aynı yanıt satırı.
