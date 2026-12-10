# Living Wiki Engine — Tasarım ve Uygulama Spesifikasyonu

> **Dil / Language:** **Türkçe** | [English](en/wiki-spec.md) · [Dokümantasyon Merkezi](README.md)
>
> **Durum:** Causoryn 0.5.3'ü yansıtır (varsayılan `core` araç profili; Living Wiki araçları isteğe bağlı olarak açılır, bkz. [§2](#2-wiki-araçlarını-ve-depolamayı-etkinleştirme) ve [CLI ve Konfigürasyon](cli-and-configuration.md)).
>
> **Kaynak modüller:** `packages/wiki/src/*` (saf projeksiyon, bağlantı, arama, overlay ve export çekirdekleri) · `packages/storage-sqlite/src/{wiki-schema.ts,wiki-store.ts,wiki-overlay-store.ts,wiki-history-store.ts}` (SQLite kalıcılığı, overlay, retention) · `packages/mcp-server/src/services-wiki.ts` + `src/tools/wiki/*` (MCP servisleri: build, extras motorları, annotate, geçmiş) · `packages/mcp-server/src/server.ts` + `server-registrations-wiki-notes.ts` + `schemas.ts` (araç kaydı ve girdi şemaları) · `packages/mcp-server/src/version.ts` (`WIKI_TOOL_NAMES`, araç profilleri).

> [!IMPORTANT]
> **Wiki araçları varsayılan araç yüzeyinde değildir.** Varsayılan `core` profili 11 araç listeler ve 8 `causoryn_wiki_*` aracının hiçbiri bunların arasında değildir. Sunucuyu **`--tool-profile wiki`** (veya `--tool-profile wiki,history` ya da `--tool-profile full`) ile başlatın veya **`CAUSORYN_TOOL_PROFILE=wiki`** ortam değişkenini ayarlayın. CLI bayrağı ortam değişkenine üstün gelir; bilinmeyen profil adları başlangıçta reddedilir. Wiki ayrıca bir SQLite veri kökü gerektirir (`--auto-data-dir`, `--data-dir <path>` veya `wiki.dataDbPath`); veri kökü yoksa `causoryn_wiki_build` `PATH_DENIED`, okuma araçları ise `INDEX_NOT_READY` döndürür.

> **Uygulama özeti (dürüst durum):**
> - **Uygulandı:** saf `@causoryn/wiki` motoru (`projectWiki`, `projectWikiIncremental`, `diffWikiGraphs`, `resolveWikiLinks`, `buildWikiLinkIndex`, `WikiSearchStore`, `computeWikiCoverageDeltas`, `computeWikiContractChanges`, `AnnotationOverlayEngine`, `exportWikiOffline`, `detectWikiRenames`); `wiki_*` tablo ailesi ve `wiki_fts` FTS5 tablosuyla `SqliteWikiStore`; `wiki` profili altındaki 8 MCP wiki aracının tamamı (7'si `full` altında da); `causoryn_wiki_annotate` ile host-model önerisi notlar (`AI PROPOSAL`, `verified: false`) ve alias'lar, yetim notları listeleme ve kaldırma (`list_orphans`; yalnızca veri kökü, iyimser eşzamanlılık, `WIKI_NOTE_CONFLICT`); silinen sayfa kimliğini kayıtlı yeniden adlandırma alias'ı üzerinden en yakın yeni sayfaya yönlendiren `causoryn_wiki_get_page` / `causoryn_wiki_get_links` (heuristic, uyarılı); `causoryn_export_documentation(view="wiki")`; en yeni 20 saklanan snapshot üzerinde sürüm geçmişi ve diff (`WIKI_REVISION_NOT_AVAILABLE`); `component`, `symbol` ve `policy` sayfaları; graf motorlarından türetilen Business Flows ve Onboarding kökleri; `causoryn_wiki_search` filtreleri `kinds`, `scope`, `language`, `revision`, `resolution`; dar (narrow) incremental kalıcılık (değişmeyen sayfalar kopyalanır, yeniden yazılmaz); dosya düzeyindeki `IMPORTS` kenarları, yalnızca ilgili dosya tam olarak bir sayfa bildiriyorsa (veya bir modül sayfası varsa) `DEPENDS_ON` bağlantıları olarak; geri kalanı sayılır ve "sayfaya atfedilemeyen dosya düzeyi import" uyarısıyla raporlanır.
> - **Kısmi:** Business Flows ve Onboarding graf motorlarından üretilir, ancak bir akışta boşluk varsa `partial` kalır; Architecture Timeline yalnızca veri kökünde saklanan ve salt-okunur geçmiş önbelleğinin analiz edebildiği revizyonlardan dolar (aksi hâlde nedeni belirtilerek dürüst bir `no_data` kalır); `causoryn_wiki_build` on bir bağlantı türünden dördünü üretir (`PARENT_OF`, `DEPENDS_ON`, `CALLS`, `IMPLEMENTS`); bir yeniden adlandırma yalnızca sayfa kanıt dosyası gösteriyorsa alias yönlendirme adayı olarak kaydedilir (ve yalnızca heuristic bir aday olarak okunur).
> - **Uygulanmadı:** insan yazımı notları yazan bir akış (MCP üzerinden yazılan her not bir host-model önerisidir ve `userApproved` kullanıcı onayının kanıtı değildir); aramanın graf yakınlığı (graph-proximity) sıralama ayağı; yeniden indekslemeden sonra otomatik wiki yeniden oluşturma; notların aranması veya export edilmesi (`includeManualNotesInSearch` / `includeManualNotesInExport` yoktur); wiki sayfaları için MCP resource'ları. Ayrıntılar [§11](#11-limitler-ve-dürüst-eksikler)'de.

## İçindekiler

1. [Amaç ve kapsam](#1-amaç-ve-kapsam)
2. [Wiki araçlarını ve depolamayı etkinleştirme](#2-wiki-araçlarını-ve-depolamayı-etkinleştirme)
3. [Sayfa taksonomisi ve sayfa türleri](#3-sayfa-taksonomisi-ve-sayfa-türleri)
4. [Kimlikler, hash değerleri ve determinizm](#4-kimlikler-hash-değerleri-ve-determinizm)
5. [Veri modeli (Zod şemaları)](#5-veri-modeli-zod-şemaları)
6. [Projeksiyon, bağlantılar ve artımlı geçersizleştirme](#6-projeksiyon-bağlantılar-ve-artımlı-geçersizleştirme)
7. [Depolama şeması (`wiki_*`, `wiki_fts`)](#7-depolama-şeması-wiki_-wiki_fts)
8. [MCP araç sözleşmeleri — 8 wiki aracı](#8-mcp-araç-sözleşmeleri--8-wiki-aracı)
9. [Yazma izinleri ve güvenlik sınırları](#9-yazma-izinleri-ve-güvenlik-sınırları)
10. [Testler ve kabul kriterleri](#10-testler-ve-kabul-kriterleri)
11. [Limitler ve dürüst eksikler](#11-limitler-ve-dürüst-eksikler)
12. [Diğer ilgili dokümanlar](#12-diğer-ilgili-dokümanlar)

## 1. Amaç ve kapsam

Living Wiki Engine, Causoryn'in kanıt grafını SQLite içinde FTS5 indeksiyle saklanan, gezinilebilir, sürümlü ve aranabilir bir proje wiki'sine dönüştürür. İkinci bir kod analizörü **değildir**: üretilen her bölüm yayımlanmış, değişmez bir `GraphSnapshot`'tan (node'lar, edge'ler, kanıt span'leri, kontrat node'ları) türetilir. Wiki kaynak dosyaları kendisi okumaz; bu yüzden indekslemenin dışında bırakılan hiçbir şey ona ulaşmaz.

- **Living Wiki (`causoryn_wiki_*`):** 12 kök kategorili, kalıcı ve revizyonlu bir bilgi tabanı. `causoryn_wiki_build` bir `WikiSnapshot` projekte edip yayımlar; altı okuma aracı (`causoryn_wiki_get_tree`, `causoryn_wiki_get_page`, `causoryn_wiki_search`, `causoryn_wiki_get_links`, `causoryn_wiki_get_versions`, `causoryn_wiki_diff`) onu sayfa sayfa gezer, bağlantıları ve backlink'leri izler, FTS5 araması yapar ve saklanan snapshot'ları karşılaştırır (diff); `causoryn_wiki_annotate` notları (her biri bir host-model önerisidir) ve alias'ları yazan tek araçtır (overlay katmanı, yalnızca veri kökü; yazmadan önce kullanıcıya sorulmalı ve notun tam metni gösterilmelidir).
- **Görsel Mimari Portalları (`causoryn_export_documentation`, core profil):** istek üzerine `output.allowedOutputDirs` içine yazılan bağımsız çevrimdışı çıktılar (`causoryn-architecture-interactive.html`, sıfır-JS `causoryn-architecture.html`, Mermaid `.mmd`, Architecture Brief `.md`, JSON blueprint). `view: "wiki"` ile aynı araç, yayımlanmış en son Living Wiki'yi çevrimdışı statik bir site olarak yazar (bkz. [§9.3](#93-çevrimdışı-wiki-export)). Bkz. [Prompt ve Mimari Portal Rehberi](prompting-and-architecture-portals.md).
- **Üretilen katman ve overlay katmanı:** üretilen bölümler serbestçe yeniden oluşturulur ve asla elle düzenlenmez. İnsan notları ve kullanıcının kabul ettiği host-model önerileri, yeniden oluşturmaların hiç dokunmadığı ayrı bir `wiki_annotations` overlay tablosuna aittir (bkz. [§5.6](#56-wikiannotation--overlay-katmanı)).
- **Source of truth (doğruluk kaynağı):** yetkilendirilmiş kaynak kod → `GraphSnapshot` → `WikiSnapshot`. Anotasyonlar ve host-model metni graf kanıtının yerine asla geçmez ve onu yükseltmez.
- **Model çağrısı yok:** wiki motoru hiçbir LLM veya embedding servisini çağırmaz; arama sıralaması FTS5 BM25 ile deterministik kurallardan oluşur ([LLM'siz politika](adr/ADR-002-no-llm.md)).
- **Determinizm:** aynı graph snapshot ve şablon sürümü aynı `WikiSnapshot` kimliğini, sayfa kimliklerini, bölüm kimliklerini, bağlantı kimliklerini ve içerik hash'lerini üretir. `builtAt` saf projeksiyonun bir girdisidir; MCP sunucusu bu değeri çalışma zamanı saatinden alır, bu yüzden zaman damgaları build'ler arasında farklılık gösterir, kimlikler göstermez.

## 2. Wiki araçlarını ve depolamayı etkinleştirme

### 2.1 Araç profilleri

Araç profilleri `packages/mcp-server/src/version.ts` içinde tanımlanır (`TOOL_PROFILES`, `WIKI_TOOL_NAMES`) ve `server.ts` (`resolveProfileToolNames`) ile `runtime-cli.ts` (`parseToolProfile`, `resolveEffectiveToolProfile`) içinde çözümlenir.

| Profil | Listelenen araçlar | Wiki araçları |
|---|---|---|
| `core` (varsayılan) | 11 | yok |
| `wiki` | 19 (11 core + 8 wiki) | 8'inin tamamı |
| `wiki,history` | 21 (11 core + 8 wiki + 2 history) | 8'inin tamamı |
| `insights` | 13 (11 core + 2 insights: `causoryn_insights`, `causoryn_git_insights`) | yok |
| `full` | 34 (29 legacy ad + `causoryn_status`, `causoryn_trace`, `causoryn_contracts` + 2 insights aracı) | 7 (`causoryn_wiki_annotate` hariç hepsi) |

Seçim sırası: `--tool-profile <list>` > `CAUSORYN_TOOL_PROFILE` > `CAUSORYN_CONFIG.toolProfile` > `core`. Profiller virgülle birleştirilir. `full` profilinde yerini yeni araçlara bırakmış legacy araçlar bir kullanımdan kaldırma (deprecation) notu taşır; listelediği yedi wiki aracı kullanımdan kaldırılmamıştır ve `wiki` ile `full` profillerinde aynı şekilde davranır. `causoryn_wiki_annotate` yalnızca wiki profilindedir: 29 legacy araç adından biri değildir, bu yüzden `full` kataloğu 32'de kalır ve `core` profili değişmez.

### 2.2 Veri kökü

`causoryn_wiki_build`'in yazdığı ve okuma araçlarının okuduğu SQLite veritabanı, yetkilendirilmiş her çalışma alanı kökünün dışında bulunur:

1. **Sıfır-ayar (`--auto-data-dir` veya `--data-dir <path>`):** `buildWorkspaceAutoConfig` (`runtime-cli.ts`) taban dizini çözümler (her host için `--data-dir` > `~/.causoryn`; `ZCODE_PLUGIN_DATA` yalnızca `~/.causoryn` kullanılamadığında yedek) ve hem `storage.dataDbPath` hem `wiki.dataDbPath` değerini aynı dosyaya, `<base>/workspaces/<slug>-<hash12>/graph.sqlite` yoluna ayarlar. Tüm host'lar bu tek veritabanını paylaşır; dolayısıyla bir host'tan oluşturulan wiki, aynı veri dizinini kullanan her host tarafından görülür. Dizinler `0700` moduyla oluşturulur ve oluşturmadan önce ve sonra yetkilendirilmiş köklerin kesinlikle dışında oldukları denetlenir.
2. **Açık konfigürasyon:** `CAUSORYN_CONFIG` içinde `wiki.dataDbPath` değerini çalışma alanının dışındaki mutlak bir yola ayarlayın. Bu yol başlangıçta `validateDataDbPath` (`context.ts`) tarafından doğrulanır; bkz. [§9](#9-yazma-izinleri-ve-güvenlik-sınırları).

`wiki` konfigürasyon nesnesi yalnızca `dataDbPath` kabul eder (`config.ts`, katı şema); diğer anahtarlar başlangıçta reddedilir.

Örnek (sıfır-ayar, wiki araçları etkin):

```bash
causoryn mcp --allow-cwd --auto-data-dir --tool-profile wiki
# or
CAUSORYN_TOOL_PROFILE=wiki causoryn mcp --allow-cwd --auto-data-dir
```

Tipik çağrı sırası: graf indeksini bekleyin (`causoryn_status`), `causoryn_wiki_build`'i `mode: "full"` ile çağırın, ardından okuma araçlarını kullanın. Wiki asla otomatik olarak yeniden oluşturulmaz; yeniden indekslemeden sonra `causoryn_wiki_build`'i tekrar çağırın (siz çağırana kadar okuma araçları `stale: true` bildirir).

## 3. Sayfa taksonomisi ve sayfa türleri

### 3.1 Varsayılan sayfa ağacı

Her çalışma alanı wiki'sinde sabit taksonomi sırasında 12 kök kategori sayfası bulunur (`packages/wiki/src/taxonomy.ts`, `WIKI_ROOT_CATEGORIES`). Kategori `key` değeri sayfa kimliği türetmesine girer; rota `/wiki/<slug>` biçimindedir (slug = key).

```text
Workspace Wiki                 key / root kind
├── Overview                   overview / overview              # repository, languages, scope, unknowns
├── Architecture               architecture / architecture      # L0–L4 layer, module, component counts
├── Projects & Modules         projects-modules / project       # modules with components and dependencies
├── APIs & Entry Points        apis-entry-points / api          # endpoints, handlers, route links
├── Business Flows             business-flows / business_flow   # end-to-end flows from Endpoint entry points
├── Events & Integrations      events-integrations / event      # producers/consumers, async contracts
├── Data & Schemas             data-schemas / data              # databases, tables, columns, readers/writers
├── Contracts & Policies       contracts-policies / contract    # API/event/schema contracts
├── Tests & Quality            tests-quality / test             # test nodes, TESTS edges, coverage gaps
├── Architecture Timeline      architecture-timeline / timeline # retained commits (no_data until 2 are analyzable)
├── Onboarding                 onboarding / onboarding          # entry points, learning order, critical flows, risk areas
└── Unresolved & Coverage      unresolved-coverage / coverage   # unresolved edges, UnknownExternal nodes
```

### 3.2 Sayfa türleri ve graf kaynakları

Sayfa türü enum'u (`WikiPageKindSchema`) 16 değer içerir: `overview | architecture | project | module | component | symbol | api | business_flow | event | data | contract | policy | test | timeline | onboarding | coverage`. Tablo, mevcut projeksiyonun (`packages/wiki/src/projection.ts`) gerçekte neler ürettiğini gösterir.

| `kind` | Üretim biçimi | Graf kaynağı | Bölüm anahtarları |
|---|---|---|---|
| `overview` | kök sayfa | `Workspace` / `Repository` / `Project` node'ları; node/edge/kanıt sayıları (türetilmiş Module/Package katmanını saymaz: katman yokmuş gibi aynı sayılar); dil başına node sayıları | `summary`, `languages` |
| `architecture` | kök sayfa | Katman başına node sayıları: L0 `Repository`/`Workspace`, L1 `Project`/`Module`/`Package` (türetilmiş katmanın bilinçli olarak görünür olduğu yüzeylerden biri: `N module, M package` sayıları), L2 `Class`/`Interface`/`Type`, L3 `Method`/`Function`/`Endpoint`/`Handler`, L4 kontrat node'ları | `layers` |
| `project` | kök sayfa (Projects & Modules) | Konumlarıyla birlikte `Module` node'ları | `modules` |
| `module` | her `Module` node'u için alt sayfa (en fazla 500; en çok dosya içeren modüller önce, eşitlikte ad sırası; kesinti build uyarısına yazılır) | `CONTAINS` (giden) ve `DEPENDS_ON` (her iki yön) edge'leri | `components`, `dependencies` |
| `component` | her `Class` / `Interface` / `Type` node'u için alt sayfa (Projects & Modules altında; en fazla 300, kenar derecesi en yüksek olanlar önce) | `CONTAINS` / `DECLARES` üyeleri; `INHERITS` / `IMPLEMENTS` / `INJECTS` / `DEPENDS_ON` / `REFERENCES` ilişkileri (her iki yön) | `summary`, `members`, `relations` |
| `symbol` | her `Function` / `Method` / `Handler` node'u için alt sayfa (Architecture altında; en fazla 300, kenar derecesi en yüksek olanlar önce) | `CALLS` edge'leri, giden ve gelen | `summary`, `calls`, `called-by` |
| `api` | kök sayfa + her `Endpoint` node'u için alt sayfa | kök: endpoint listesi; alt: rota, dil, konum, `ROUTES_TO` / `HANDLES` edge'leri | kök `endpoints`; alt `route`, `handler` |
| `event` | kök sayfa + her `Event` / `Topic` / `Queue` / `EventContract` node'u için alt sayfa (en fazla 300, kenar derecesi en yüksek olanlar önce) | `PUBLISHES` (giden), `SUBSCRIBES` (gelen); `EventContract` için gelen `PRODUCES_CONTRACT` (publishers) ve `CONSUMES_CONTRACT` (subscribers) | kök `events`; alt `publishers`, `subscribers` |
| `data` | kök sayfa + her `Table` ve her SQL `SchemaContract` (`attributes.sourceKind: "sql"`) node'u için alt sayfa (en fazla 300, kenar derecesi en yüksek olanlar önce) | kök: `Database` / `Table` / `Column` ve `SchemaContract (sql)` sayıları + SQL kontrat listesi; alt: gelen `READS` / `WRITES` ve gelen `PRODUCES_CONTRACT` / `CONSUMES_CONTRACT` | kök `schemas`; alt `readers-writers` |
| `contract` | kök sayfa (Contracts & Policies) + her kontrat node'u için alt sayfa (en fazla 300, kenar derecesi en yüksek olanlar önce) | `ApiContract` / `EventContract` / `SchemaContract` / `ContractVersion` node'ları ve öznitelikleri; gelen `PRODUCES_CONTRACT` / `CONSUMES_CONTRACT` | kök `contracts`; alt `definition` ve, yalnızca kontrata bağlı bir edge varsa, `producers-consumers` |
| `test` | kök sayfa | `Test` node'ları ve `TESTS` edge'leri | `tests`, `coverage-gaps` (her zaman `no_data`) |
| `coverage` | kök sayfa | `resolution: "unresolved"` taşıyan edge'ler ve `UnknownExternal` node'ları | `unresolved` |
| `business_flow` | kök sayfa | business-flow motorunun izlediği `Endpoint` giriş noktaları (en fazla 20 seed, 60 akış, 6 hop); `Endpoint` veya akış yoksa nedeni belirtilerek `no_data` | `flows` |
| `onboarding` | kök sayfa | onboarding motoru: giriş noktaları, öğrenme sırası, kritik akışlar, risk alanları (her liste sınırlı) | `entry-points`, `path`, `critical-flows`, `risk-areas` |
| `timeline` | kök sayfa | mimari timeline motoru; wiki veri kökünde saklanan revizyonlar artı güncel revizyon üzerinde, **salt-okunur ve yalnızca önbellek** (yeni commit analizi yok); 2'den az saklanan revizyonda veya hiçbiri analiz edilemiyorsa nedeni belirtilerek `no_data` | `commits`, `changes` |
| `policy` | `.causoryn/architecture.rules.yaml` içindeki her kural için alt sayfa (Contracts & Policies altında; en fazla 100) | guard policy dosyası (sınırlı çalışma alanı okuyucusuyla okunur; kural kimliği, tür, önem derecesi, kapsam veya glob'lar, edge türleri) | `definition` |

**İndekslenmiş sözleşmeler.** Üç sayfa kategorisi, indeksleme sırasında üretilen kontrat node'ları ve `PRODUCES_CONTRACT` / `CONSUMES_CONTRACT` edge'lerinden beslenir; wiki yalnızca snapshot'ı okur, spec dosyalarına dokunmaz. Kontrat satırı olan bir bölümde `verified` olmayan (`heuristic`) en az bir edge varsa bölüm `partial` olur ve satır `[heuristic]` etiketini taşır; heuristic bir eşleşme asla doğrulanmış gibi gösterilmez. Kontrat türevli liste satırları kökte en çok 300, producer/consumer satırları sayfa başına en çok 50'dir; kesilen kısım "N more not shown (limit)" satırıyla sayılır, sayfa sınırı aşılırsa projeksiyon uyarısı "Page kind 'event'" / "'data'" / "'contract'" ile bildirilir. Kontrat verisi olmayan bir grafta üç kökün bölümleri `no_data` ve boş kalır, kök `coverage.detail` nedeni belirtir (hangi spec türünün kontrat üretmediği) ve alt sayfa eklenmez; kontrat taşımayan graflarda bölüm içerikleri öncekiyle aynıdır, ancak `no_data` olan bu üç kökün `coverage.detail` metni değişti; bu yüzden `WIKI_TEMPLATE_VERSION` `1.3.0`'a yükseltildi (artımlı build, önceki sürümle üretilmiş bir wiki'den eski metni asla taşımaz). 300 sayfalık sınır yalnızca kontrat node'larına uygulanır: `Event` / `Topic` / `Queue` ve `Table` node'ları, eskisi gibi, birer sayfa alır. JSON Schema, Protobuf ve GraphQL kontratları yalnızca `contract` sayfalarında yer alır; `data` sayfası yalnızca SQL şemalarını (tablolar) alır.

"Contracts & Policies" kökü `contract` türünü korur; `policy` sayfaları, kontrat node sayfalarının yanında onun alt sayfalarıdır. Baseline suppression'lar projekte edilmez. Policy sayfaları graf kanıt referansı taşımaz: bir graf olgusunu değil, kural metnini belgelerler. Kural kimlikleri planlamadan önce temizlendiği için iki kural aynı kimliğe ya da aynı slug'a düşebilir (örneğin `x`, `x ` ve `x-1`); sayfa kimlikleri, slug'lar ve route'lar benzersiz kalır ve kuralların dosyadaki sırasına bağlı değildir: slug'ı tek başına taşıyan kural `policy-<id>` slug'ını korur, çakışan kurallar sabit bir sırayla (kural kimliği, sonra kuralın kanonik içeriği) sıradaki boş `policy-<id>-<n>` slug'ını alır.

### 3.3 Üretim ilkeleri

1. **Arkasında graf node'u olmayan sayfa yoktur.** Alt sayfalar yalnızca `WIKI_CHILD_PAGE_SOURCES` içinde listelenen node'lar için oluşur; boş kategoriler asla dolgu metinle doldurulmaz.
2. **`no_data` boş kalır.** Bir `no_data` bölümü her zaman `generatedMarkdown: ""` taşır ve kanıt içermez. Motorların dolduramadığı bir Business Flows, Architecture Timeline veya Onboarding kökü (`Endpoint` yok, analiz edilebilir revizyon 2'den az, motor hatası) `no_data` kalır ve motorun nedenini `coverage.detail` içinde taşır; asla dolgu metinle doldurulmaz.
3. **Kapsam toplaması** (`materializeWikiPage`): tüm bölümler `no_data` → sayfa `no_data`; tümü `ok` → `complete`; aksi halde `partial`. Katkıda bulunan edge'lerden en az biri `unresolved` ise bölüm `partial` olur.
4. **Desteklenmeyen türler.** Saf motor `supportedPageKinds` seçeneğini kabul eder; bu kümenin dışındaki kategoriler bir uyarıyla ve alt sayfasız olarak `unsupported` olur. MCP build kümeyi gerçek adapter yeteneklerinden türetir (`wikiSupportedPageKinds`): `api` türü, graf snapshot'ında bulunan dillerden en az birinin bir framework linker bildirmesini gerektirir (rota çıkarımı bir adapter yeteneğidir); diğer her tür graf yapısından veya motorlardan gelir. Gönderilen sekiz adapter ile her tür desteklenir, bu yüzden bugün hiçbir şeyi değiştirmez; linker'sız bir adapter kümesi APIs kökünü boş bir endpoint listesi yerine `unsupported`'a düşürür.
5. **Kararlı kimlik.** `pageId`, görünen başlıktan veya slug'dan değil, kanonik graf kimliği + sayfa türünden türetilir (bkz. [§4](#4-kimlikler-hash-değerleri-ve-determinizm)).
6. **Rotalar ve slug'lar.** Alt rotalar `/wiki/<categorySlug>/<slug>` biçimindedir; slug, node'un nitelikli adının (qualified name) `[a-z0-9-]` kümesine indirgenmiş hâlidir. Bir kategori içindeki slug çakışmaları, node kimliğinden alınan deterministik bir sonek alır.
7. **Her sayfa**, okuma araçları üzerinden `kind`, `pageId`, `parentId`, `title`, `route`, `coverage`, `freshness`, `contentHash` ve `wikiSnapshotId` / `graphSnapshotId` değerlerini sunar.

## 4. Kimlikler, hash değerleri ve determinizm

Tüm hash'ler, `@causoryn/domain`'den gelen kanonik JSON (sıralı anahtarlar, boşluksuz) üzerinde SHA-256'dır.

| Kimlik | Türetme (kod) |
|---|---|
| `wikiSnapshotId` | `wiki:` + sha256(`[graphSnapshotId, WIKI_TEMPLATE_VERSION]`); graf dışı girdi (akışlar, onboarding, timeline, policy veya bunların `no_data` nedenleri) varsa `[graphSnapshotId, WIKI_TEMPLATE_VERSION, extrasDigest]` — `deriveWikiSnapshotId`; `WIKI_TEMPLATE_VERSION = "1.3.0"` |
| Kök `pageId` | `page:` + sha256(`[workspaceId, "root", categoryKey, categoryKind]`) — `wikiRootPageIdFor` |
| Alt `pageId` | `page:` + sha256(`[workspaceId, "node", pageKind, nodeId]`) — `wikiChildPageId` |
| Bölüm `id` | `section:` + sha256(`[pageId, sectionKey]`) |
| Bağlantı `id` | `wikilink:` + sha256(`[kind, fromPageId, toRef]`) — `services-wiki.ts` |
| `contentHash` | şablon sırasındaki her bölümün `{sectionKey, generatedMarkdown, evidenceRefs, status}` değerleri üzerinde sha256 (`content-hash.ts`); sayfa kimliği, başlık, slug ve rota hariç tutulur, bu yüzden görünen başlığı yeniden adlandırmak onu değiştirmez |
| `linkSetHash` | sayfanın kimliğe göre sıralanmış giden bağlantıları `{id, kind, toPageId, resolution}` üzerinde sha256 |

- **İki düzeyli sürümleme:** `GraphSnapshot` → deterministik `WikiSnapshot`. Wiki'si zaten en son yayımlanmış wiki olan bir graph snapshot için `causoryn_wiki_build`'i yeniden çalıştırmak idempotent bir no-op'tur (`pagesRegenerated: 0` artı bir uyarı).
- **Şablon sürümü:** üretilen bir Markdown şablonunu değiştirmek `WIKI_TEMPLATE_VERSION`'ı yükseltmeyi gerektirir; bu, her `wikiSnapshotId`'yi değiştirir ve artımlı build'leri full build'e geri dönmeye zorlar. Üretilen şablonlar İngilizceye çevrildiğinde sürüm `1.1.0`'a, component / symbol / policy sayfaları ile graf kaynaklı Business Flows, Onboarding ve Timeline kökleriyle `1.2.0`'a, indeksli kontrat sayfaları, Events, Data ve Contracts köklerinin yeni `coverage.detail` nedenleri ile türetilmiş Package/Module katmanının sayfalarıyla (modül sayfaları, genel bakışın katmansız `Graph:` sayımı) `1.3.0`'a yükseltilmiştir; daha eski bir şablon sürümüyle yayımlanmış bir wiki bu nedenle bir sonraki build'de yeniden oluşturulur (`wikiSnapshotId` değişir).
- **`revisionRef`:** varsayılan olarak graph snapshot'ın `revision.id` değeridir. İndeksleyici buraya `working-tree` kaydeder; bu yüzden `causoryn_wiki_build` açık bir `revision` etiketiyle çağrılmadıkça her `WikiSnapshot`'ın değeri `revisionRef: "working-tree"` olur. `revision` girdisi serbest biçimli bir etikettir; Git'e karşı çözümlenmez.
- **Çıktı sırası:** kökler taksonomi sırasında, alt sayfalar önce kategoriye sonra `pageId`'ye göre sıralanır; tüm çekirdek çıktılar derinlemesine dondurulur (deep-freeze).

## 5. Veri modeli (Zod şemaları)

Çalışma zamanı şemaları `packages/wiki/src/{schema.ts,links.ts,overlay.ts,search-schema.ts}` içinde bulunur ve `packages/storage-sqlite/src/wiki-schema.ts` içindeki `wiki_*` tablolarına eşlenir. Aşağıdaki alıntılar kodla birebir eşleşir.

### 5.1 Ortak tipler

```ts
// Resolution: "verified" means static/checker evidence, not a runtime guarantee.
export const WikiResolutionSchema = z.enum(["verified", "heuristic", "unresolved"]);

// Reference to a graph Evidence record with a source span. Evidence without a
// span is never turned into a fake location.
export const EvidenceRefSchema = z.strictObject({
  evidenceId: z.string(),
  relativePath: z.string(),
  startLine: z.number().int().nonnegative(),
  endLine: z.number().int().nonnegative(),
  sourceHash: z.string(),
});
```

### 5.2 WikiSnapshot

```ts
// Same value set as GraphSnapshot.state; there is no separate "error" status.
export const WikiSnapshotStatusSchema = z.enum(["building", "ready", "partial", "failed"]);

export const WikiSnapshotSchema = z.strictObject({
  id: z.string(),               // deriveWikiSnapshotId(graphSnapshotId)
  workspaceId: z.string(),
  graphSnapshotId: z.string(),  // only ready/partial graph snapshots are projectable
  revisionRef: z.string(),      // graph revision.id ("working-tree") or the build's revision label
  status: WikiSnapshotStatusSchema,
  builtAt: z.iso.datetime(),    // injected clock; not part of any ID
  templateVersion: z.string(),  // WIKI_TEMPLATE_VERSION
});
```

Yayımlanan durum kaynak grafı yansıtır: `ready` bir graf `ready` bir wiki, `partial` bir graf `partial` bir wiki verir. `building` satırları okuyuculara görünmez; hata fırlatan bir build `failed` olarak kapatılır.

### 5.3 WikiPage ve WikiPageSection

```ts
export const CoverageStatusSchema = z.enum(["complete", "partial", "unsupported", "no_data"]);
export const FreshnessSchema = z.enum(["fresh", "stale"]);
export const WikiPageSectionStatusSchema = z.enum(["ok", "partial", "no_data"]);

export const WikiPageSchema = z.strictObject({
  id: z.string(),                    // pageId (see §4)
  wikiSnapshotId: z.string(),
  kind: WikiPageKindSchema,
  parentId: z.string().nullable(),   // null on the 12 root pages
  title: z.string(),                 // child pages: the node's qualifiedName
  slug: z.string(),
  route: z.string(),
  contentHash: z.string(),           // incremental invalidation key
  freshness: FreshnessSchema,
  coverage: z.strictObject({ status: CoverageStatusSchema, detail: z.string().optional() }),
});

export const WikiPageSectionSchema = z.strictObject({
  id: z.string(),
  pageId: z.string(),
  sectionKey: z.string(),            // fixed template key, versioned by WIKI_TEMPLATE_VERSION
  generatedMarkdown: z.string(),     // source-derived only; never edited by hand
  evidenceRefs: z.array(EvidenceRefSchema),
  status: WikiPageSectionStatusSchema,
});
```

`WikiProjectionSchema` (`{ snapshot, pages, sections, warnings }`) yinelenen sayfa veya bölüm kimliklerini, bilinmeyen sayfalara işaret eden bölümleri ve bilinmeyen ebeveynlere işaret eden alt sayfaları reddeder. Sayfa `freshness` değeri `fresh` olarak yazılır; bayatlık her yanıtta `stale` bayrağıyla bildirilir (bkz. [§8.1](#81-ortak-davranış)).

### 5.4 WikiLink ve kırık bağlantı tanılamaları

```ts
export const WikiLinkKindSchema = z.enum([
  "PARENT_OF", "DOCUMENTS", "DEPENDS_ON", "CALLS", "IMPLEMENTS", "PRODUCES",
  "CONSUMES", "TESTED_BY", "FLOWS_TO", "RELATED_CONTRACT", "CHANGED_IN",
]);

export const WikiLinkSchema = z.strictObject({
  id: z.string(),
  wikiSnapshotId: z.string(),
  fromPageId: z.string(),
  toPageId: z.string().nullable(),   // unresolved targets are kept with toPageId = null
  kind: WikiLinkKindSchema,
  resolution: WikiResolutionSchema,
  evidenceRefs: z.array(EvidenceRefSchema),
}).superRefine(/* a "verified" link without evidenceRefs is rejected */);

export const BrokenLinkDiagnosticSchema = z.strictObject({
  linkId: z.string(),
  fromPageId: z.string(),
  toRef: z.string().nullable(),      // raw target name; null when derived from stored rows
  kind: WikiLinkKindSchema,
  reason: z.string(),
});
```

Kurallar (`packages/wiki/src/links.ts`):

- `verified` bir bağlantı en az bir `EvidenceRef` taşımalıdır; şema ihlalleri reddeder. Build yolu, span kanıtı olmayan `verified` bir graf edge'ini geçersiz bir bağlantı üretmek yerine `heuristic`'e düşürür ve bir uyarı ekler.
- **Backlink'ler saklanmaz, türetilir.** `buildWikiLinkIndex`, saklanan tek bağlantı satırından ileri ve ters eşlemeler kurar; böylece backlink araması O(1)'dir ve karşılıklı (reciprocal) satır bulunmaz.
- **Kırık bağlantılar hata değil, veridir.** `resolveWikiLinks` bir taslağın `toRef` değerini şu sırayla çözümler: sayfa kimliği, slug, alias metni, eski sayfa kimliği yönlendirmesi. Hedef kataloğu yalnızca benzersiz sayfa kimlikleri ister: bir alt sayfanın slug'ı yalnızca kendi kategorisi içinde benzersizdir, bu yüzden iki sayfa aynı slug'ı paylaşabilir (örneğin bir kök kategoriyle aynı adı taşıyan bir alt sayfa). Bir slug yalnızca ona sahip olan sayfaya çözülür: route'u `/wiki/<slug>` olan kök kategori, yoksa o slug'a sahip tek sayfa. Sahibi olmadan paylaşılan bir slug asla tahmin edilmez; hiçbir alias da eşleşmezse bağlantı kırık kalır ve tanılaması slug'ı kaç sayfanın paylaştığını söyler. Çözümlenemeyen hedef `toPageId: null` ile korunur, backlink kovalarının dışında tutulur ve `brokenLinkDiagnostics` içinde raporlanır. `matchConfidence < 1` olan bir alias üzerinden çözümlenen bağlantı `verified`'dan `heuristic`'e sınırlanır.
- Bilinmeyen bir kaynak sayfadan gelen taslaklar ve yinelenen bağlantı kimlikleri reddedilir.

### 5.5 WikiPageVersion

Her snapshot'ta her sayfa için bir kez saklanır (`wiki_page_versions`, birincil anahtar `(wiki_snapshot_sid, page_id)`):

```ts
interface WikiPageVersion {
  pageId: string;
  wikiSnapshotId: string;
  revisionRef: string;
  contentHash: string;
  linkSetHash: string;       // outgoing link-set integrity hash
  templateVersion: string;
  coverage: { status: CoverageStatus };
}
```

Revizyonlar arası geçmiş ayrı `WikiSnapshot` satırlarında tutulur. Bir çalışma alanının yayımlanmış en yeni **20** snapshot'ı saklanır (`WIKI_SNAPSHOT_RETENTION_LIMIT`, `packages/storage-sqlite/src/wiki-history-store.ts`); her başarılı build, daha eski snapshot'ları sayfa, bölüm, bağlantı, sürüm ve FTS satırlarıyla ve eski başarısız build satırlarıyla birlikte siler (prune). Saklanmış bir `WikiSnapshot`'ı olmayan sorgulanmış bir revizyon `notAvailableReason` ile birlikte `availability: "not_available"` olarak raporlanır; `causoryn_wiki_diff` ise kullanılamayan bir snapshot'ı `WIKI_REVISION_NOT_AVAILABLE` ile bildirir. Şema değişikliği yoktur (`SCHEMA_VERSION` 6'da kalır): geçmiş, saklanan `wiki_snapshots` satırlarının kümesidir.

### 5.6 WikiAnnotation — overlay katmanı

`packages/wiki/src/overlay.ts` iki katmanı ayırır: üretilen katman (serbestçe yeniden oluşturulur) ve overlay katmanı (insan notları, harici bağlantılar, host-model önerileri). Şema üç kaynağı tanır; ancak MCP aracı yalnızca host-model önerisi yazabilir (insan notu için modelin süremeyeceği bir akış gerekir ve bu sürüm onu sunmaz, bkz. [§11](#11-limitler-ve-dürüst-eksikler) ve §8.10).

```ts
export const AnnotationAuthorKindSchema = z.enum(["human", "host_model_proposal"]);
export const AnnotationOriginSchema = z.enum(["human_note", "external_link", "host_model_proposal"]);

export const WikiAnnotationSchema = z.strictObject({
  id: z.string().min(1),
  stablePageId: z.string().min(1),   // deterministic pageId the note is attached to
  sectionKey: z.string().min(1),     // rendered outside generatedMarkdown
  authorKind: AnnotationAuthorKindSchema,
  origin: AnnotationOriginSchema.optional(),
  verified: z.boolean().optional(),
  body: z.string(),                  // must not be blank
  annotationVersion: z.number().int().nonnegative(),
  updatedAt: z.iso.datetime(),
}).superRefine(/* see rules below */);
```

Kurallar (`AnnotationOverlayEngine`, `SqliteWikiStore`):

- Anotasyonlar, üretilen `wiki_*` tablolarına yabancı anahtarı (FK) olmayan `wiki_annotations` tablosunda tutulur; sayfaları yeniden oluşturmak onların üzerine asla yazmaz ve onları silmez.
- `origin: "host_model_proposal"` değeri `verified: true` taşıyamaz ve `origin: "host_model_proposal"` yalnızca `authorKind: "host_model_proposal"` ile birlikte kullanılabilir (tersi de geçerlidir). Host önerileri insan notlarından ayrı, kendine özgü bir etiketle render edilir. Causoryn bunları üretmek için hiçbir zaman model çağırmaz.
- **İyimser eşzamanlılık (optimistic concurrency):** `addAnnotation` `0` sürümüyle başlar; `updateAnnotation`, `expectedAnnotationVersion` değerine karşı atomik bir compare-and-swap uygular ve uyuşmazlıkta `wiki/annotation-conflict` fırlatır; `causoryn_wiki_annotate` bunu `WIKI_NOTE_CONFLICT`'e eşler ([§8.2](#82-hata-kodları)). Her başarılı yazma sürümü bir artırır; `causoryn_wiki_annotate` bir notu aynı sürüme korumalı tek bir `DELETE ... WHERE annotation_version = ?` ifadesiyle siler.
- **Yetimler (orphans):** `markAnnotationOrphans`, `stablePageId` güncel projeksiyonda yoksa `orphan: true` türetir; satır asla kendiliğinden silinmez veya değiştirilmez. Sayfa kimlikleri deterministik olduğundan, sayfa geri geldiğinde bayrak hiçbir yazma olmadan kendiliğinden kalkar. Yetim notlar `causoryn_wiki_annotate` `list_orphans` ile listelenir ve `remove_note` ile kaldırılır.
- **Yüzey:** tek yazıcı `causoryn_wiki_annotate`'tir ([§8.10](#810-causoryn_wiki_annotate)): `userApproved: true` değişmezini şart koşar (bu, host'un koyduğu bir onay bayrağıdır; kullanıcının onayının kanıtı değildir), yazılan her notu `host_model_proposal` olarak kaydeder, yalnızca veri köküne yazar ve boyutları sınırlar (not gövdesi 4.000 karakter, sayfa başına 50 not, alias tek satır 200 karakter). `causoryn_wiki_get_page` üretilen bölümleri değiştirmeden döndürür ve ayrıca `annotations`, `aliases`, kaçışlanmış bir `overlayMarkdown` (host-model önerileri `AI PROPOSAL` etiketi taşır) ve `renderedMarkdown` (üretilen bölümlerin son pencerede overlay ile birleşimi) sunar; `includeNotes: false` overlay'i atlar. Notlar aramada asla indekslenmez ve asla export edilmez. Araç hiçbir zaman kendiliğinden not yazmaz; host modelin, çağırmadan önce kullanıcıya sorması ve notun tam gövdesini göstermesi beklenir (TŞ §16A.6), ancak sunucu bunu doğrulayamaz.

### 5.7 Alias'lar

`wiki_aliases` (`WikiAliasInput`: `pageId`, `alias`, `source`, `candidateNewPageId?`, `0..1` aralığında `matchConfidence?`) yeniden adlandırmaları ve yer değiştirmeleri kaydeder; `pageId` alias'ın ilgili olduğu sayfadır (yeniden adlandırmada eski sayfa kimliği), `candidateNewPageId` yönlendirme hedefidir. Belirsiz eşleşmeler asla `verified`'a yükseltilmez; `matchConfidence < 1` olan bir alias üzerinden çözümlenen bağlantı `heuristic` ile sınırlanır. İki yazıcı vardır: `causoryn_wiki_annotate` (`source: "manual"`; yalnızca kaydedilir ve sayfada gösterilir, **aranmaz** ve hiçbir yönlendirme üretmez) ve build'in kendisi. Yayımdan sonra `detectWikiRenames` (`packages/wiki/src/rename-detection.ts`) önceki ve yeni snapshot'ı karşılaştırır: kaybolan bir sayfa kimliği ile aynı türden, aynı kanıt dosyası kümesini gösteren tam olarak bir yeni sayfa belirirse alias olur (`source: "rename"`, `matchConfidence: 0.9`, build başına en fazla 200); belirsiz veya eşleşmeyen sayfalar kaydedilmez (sessiz eşleme yoktur). Yazma idempotent ve best-effort'tur (hata bir build uyarısıdır; ham hata iletisi yalnızca stderr'e gider). Aynı eski sayfa kimliği farklı bir halefle yeniden kaybolursa en yeni tespit kazanır: sahip olduğu yeniden adlandırma alias'ı tek bir güncellemeyle yeni adaya çevrilir (manuel alias asla değiştirilmez). Yeniden adlandırma alias'larını yalnızca build yazar veya yeniden yönlendirir: `remove_alias` yalnızca manuel alias'ları kaldırır ve yeniden adlandırma alias'ını reddeder, çünkü host bir yönlendirmeyi sessizce silememelidir. **Okuma:** `causoryn_wiki_get_page` veya `causoryn_wiki_get_links` snapshot'ta bulunmayan bir `pageId` ile çağrılırsa, kayıtlı `candidateNewPageId` taşıyan yeniden adlandırma alias'ları sorgulanır; snapshot'ta bulunan en güvenilir aday (güven azalan, sonra aday kimliği, sonra alias metni; tek sıçrama) gösterilir ve yanıt "alias redirect (confidence …)" uyarısını ve `data.aliasRedirect` alanını (`requestedPageId`, `resolvedPageId`, `matchConfidence`, `source`) taşır. Yönlendirme heuristic bir adaydır, hiçbir zaman `verified` değildir ve var olan bir sayfa asla yönlendirilmez; alias'ı olmayan bilinmeyen kimlik yine `WIKI_PAGE_NOT_FOUND`'dır. Build, yeniden adlandırma alias'ı kaydettiğinde bunu tam olarak bu davranışı anlatan bir uyarıyla bildirir. Kanıt referansı olmayan bir sayfa (örneğin hiç çağrı edge'i olmayan bir fonksiyon) eşleştirilemez ve kaldırılmış artı eklenmiş olarak raporlanır.

### 5.8 WikiSearchIndex (FTS5)

`wiki_fts`; `title`, `qualified_symbol`, `api_route`, `module`, `tags`, `body` sütunlarını indeksler; `page_id` ve `wiki_snapshot_sid` indekslenmeyen birleştirme (join) anahtarlarıdır. Build'in yazdıkları (`buildFtsDocs`):

| Sütun | Değer |
|---|---|
| `title` | sayfa başlığı |
| `qualified_symbol` | alt sayfalar: node'un nitelikli adı (= başlık); kök sayfalar: null |
| `api_route` | `api` alt sayfaları: endpoint'in nitelikli adı; aksi halde null |
| `module` | `module` alt sayfaları: modülün nitelikli adı; aksi halde null |
| `tags` | her zaman null |
| `body` | boş olmayan bölüm Markdown'larının birleşimi; boşsa null |

Anotasyonlar asla indekslenmez.

## 6. Projeksiyon, bağlantılar ve artımlı geçersizleştirme

### 6.1 Tam projeksiyon (`projectWiki`)

1. Graf domain `SnapshotSchema`'ya karşı doğrulanır; ISO biçiminde olmayan `builtAt` reddedilir (`wiki/invalid-input`).
2. Yalnızca `ready` / `partial` graph snapshot'ları kabul edilir (aksi halde `wiki/snapshot-not-projectable`).
3. 12 kök sayfa sabit bölüm şablonlarından oluşturulur (Business Flows, Onboarding, Timeline ve policy alt sayfaları isteğe bağlı, sıkı doğrulanan `extras` girdisinden gelir, bkz. [§6.5](#65-graf-dışı-girdi-extras)), ardından alt sayfalar `WIKI_CHILD_PAGE_SOURCES` üzerinden planlanır (`projects-modules` ← `Module` ve `Class`/`Interface`/`Type`; `architecture` ← `Function`/`Method`/`Handler`; `apis-entry-points` ← `Endpoint`; `events-integrations` ← `Event`/`Topic`/`Queue`/`EventContract`; `data-schemas` ← `Table` ve SQL `SchemaContract`; `contracts-policies` ← kontrat node'ları ve policy kuralları).
4. Katkıda bulunan edge'lerin span kanıtı her bölüme eklenir (`evidenceId`'ye göre sıralı).
5. Uyarılar tek bir ortak üreticiden üretilir (desteklenmeyen kategoriler, `partial` bölümler), tüm projeksiyon `WikiProjectionSchema`'ya karşı doğrulanır ve derinlemesine dondurulur.

### 6.2 `causoryn_wiki_build` içinde bağlantı üretimi

`buildLinkDrafts` (`packages/mcp-server/src/tools/wiki/link-drafts.ts`) şunları üretir:

- Her ebeveyn sayfadan her alt sayfasına, `resolution: "heuristic"` ile ve kanıtsız **`PARENT_OF`** (yapısal taksonomi bağlantısı).
- **`DEPENDS_ON`, `CALLS` ve `IMPLEMENTS`**, tablo güdümlü bir edge eşlemesinden: graf `DEPENDS_ON` ve dosya düzeyindeki `IMPORTS` edge'leri `DEPENDS_ON` bağlantısına, `CALLS` `CALLS`'a, `IMPLEMENTS` `IMPLEMENTS`'e dönüşür. Yalnızca edge türlerini okuduğu için bu her dilde geçerlidir.

Uçlar başlıkla değil, deterministik sayfa kimliğiyle (`wikiChildPageId(node.id)`) sayfalara eşlenir. Kendi sayfası olmayan bir node, `CONTAINS` atalarından (en fazla 8 seviye) sayfası olan en yakın ataya yükseltilir. İndeksleyici artık dilden bağımsız Module/Package katmanını üretir ([Mimari](architecture.md)): her dosya bir `Module` node'unun altında olduğundan bir dosya ucu o `Module` sayfasına yükseltilir (kök `Workspace` node'u sayfa sahibi olmadığı için yükseltme atası sayılmaz), aynı modülün dosyaları arasındaki import'lar iki uçta da aynı sayfa olduğundan bağlantı üretmez ve modüller arası import'lar (türetilmiş `Module → Module` `DEPENDS_ON` kenarlarıyla birlikte) modül sayfaları arasında tek bir `DEPENDS_ON` bağlantısında birleşir. Sayfası olan atası bulunmayan bir `File` ucu (katmansız bir snapshot'ta, örneğin katmandan önce commit edilmiş bir `architecture-snapshot.json` ya da bir üst sınırın dışarıda bıraktığı modül) yalnızca doğrudan içerdiği bildirimlerden **tam olarak biri** sayfa sahibiyse o sayfaya bağlanır; bu yolla çıkarılan bağlantı her zaman `heuristic` etiketlidir. Bir dosya sıfır veya birden çok sayfa bildiriyorsa hangi sayfayı seçeceğimiz bir tahmin olurdu; bu yüzden hiçbir bağlantı üretilmez, bu kenarlar sayılır ve build uyarısı "N dosya düzeyi import bir sayfaya atfedilemedi" der (graf kenarlarının kendisi değişmez). Keyfî bir yelpazeleme (fan-out) yoktur ve bu yol için ayrı bir bağlantı üst sınırı kalmamıştır. Aynı iki sayfa arasındaki paralel edge'ler tek bağlantıda birleşir: resolution, her iki sayfayı doğrudan adlandıran edge'lerin en zayıfıdır, kanıt birleşimdir (en fazla 20, kanıt kimliğine göre sıralı). Span kanıtı olmayan `verified` bir bağlantı bir uyarıyla `heuristic`'e düşürülür ve öz-bağlantılar atılır. Diğer yedi bağlantı türü şemada ve SQL kısıtında tanımlıdır ancak üretilmez. Tüm taslaklar aynı projeksiyondaki sayfaları hedeflediğinden `brokenLinks` normalde `0`'dır; kırık bağlantı modeli çekirdek testlerde sınanır.

### 6.3 Artımlı geçersizleştirme (`projectWikiIncremental`)

`mode: "incremental"`, önceki yayımlanmış `WikiSnapshot`'ı ve onun kaynak graph snapshot'ını kullanır:

1. `diffWikiGraphs`, değişen / eklenen / kaldırılan node, edge ve kanıt kimliklerini ve ayrıca `configChanged`, `analyzerChanged`, `revisionChanged`, `stateChanged` değerlerini hesaplar.
2. **Full build'e geri dönüş** (asla sessizce değil, `mode: "full"` + `fallbackReason` olarak raporlanır) şu durumlarda olur: yayımlanmış bir `WikiSnapshot` yoksa; önceki wiki'nin graph snapshot'ı artık okunamıyorsa; parser konfigürasyonu veya analyzer parmak izi (fingerprint) değiştiyse; şablon sürümü değiştiyse; desteklenen tür kümesi değiştiyse; önceki projeksiyon extras ile üretildiyse ve şimdi hiç extras verilmiyorsa; önceki projeksiyon bütünlük denetimlerinden geçemiyorsa (eksik bölümler, içerik hash uyuşmazlığı, çalışma alanı veya graf kimliği uyuşmazlığı, korunacak bir sayfanın eksik olması).
3. **Sayfa seçimi:** herhangi bir içerik değişikliği graf genelindeki her kök sayfayı seçer (extras kaynaklı üç kök — Business Flows, Architecture Timeline, Onboarding — ve policy sayfaları hariç); extras verildiğinde bunlar girdileri grafın dışında olduğu için her zaman seçilir. Değişen, eklenen veya kaldırılan node'lar ile değişen, eklenen veya kaldırılan edge'lerin her iki ucu kendi alt sayfalarını seçer.
4. **İçerik hash koruması:** seçilen sayfalar yeniden üretilir; yeni `contentHash` eskisine eşitse sayfa korunmuş sayılır. Seçilmeyen sayfalar değiştirilmeden aktarılır.
5. Sonuç, aynı grafın full build'iyle kanonik olarak özdeştir (aynı şablonlar, planlayıcı ve uyarı üreticisi).

`pagesRegenerated` motorun yeniden ürettiği sayfaları sayar; `sectionsRegenerated` bunların bölümlerini sayar. Yazma işlemi **dardır**: motorun koruduğu her sayfa için (seçilmeyen ya da özdeş `contentHash` ile yeniden üretilen) store, sayfanın bölüm satırlarını önceki snapshot'tan tek bir SQL ifadesiyle kopyalar (`building` satırına, böylece yayım atomik kalır ve hata hâlinde okunabilir yarım snapshot kalmaz; `copyForwardWikiPageSections`) ve önceki satırla özdeş her giden bağlantı satırını tek tek kopyalar. FTS dokümanları SQL ile kopyalanmaz: kopyalanan sayfaların dokümanları önceki bölümlerden bellekte yeniden kurulur ve her build'de tek bir `indexWikiFts` çağrısıyla, tam build'in sayfa sırasıyla yazılır (bu yüzden satır sırası, snippet'ler ve sıralama tam build'le özdeştir). Bir sayfa yalnızca `contentHash`, `title` ve `kind` değerleri önceki satırla eşitse kopyalanır. `pagesCopiedForward` ve `linksCopiedForward` kopyalanan sayıları bildirir; `linksRegenerated` yalnızca yeni yazılan bağlantı satırlarını sayar. Sayfa, sürüm ve ebeveyn satırları her yeni snapshot için her zaman yazılır. Sonuç, aynı grafın full build'iyle satır satır özdeştir; `packages/mcp-server/test/wiki-surface-build.test.ts` bunu doğrular. Extras kaynaklı sayfalar (Business Flows, Onboarding, Timeline kökleri ve policy sayfaları) her zaman yeniden üretilir; extras ile üretilmiş bir önceki snapshot ve extras'sız bir build full build'e geri döner.

### 6.5 Graf dışı girdi (extras)

Business Flows, Onboarding, Timeline ve policy sayfaları `GraphSnapshot` içinde olmayan veriye ihtiyaç duyar. `causoryn_wiki_build` bunu MCP halkasında hesaplar (`extras-builder.ts`), sıkı doğrulanan sınırlı DTO'lara indirger (`packages/wiki/src/extras.ts`; her metin en fazla 300 karakterlik tek satıra indirgenir) ve graf, depolama ve geçmiş importlarından arınmış saf projeksiyona geçirir. Tüm parçalar, belirli bir graf, policy dosyası ve geçmiş önbelleği durumu için deterministiktir:

| Kök | Motor | Sınırlar |
|---|---|---|
| Business Flows | `Endpoint` node'larından `traceBusinessFlow` | 20 seed, seed başına 3 akış, 6 hop, akış başına 40 node, 60 akış saklanır (`omitted` kalanı sayar), akış başına 24 adım ve 20 kanıt kimliği |
| Onboarding | `generateOnboarding` | 20 giriş noktası, 20 öğrenme adımı, 12'şer adımlı 3 kritik akış, 5 risk alanı |
| Timeline | veri kökünde saklanan farklı revizyonlar (en eskiden başlayarak, en fazla 8) artı güncel revizyon üzerinde `buildArchitectureTimelineFromGit` | yalnızca önbellek: `maxFreshAnalyses: 0`, yani build hiçbir commit'i analiz etmez; yalnızca indeksin güvence verdiği commit ve `causoryn_architecture_timeline` / `causoryn_compare_architecture` ile dolan geçmiş önbelleği analiz edilmiş sayılır |
| Policy'ler | sınırlı çalışma alanı okuyucusuyla `.causoryn/architecture.rules.yaml` | 100 kural (`omitted` kalanı sayar); temizlemeden sonra aynı kimliğe düşen kurallar çökmez: ilki kimliği korur, sonrakiler tekilleştirilir (deterministik sıra) |

Verisi olmayan veya hata veren bir motor build'i asla başarısız kılmaz: kökü `no_data` kalır ve neden `coverage.detail` içinde ve snapshot kimliğinde saklanır (extras özeti `wikiSnapshotId`'ye katılır). Hata nedenleri sabit metinlerdir ("... hesaplanamadı (build'in kendisi başarılı oldu); ayrıntılar sunucu logunda (stderr)" ve "... geçerli bir girdi değildir ve kullanılmadı"); ham hata iletisi (şema doğrulama ayrıntısı, dosya yolu, motor metni) yalnızca stderr'e yazılır, wiki sayfasına, envelope'a ve snapshot kimliğine girmez. Saklanan revizyonlar wiki veri kökünden geldiği ve düz build'ler `revisionRef: "working-tree"` kaydettiği için, timeline yalnızca commit kimliğine benzeyen ve bu depoda çözümlenebilen saklanmış revizyonları kullanır (yani farklı commit benzeri `revision` etiketleriyle yapılan build'lerden sonra veya geçmiş önbelleği commit'leri tuttuğunda dolar); commit olmayan etiketler (`working-tree` gibi) ve çözümlenemeyen etiketler atlanır, atlanan sayı "N retained revision(s) skipped" satırıyla commit bölümünde raporlanır. Süzmeden sonra en az 2 ayrı commit kalmazsa kök `no_data` kalır ve bulduğu sayıyı bildirir.

### 6.4 Diff hesaplamaları

- `changedSections`: her iki tarafta da bulunan sayfaların Markdown'ı, durumu veya kanıtı farklı olan bölümleri ile yalnızca bir tarafta bulunan bölüm anahtarları.
- `addedLinks` / `removedLinks`: bağlantı kimliği küme farkı.
- `coverageDelta` (`computeWikiCoverageDeltas`): `coverage.status` değeri değişen sayfalar (bölüm sayısı gerekçesiyle), yeni sayfalar (`previous: "no_data"`) ve kaldırılan sayfalar (`current: "no_data"`).
- `unresolvedDifferences`: `partial` bölüm sayısı değişen ortak sayfalar.
- `contractChanges` (`computeWikiContractChanges`): iki arka graph snapshot'ın kontrat node'larını `"<nodeKind> <qualifiedName>"` anahtarıyla karşılaştırır. `added` ve `modified` kayıtları hedef node kimliğini, `removed` kayıtları taban node kimliğini taşır; `modified`, tür, nitelikli ad, dil, konum ve öznitelik hash'inin değiştiği anlamına gelir ve özet her iki 12 karakterlik hash önekini içerir. Arka graph snapshot'lardan biri artık saklanmıyorsa `contractChanges` bir uyarıyla `[]` olur.

## 7. Depolama şeması (`wiki_*`, `wiki_fts`)

`packages/storage-sqlite/src/wiki-schema.ts` içinde tanımlanır ve ana şemayla birlikte uygulanır (`user_version = 6`). Tüm DDL ve DML, bağlı parametreli statik SQL'dir.

| Tablo | Anahtar | Notlar |
|---|---|---|
| `wiki_snapshots` | `sid` (integer PK); `id` UNIQUE, build sırasında NULL | `workspace_id`, `graph_snapshot_id`, `revision_ref`, `status` (`building\|ready\|partial\|failed`), `created_at`, `built_at`, `template_version`, `failure_reason`. Kısmi (partial) bir unique indeks, `(workspace_id, graph_snapshot_id)` başına yalnızca bir `building` satırına izin verir. |
| `wiki_pages` | `(wiki_snapshot_sid, page_id)` | `kind` ve `coverage_status` `CHECK` kısıtları; `parent_id` aynı tabloya bileşik bir FK'dir; `position` kanonik sırayı korur. |
| `wiki_page_sections` | `(wiki_snapshot_sid, section_id)` | `generated_markdown`, `evidence_refs_json`, `status`; sayfaya FK. |
| `wiki_links` | `(wiki_snapshot_sid, link_id)` | `to_page_id` nullable (kırık bağlantılar); null olmayan hedefler FK ile denetlenir; `from_page_id` ve `to_page_id` üzerinde indeksler. |
| `wiki_page_versions` | `(wiki_snapshot_sid, page_id)` | `revision_ref`, `content_hash`, `link_set_hash`, `template_version`, `coverage_status`. |
| `wiki_annotations` | `id` | Overlay: yalnızca `workspaces` tablosuna bağlıdır, hiçbir wiki snapshot'ına bağlı değildir. |
| `wiki_aliases` | `(workspace_id, page_id, alias)` | `source`, `candidate_new_page_id`, `match_confidence` (`0..1` `CHECK`). |
| `wiki_fts` | FTS5 sanal tablosu | Sütunlar [§5.8](#58-wikisearchindex-fts5)'deki gibidir; FK yoktur. |

Alt tablolar snapshot silindiğinde kademeli olarak (cascade) silinir. Retention: her başarılı yayımdan sonra `pruneWikiSnapshots`, çalışma alanının en yeni 20 yayımlanmış snapshot'ından eskilerini (ve en yeni yayımlanmış snapshot'tan eski başarısız build satırlarını) FTS satırlarıyla birlikte siler (`wiki_fts`'in FK'si olmadığı için satırlar açıkça silinir); diğer çalışma alanlarına asla dokunulmaz. `SCHEMA_VERSION` 6'da kalır.

**Build ve yayım sırası** (`writeAndPublishWikiProjection`): `beginWikiBuild` bir `building` satırı ekler → sayfalar, bölümler (veya ileri kopyalanan bölümler), bağlantılar, sayfa sürümleri ve FTS dokümanları bu satıra yazılır → `publishWiki` tek bir transaction içinde `id`, `status` ve `built_at` değerlerini ayarlar → yeniden adlandırma alias'ları kaydedilir ve retention uygulanır (best-effort; hatalar uyarıdır). Herhangi bir hatada satır `failWikiBuild` ile kapatılır (`failed`); böylece yarım yazılmış bir snapshot asla okunamaz ve bayat bir `building` kilidi kalmaz. Arama, aynı dosyaya açılan ikinci, salt okunur bir veritabanı bağlantısı kullanır.

## 8. MCP araç sözleşmeleri — 8 wiki aracı

`--tool-profile wiki` ve `wiki,history` altında kullanılabilir; `causoryn_wiki_annotate` dışındaki yedi araç `full` altında da vardır ([§2.1](#21-araç-profilleri)). Girdi şemaları `packages/mcp-server/src/schemas.ts`'ten kaydedilir (`Wiki*ToolInputSchema`; aşağıdaki servis şemalarıyla biçimce aynıdır); çıktı veri şemaları `services-wiki.ts`'ten gelir. Her yanıt standart 10 alanlı envelope'tur (`schemaVersion: "2.0"`). `outputSchema` varsayılan olarak `tools/list` çıktısına konmaz (`--output-schema full` onu yayımlar); sunucu her iki durumda da her envelope'u doğrular.

### 8.1 Ortak davranış

- **MCP araç annotations'ları:** `causoryn_wiki_build` ve `causoryn_wiki_annotate` `readOnlyHint: false` taşır (yalnızca wiki SQLite veri köküne yazarlar); altı okuma aracı `readOnlyHint: true` taşır. Sekizinin tamamı `idempotentHint: true` ve `openWorldHint: false` taşır; `causoryn_wiki_annotate` dışındaki yedisi `destructiveHint: false` taşır. `causoryn_wiki_annotate` `destructiveHint: true` taşır, çünkü `update_note` bir notu yerinde değiştirir ve `remove_note` / `remove_alias` overlay satırlarını siler (üretilen içeriği asla).
- **Girdi doğrulama:** kayıtlı katı girdi şemasıyla eşleşmeyen argümanlar (bilinmeyen alanlar, yanlış enum değerleri, `limit < 1`, `depth > 8`, 200'den fazla `refs`) handler çalışmadan reddedilir; çağrı bir Causoryn envelope'u yerine `isError: true` döndürür.
- **Önce yetkilendirme:** her araç her şeyden önce çalışma alanını denetler (`workspaceId` varsayılan olarak yapılandırılmış çalışma alanıdır) → `WORKSPACE_NOT_AUTHORIZED`.
- **Envelope alanları:** `envelope.snapshotId`, servis edilen **`WikiSnapshot`** kimliğidir (core araçlar oraya bir graph snapshot kimliği koyar). `envelope.coverage` yalnızca `causoryn_wiki_build` tarafından (kaynak graftan) doldurulur; okuma araçları `null` döndürür. Servis edilen wiki `partial` olduğunda `envelope.status` `partial` olur (`causoryn_wiki_diff` için taraflardan biri `partial` olduğunda).
- **Bayatlık:** bir wiki, `graphSnapshotId` değeri çalışma alanının en son yayımlanmış graph snapshot'ı değilse bayattır. Okuma araçları bu durumda `data.stale: true` (böyle bir alanı olmayan `causoryn_wiki_diff` hariç) ve yeniden build öneren bir uyarı döndürür.
- **Sayfalama:** opak base64url cursor `{ "v": 1, "o": <offset> }`; `limit` varsayılanı 50, en fazla 200 (üzerinde `LIMIT_EXCEEDED`); bozuk bir cursor `INVALID_ARGUMENT` verir; son sayfada `nextCursor` `null` olur ve sayfalamalı beş araçta `envelope.nextCursor`, `data.nextCursor`'a eşittir.
- **Snapshot seçimi:** açık bir `snapshotId`, aynı çalışma alanının yayımlanmış bir `WikiSnapshot`'ı olmalıdır (aksi halde `EVIDENCE_NOT_FOUND`); verilmezse en son yayımlanmış `WikiSnapshot` kullanılır (hiç yoksa veya wiki veri kökü yapılandırılmamışsa `INDEX_NOT_READY`).
- **İndeksleme:** status dışındaki diğer araçlar gibi wiki araçları da ilk graf indeksi için `CAUSORYN_INDEX_WAIT_MS` süresine kadar bekler. Core araçlardan farklı olarak, bir wiki aracının `INDEX_NOT_READY` sonucu hata envelope'u olarak kalır (`partial` bir "indexing" envelope'una dönüştürülmez) ve wiki yanıtları, core araçların aldığı arka plan yeniden indeksleme `stale=true` uyarısını almaz.
- **Dizgeler:** alan adları, enum değerleri ve hata kodları kararlı tanımlayıcılardır. Uyarı metinleri, `reason` / `summary` dizgeleri, hata mesajları ve üretilen Markdown etiketleri serbest metindir; serbest metni ayrıştırmayın. Bu metinlerin tamamı (wiki motoru `packages/wiki`, `services-wiki.ts`, SQLite wiki deposu `packages/storage-sqlite/src/wiki-store.ts` ve salt okunur Git çalıştırıcısı `packages/graph/src/git-read.ts` dahil) sade İngilizcedir.

### 8.2 Hata kodları

Wiki servislerinin kullandığı kodlar (`services-wiki.ts` içindeki `WIKI_TOOL_ERROR_CODES_USED`; `causoryn_wiki_annotate` ve sürüm araçlarının eklediği iki kodla birlikte; `packages/mcp-server/src/errors.ts` içindeki 17 kodun alt kümesi):

| Kod | Ne zaman |
|---|---|
| `WORKSPACE_NOT_AUTHORIZED` | Çalışma alanı yetkili değil (ilk denetlenir) |
| `PATH_DENIED` | Yapılandırılmış bir wiki veri kökü olmadan `causoryn_wiki_build` (varsayılan ret) |
| `INDEX_NOT_READY` | Yayımlanmış graph snapshot yok (build); yayımlanmış `WikiSnapshot` yok veya wiki veri kökü yok (okumalar); aynı graph snapshot için ikinci bir build zaten çalışıyor |
| `EVIDENCE_NOT_FOUND` | Açıkça verilen `snapshotId`, bu çalışma alanının yayımlanmış bir `WikiSnapshot`'ı değil |
| `WIKI_PAGE_NOT_FOUND` | Servis edilen snapshot'ta bilinmeyen `pageId` / `parentId` (`causoryn_wiki_diff` için: her iki tarafta da yok) |
| `INVALID_REVISION` | `causoryn_wiki_get_versions` içindeki bir Git ref çözümlenemiyor; bir `causoryn_wiki_diff` tarafı veya arama `revision` değeri ne saklanan bir snapshot / `revisionRef` ne de böyle görünüyor |
| `WIKI_REVISION_NOT_AVAILABLE` | Bir `causoryn_wiki_diff` tarafı veya arama `revision` değeri `wikiSnapshotId` (`wiki:` + 64 hex hane) ya da commit kimliği (7–64 hex hane) biçimindedir, ancak saklanan hiçbir snapshot eşleşmez: retention sınırıyla silinmiş ya da bu veri kökünde hiç üretilmemiştir |
| `WIKI_NOTE_CONFLICT` | `causoryn_wiki_annotate` `update_note` / `remove_note` çağrısındaki `expectedVersion`, saklanan `annotationVersion`'a artık eşit değil (notu başka bir yazıcı değiştirdi); yeniden okuyup tekrar deneyin |
| `INVALID_ARGUMENT` | Build'de `scope`; boş sorgu; bozuk cursor; bilinmeyen arama `kinds` değeri; eksik veya bozuk `causoryn_wiki_annotate` alanları; geçersiz çekirdek girdisi |
| `LIMIT_EXCEEDED` | `limit` > 200; bir sayfada 50'den fazla not, çalışma alanında 2.000'den fazla not veya bir sayfada 20'den fazla manuel alias (`causoryn_wiki_annotate`) |
| `INTERNAL_ERROR` | Depolama veya tutarlılık hataları; ayrıntı istemciye değil stderr'e gider |

Çekirdek hata kodları tek bir yerde eşlenir (`wikiErrorToToolError`). Bu fonksiyon ayrıca export kodlarını da eşler (`wiki/output-not-authorized` → `EXPORT_NOT_ALLOWED` ve `wiki/output-path-denied` → `PATH_DENIED`), ancak hiçbir wiki aracı export çekirdeğini çağırmadığından bu kodlara bugün ulaşılamaz.

MCP hata kodu olarak **kayıtlı olmayan** ayrılmış wiki kodları:

- `WIKI_BROKEN_LINK`: kırık bağlantılar hata değil veridir (`toPageId: null` + `brokenLinkDiagnostics`).

`WIKI_REVISION_NOT_AVAILABLE` ve `WIKI_NOTE_CONFLICT` bu sürümden itibaren kayıtlıdır (ikisi de TŞ §10.1 sabit kodlarıdır). `causoryn_wiki_get_versions`, saklanmış snapshot'ı olmayan geçerli bir Git ref'i hata olarak değil, `availability: "not_available"` verisi olarak raporlamaya devam eder. `UNRESOLVED_FLOW`, `STALE_PREFLIGHT`, `CANCELLED` ve `WIKI_BROKEN_LINK` ayrılmış kalır.

### 8.3 `causoryn_wiki_build`

Çalışma alanının en son yayımlanmış `GraphSnapshot`'ını bir `WikiSnapshot`'a projekte eder ve onu wiki veri köküne atomik olarak yayımlar. Çalışma alanı dosyalarına asla yazmaz.

```ts
export const WikiBuildInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  mode: z.enum(["full", "incremental"]),     // required
  scope: z.string().min(1).optional(),       // reserved: any value → INVALID_ARGUMENT
  revision: z.string().min(1).optional(),    // free-form revisionRef label; default graph revision.id
});

export const WikiBuildDataSchema = z.strictObject({
  wikiSnapshotId: z.string(),
  graphSnapshotId: z.string(),
  revisionRef: z.string(),
  status: z.enum(["ready", "partial"]),
  mode: z.enum(["full", "incremental"]),     // executed mode
  fallbackReason: z.string().optional(),     // set when incremental fell back to full
  pagesRegenerated: z.number().int().nonnegative(),
  sectionsRegenerated: z.number().int().nonnegative(),
  linksRegenerated: z.number().int().nonnegative(),  // link rows written fresh for the new snapshot
  pagesCopiedForward: z.number().int().nonnegative(), // pages copied from the previous snapshot (narrow incremental)
  linksCopiedForward: z.number().int().nonnegative(), // link rows copied unchanged
  snapshotsPruned: z.number().int().nonnegative(),    // snapshots deleted by retention after this build
  aliasesRecorded: z.number().int().nonnegative(),    // rename aliases written after this build
  brokenLinks: z.number().int().nonnegative(),
  warnings: z.array(z.string()),             // same content as envelope.warnings
});
```

- Full modda `pagesRegenerated` / `sectionsRegenerated` / `linksRegenerated`, yazılan toplamlardır; ileri kopyalama sayaçları `0`'dır.
- İdempotent no-op: en son yayımlanmış `WikiSnapshot` mevcut graph snapshot için deterministik kimliğe zaten sahipse hiçbir şey yazılmaz ve sayaçlar `0` olur.
- Hatalar: `WORKSPACE_NOT_AUTHORIZED`, `INVALID_ARGUMENT` (`scope`), `INDEX_NOT_READY`, `PATH_DENIED`, `INTERNAL_ERROR`.

### 8.4 `causoryn_wiki_get_tree`

Kapsam (coverage), tazelik (freshness) ve alt sayfa sayılarıyla hiyerarşik sayfa ağacı.

```ts
export const WikiGetTreeInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  snapshotId: z.string().min(1).optional(),
  parentId: z.string().min(1).optional(),            // subtree root; default: all 12 roots
  depth: z.number().int().min(1).max(8).optional(),  // depth cap; roots are depth 1
  limit: z.number().int().min(1).optional(),
  cursor: z.string().min(1).optional(),
});

export const WikiTreeNodeSchema = z.strictObject({
  pageId: z.string(), kind: WikiPageKindSchema, parentId: z.string().nullable(),
  title: z.string(), route: z.string(),
  coverage: z.strictObject({ status: CoverageStatusSchema }),
  freshness: FreshnessSchema,
  childCount: z.number().int().nonnegative(),
  depth: z.number().int().positive(),
});

export const WikiGetTreeDataSchema = z.strictObject({
  wikiSnapshotId: z.string(), graphSnapshotId: z.string(), stale: z.boolean(),
  nodes: z.array(WikiTreeNodeSchema),
  totalNodes: z.number().int().nonnegative(),
  nextCursor: z.string().nullable(),
});
```

Sıra genişlik önceliklidir (breadth-first): kökler taksonomi sırasında, alt sayfalar `pageId`'ye göre sıralıdır; sayfalama bu sıraya uygulanır. `no_data` kategorileri dolgu olmadan listelenir. Hatalar: `WORKSPACE_NOT_AUTHORIZED`, `INDEX_NOT_READY`, `EVIDENCE_NOT_FOUND`, `WIKI_PAGE_NOT_FOUND` (bilinmeyen `parentId`), `INVALID_ARGUMENT`, `LIMIT_EXCEEDED`, `INTERNAL_ERROR`.

### 8.5 `causoryn_wiki_get_page`

Üretilen bölümleri, kanıtları ve kaynak referanslarıyla tek bir sayfa.

```ts
export const WikiGetPageInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  pageId: z.string().min(1),
  snapshotId: z.string().min(1).optional(),
  sections: z.array(z.string().min(1)).optional(),   // sectionKey filter
  includeNotes: z.boolean().optional(),              // attach overlay notes and aliases; default true
  limit: z.number().int().min(1).optional(),         // sections per response
  cursor: z.string().min(1).optional(),
});

export const WikiGetPageDataSchema = z.strictObject({
  wikiSnapshotId: z.string(), graphSnapshotId: z.string(), stale: z.boolean(),
  aliasRedirect: WikiAliasRedirectSchema.optional(), // only when the requested pageId was resolved through a rename alias
  page: z.strictObject({
    pageId: z.string(), kind: WikiPageKindSchema, parentId: z.string().nullable(),
    title: z.string(), slug: z.string(), route: z.string(), contentHash: z.string(),
    freshness: FreshnessSchema,
    coverage: z.strictObject({ status: CoverageStatusSchema, detail: z.string().optional() }),
  }),
  sourceRefs: z.array(EvidenceRefSchema),        // deduplicated over ALL sections, sorted by evidenceId
  sections: z.array(WikiPageSectionSchema),      // generated layer only, after filter + pagination
  sectionsTotal: z.number().int().nonnegative(), // sections matching the filter
  annotations: z.array(WikiPageNoteSchema),      // overlay notes of this page (separate layer)
  aliases: z.array(WikiPageAliasSchema),         // aliases naming this page or redirecting to it
  overlayMarkdown: z.string(),                   // escaped overlay blocks; "" without notes
  renderedMarkdown: z.string(),                  // generated sections composed with the overlay
  nextCursor: z.string().nullable(),
});
```

İstenen `pageId` snapshot'ta yoksa ve kayıtlı bir yeniden adlandırma alias'ı snapshot'taki bir sayfayı gösteriyorsa, o sayfa döndürülür; yanıt `aliasRedirect` alanını ve "alias redirect (confidence …)" uyarısını taşır ([§5.7](#57-aliaslar)): bu bir heuristic adaydır, doğrulanmış bir eşleme değildir. Overlay ayrı bir katmandır (TŞ §16A.6): `sections` tamamen üretilmiş kalır, `annotations` / `aliases` overlay tablolarından gelir ve `renderedMarkdown` ikisini `renderWikiPageWithOverlay` ile birleştirir (not gövdeleri escape edilir, host-model önerileri `verified: false` ile `AI PROPOSAL` etiketi taşır). Overlay yalnızca son yanıt penceresine eklenir; böylece pencerelerin birleştirilmesi onu tam bir kez verir. `includeNotes: false` veya wiki veri kökü olmayan bir sunucu boş overlay alanları döndürür. Hatalar: `WORKSPACE_NOT_AUTHORIZED`, `INDEX_NOT_READY`, `EVIDENCE_NOT_FOUND`, `WIKI_PAGE_NOT_FOUND`, `INVALID_ARGUMENT`, `LIMIT_EXCEEDED`, `INTERNAL_ERROR`.

### 8.6 `causoryn_wiki_search`

Tek bir yayımlanmış `WikiSnapshot` üzerinde kaçışlı (escaped) FTS5 araması.

```ts
export const WikiSearchInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  query: z.string(),                          // trimmed, inner whitespace collapsed; empty → INVALID_ARGUMENT
  snapshotId: z.string().min(1).optional(),
  limit: z.number().int().min(1).optional(),
  cursor: z.string().min(1).optional(),
  // Filters: applied to the FTS candidates before ranking
  kinds: z.array(WikiPageKindSchema).optional(),   // keep only these page kinds
  scope: z.string().min(1).optional(),             // workspace-relative path prefix of cited evidence files
  language: z.string().min(1).optional(),          // indexed language id of cited evidence files
  revision: z.string().min(1).optional(),          // retained wikiSnapshotId or revisionRef (alternative to snapshotId)
  resolution: z.enum(["verified", "heuristic", "unresolved"]).optional(), // pages with a non-structural link of that resolution
});

// data = WikiSearchResultSchema + stale
export const WikiSearchResultSchema = z.strictObject({
  wikiSnapshotId: z.string(),
  workspaceId: z.string(),
  query: z.string(),                // normalized query
  matchExpression: z.string(),      // the escaped FTS5 phrase actually bound
  totalMatches: z.number().int().nonnegative(),
  hits: z.array(WikiSearchHitSchema),
  nextCursor: z.string().nullable(),
  skippedRankLegs: z.array(z.enum(["graphProximity"])),
});

export const WikiSearchHitSchema = z.strictObject({
  pageId: z.string(), kind: WikiPageKindSchema, title: z.string(), route: z.string(),
  freshness: FreshnessSchema,
  qualifiedSymbol: z.string().nullable(), apiRoute: z.string().nullable(), module: z.string().nullable(),
  snippet: z.string(),              // FTS5 snippet(): "[" … "]" markers, "…" ellipsis, 12 tokens
  matchedFields: z.array(z.enum(["title", "qualifiedSymbol", "apiRoute", "module", "tags", "body"])),
  evidenceIds: z.array(z.string()), // deduplicated evidence IDs from the page's sections
});
```

- **Sorgu kaçışı:** normalize edilmiş sorgunun tamamı, parametre olarak bağlanan tek bir FTS5 phrase'ine dönüşür (`"..."`, içteki tırnaklar ikilenir); böylece `AND`, `OR`, `NEAR`, `*`, `:` gibi operatörler metin olarak eşleşir. Bu nedenle çok kelimeli sorgular kelimeleri bitişik bir phrase olarak eşleştirir.
- **Sıralama** (`search-ranking.ts`), en yüksekten başlayarak: sorgunun `qualifiedSymbol` veya `apiRoute` ile büyük/küçük harf duyarsız tam eşleşmesi > sorgunun başlıkta geçmesi > sorgunun modülde geçmesi > FTS5 `bm25()` (ağırlıksız) > graf yakınlığı > eşitlik bozma önce başlığa, sonra `pageId`'ye göre (code-unit karşılaştırması, locale yok). MCP servisi hiçbir zaman yakınlık verisi sağlamaz, bu yüzden `skippedRankLegs` her zaman `["graphProximity"]` olur.
- **Filtreler** (hepsi isteğe bağlı, AND ile birleşir; FTS eşleşmesinden sonra ve sıralamadan önce çalışırlar; bu yüzden `totalMatches` süzülmüş kümeyi sayar ve aynı süzülmüş sorgu aynı sırayı ve cursor'ları korur; tüm SQL statiktir ve değerler parametre olarak bağlanır):
  - `kinds`: tutulacak sayfa türleri (bilinmeyen tür handler çalışmadan girdi şemasıyla reddedilir; boş liste `INVALID_ARGUMENT`'tır).
  - `scope`: çalışma alanına göreli yol öneki, en fazla 512 karakter, `..`, `.`, boş segment veya sürücü/mutlak kök içermez (aksi hâlde `INVALID_ARGUMENT`); bir sayfa, bölümlerinden en az biri öneke eşit veya o dizinin altındaki bir kanıt dosyasını gösteriyorsa eşleşir. Dosya kanıtı olmayan sayfalar (taksonomi kökleri, `no_data` sayfaları, policy sayfaları) hiçbir `scope` ile eşleşmez.
  - `language`: indekslenmiş dil kimliklerinden biri (`typescript`, `javascript`, `csharp`, `python`, `go`, `rust`, `java`, `kotlin`, `php`; büyük/küçük harf duyarsız; `javascript`, TypeScript analyzer'ının `.js`/`.jsx`/`.mjs`/`.cjs` dosyalarına yazdığı dildir; başkası `UNSUPPORTED_LANGUAGE`); grafın o dilde kaydettiği kanıt dosyalarını gösteren sayfaları tutar. Kaynak kanıtı olmayan sayfalar dışlanır. Filtre, aranan `WikiSnapshot`'ın arka graph snapshot'ını gerektirir (silinmişse `INDEX_NOT_READY`); sayfa kümesi (`wikiSnapshotId`, dil) başına bir kez türetilip sınırlı bir önbellekte tutulur, bu yüzden arka graph snapshot'ı her aramada yeniden yüklenmez. `scope` süzgeci de snapshot'ın bölüm kanıt yollarını snapshot başına bir kez okur.
  - `resolution`: bu resolution'a sahip en az bir yapısal olmayan (`PARENT_OF` olmayan) bağlantının her iki yöndeki ucu olan sayfaları tutar.
  - `revision`: `snapshotId` yerine, `wikiSnapshotId` veya `revisionRef` ile saklanan yayımlanmış bir snapshot seçer (aynı `revisionRef`'e sahip en yeni snapshot kazanır). Bilinmeyen token'lar `INVALID_REVISION`'dır; snapshot kimliği veya commit kimliği biçimindeki ama saklanan snapshot'ı olmayan token'lar `WIKI_REVISION_NOT_AVAILABLE`'dır. Farklı snapshot'ları adlandıran hem `snapshotId` hem `revision` vermek `INVALID_ARGUMENT`'tır.
- **Alaka şeffaflığı:** `matchedFields`, altı statik, sütun filtreli FTS5 sorgusundan gelir; gizli bir vektör veya embedding skoru yoktur.
- **Token bütçesi:** isabetler (hits) yalnızca snippet ve meta veri taşır; tam bölümleri `causoryn_wiki_get_page` ile alın.
- Snapshot'ın tüm aday kümesi sayfalamadan önce sıralanır (yüzlerce sayfalık wiki'ler için uygundur).
- Hatalar: `WORKSPACE_NOT_AUTHORIZED`, `INDEX_NOT_READY`, `EVIDENCE_NOT_FOUND`, `INVALID_REVISION`, `WIKI_REVISION_NOT_AVAILABLE`, `INVALID_ARGUMENT`, `LIMIT_EXCEEDED`, `INTERNAL_ERROR`.

### 8.7 `causoryn_wiki_get_links`

Bir sayfa için giden bağlantılar, türetilmiş backlink'ler ve kırık bağlantı tanılamaları.

```ts
export const WikiGetLinksInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  pageId: z.string().min(1),
  direction: z.enum(["incoming", "outgoing", "both"]).default("both"),
  linkKinds: z.array(WikiLinkKindSchema).optional(),
  snapshotId: z.string().min(1).optional(),
  limit: z.number().int().min(1).optional(),
  cursor: z.string().min(1).optional(),
});

export const WikiGetLinksDataSchema = z.strictObject({
  wikiSnapshotId: z.string(), graphSnapshotId: z.string(), stale: z.boolean(),
  aliasRedirect: WikiAliasRedirectSchema.optional(), // only when the requested pageId was resolved through a rename alias
  pageId: z.string(),                       // the page shown (the redirect target after an alias redirect)
  direction: z.enum(["incoming", "outgoing", "both"]),
  outgoing: z.array(WikiLinkSchema),
  incoming: z.array(WikiLinkSchema),        // from the reverse index, not stored rows
  brokenLinkDiagnostics: z.array(BrokenLinkDiagnosticSchema),
  totalMatching: z.number().int().nonnegative(),
  nextCursor: z.string().nullable(),
});
```

İstenen `pageId` snapshot'ta yoksa `causoryn_wiki_get_page` ile aynı alias yönlendirmesi uygulanır (`aliasRedirect` alanı ve uyarı; heuristic aday). `direction` uygulanır: yalnızca seçilen taraf(lar) döndürülür ve `totalMatching` içinde sayılır. Sayfalama önce giden, sonra gelen bağlantılar üzerinde çalışır; `brokenLinkDiagnostics`, sayfanın kendi kırık giden bağlantılarını (`linkKinds` ile filtrelenmiş, sayfalanmamış) `toRef: null` ile listeler, çünkü saklanan satırlar ham hedef adını tutmaz. Hatalar: `WORKSPACE_NOT_AUTHORIZED`, `INDEX_NOT_READY`, `EVIDENCE_NOT_FOUND`, `WIKI_PAGE_NOT_FOUND`, `INVALID_ARGUMENT`, `LIMIT_EXCEEDED`, `INTERNAL_ERROR`.

### 8.8 `causoryn_wiki_get_versions`

Saklanan yayımlanmış `WikiSnapshot`'lar (çalışma alanı başına en yeni 20) üzerinde sürüm geçmişi; isteğe bağlı salt okunur Git ref çözümlemesiyle.

```ts
export const WikiGetVersionsInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  pageId: z.string().min(1).optional(),      // page version instead of snapshot revision
  refs: z.array(z.string().min(1)).min(1).max(200).optional(),
  limit: z.number().int().min(1).optional(),
  cursor: z.string().min(1).optional(),
});

export const WikiVersionEntrySchema = z.strictObject({
  pageId: z.string().nullable(),
  revisionRef: z.string(),
  wikiSnapshotId: z.string().nullable(),
  builtAt: z.string().nullable(),
  availability: z.enum(["available", "not_available"]),
  notAvailableReason: z.string().optional(),
  contentHash: z.string().optional(),
  linkSetHash: z.string().optional(),
  templateVersion: z.string().optional(),
  coverage: z.strictObject({ status: CoverageStatusSchema }).optional(),
  // Retained-snapshot metadata; absent on not_available entries
  graphSnapshotId: z.string().optional(),
  status: z.enum(["ready", "partial"]).optional(),
  latest: z.boolean().optional(),               // true on the newest published snapshot
});

export const WikiGetVersionsDataSchema = z.strictObject({
  wikiSnapshotId: z.string(),
  stale: z.boolean(),
  versions: z.array(WikiVersionEntrySchema),
  retention: z.strictObject({ keepLatest: z.number().int().positive(), retained: z.number().int().nonnegative() }),
  nextCursor: z.string().nullable(),
});
```

- `pageId` olmadan girdiler, saklanan yayımlanmış snapshot'lardır, en yeniden başlayarak (hepsi `available`; `wikiSnapshotId`, `revisionRef`, `builtAt`, `graphSnapshotId`, `status`, `templateVersion`, `latest` taşır). `pageId` ile girdiler o sayfanın saklanan snapshot'lardaki sürümleridir (`contentHash`, `linkSetHash`, `templateVersion`, `coverage`); hiçbirinde bulunmayan bir sayfa `WIKI_PAGE_NOT_FOUND`'tır.
- `retention.keepLatest` retention sınırıdır (20), `retained` saklanan yayımlanmış snapshot sayısıdır. Sınır kodda sabittir (`WIKI_SNAPSHOT_RETENTION_LIMIT`); konfigürasyon anahtarı yoktur.
- Her `refs` girdisi doğrulanır (`assertValidGitRef`) ve sağlamlaştırılmış salt okunur Git çalıştırıcısı (`execFile`, `shell: false`, alt komut izin listesi, `-c` geçersiz kılmaları; bkz. [Güvenlik Denetimi](security-pass.md)) üzerinden `git cat-file -t` ile çözümlenir. `working-tree` Git başlatmadan çözümlenir, bu yüzden `.git` içermeyen dizinlerde de çalışır. Çözümlenemeyen tek bir ref tüm çağrıyı `INVALID_REVISION` ile başarısız kılar.
- Saklanan bir snapshot'ın `revisionRef` değerine eşit çözümlenmiş bir ref ek bir şey eklemez (zaten listelenmiştir); çözümlenen diğer her ref bir gerekçeyle `not_available` girdisi olur (bu veri kökünde hiç üretilmemiş ya da silinmiş). `snapshotId` girdisi yoktur.
- Hatalar: `WORKSPACE_NOT_AUTHORIZED`, `INDEX_NOT_READY`, `WIKI_PAGE_NOT_FOUND`, `INVALID_REVISION`, `INVALID_ARGUMENT`, `LIMIT_EXCEEDED`, `INTERNAL_ERROR`.

### 8.9 `causoryn_wiki_diff`

Saklanan herhangi iki yayımlanmış `WikiSnapshot` arasındaki yapısal farklar. Yalnızca saklanmış satırları okur; working tree'ye veya Git'e asla dokunmaz.

```ts
export const WikiDiffInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  base: z.string().min(1),               // wikiSnapshotId, or revisionRef, of a retained published snapshot
  target: z.string().min(1),
  pageId: z.string().min(1).optional(),  // single-page scope
});

export const WikiDiffDataSchema = z.strictObject({
  base: z.string(), target: z.string(),
  baseWikiSnapshotId: z.string(), targetWikiSnapshotId: z.string(),
  addedPages: z.array(z.string()),
  removedPages: z.array(z.string()),
  changedSections: z.array(z.strictObject({ pageId: z.string(), sectionKey: z.string() })),
  addedLinks: z.array(WikiLinkSchema),
  removedLinks: z.array(WikiLinkSchema),
  contractChanges: z.array(z.strictObject({
    contractId: z.string(),
    changeKind: z.enum(["added", "removed", "modified"]),
    summary: z.string(),
  })),
  coverageDelta: z.array(z.strictObject({
    pageId: z.string(),
    previous: CoverageStatusSchema,
    current: CoverageStatusSchema,
    reason: z.string().optional(),
  })),
  unresolvedDifferences: z.array(z.strictObject({ pageId: z.string(), reason: z.string() })),
});
```

- Taraf çözümlemesi (`resolveRetainedSnapshot`): çalışma alanının saklanan yayımlanmış bir `WikiSnapshot` kimliği veya saklanan bir snapshot'ın `revisionRef` değeri (birkaçı paylaşıyorsa en yenisi kazanır). Çoğu snapshot `revisionRef: "working-tree"` değerini paylaştığından `wikiSnapshotId` değerlerini kullanın (`causoryn_wiki_build` veya `causoryn_wiki_get_versions` çıktısından). Snapshot kimliği ya da commit kimliği biçimindeki ama saklanan hiçbir snapshot'la eşleşmeyen bir token `WIKI_REVISION_NOT_AVAILABLE`'dır (silinmiş veya hiç üretilmemiş; silinmiş bir snapshot ile hiç var olmamış olan ayırt edilemez); diğer her bilinmeyen token `INVALID_REVISION`'dır.
- `pageId` kapsamı: sayfa ve bölüm sonuçları o sayfayla, bağlantı sonuçları ona dokunan bağlantılarla, `contractChanges` ise kontrat sayfa kimliği ona eşit olan kayıtlarla sınırlanır. Bir `removed` kaydı taban kimliğini, bir `modified` kaydı hedef kimliğini taşır; bu yüzden yalnızca tabanda bulunan bir sayfaya daraltılmış kapsam `modified` kaydını göstermeyebilir.
- Sayfalanmaz. `envelope.snapshotId` hedef kimliktir; taraflardan biri `partial` ise `envelope.status` `partial` olur.
- Hesaplama ayrıntıları: [§6.4](#64-diff-hesaplamaları).
- Hatalar: `WORKSPACE_NOT_AUTHORIZED`, `INDEX_NOT_READY` (wiki veri kökü yok), `INVALID_REVISION`, `WIKI_REVISION_NOT_AVAILABLE`, `WIKI_PAGE_NOT_FOUND`, `INVALID_ARGUMENT`, `INTERNAL_ERROR`.

### 8.10 `causoryn_wiki_annotate`

Bir wiki sayfasına bir overlay notu (bir host-model önerisi) ekler, günceller veya kaldırır; bir sayfa alias'ı ekler veya kaldırır; ya da sayfası kaybolmuş (yetim) notları listeler. `causoryn_wiki_build` dışında yazan tek wiki aracıdır ve yalnızca wiki veri köküne yazar (`wiki_annotations`, `wiki_aliases`); üretilen wiki içeriğini asla değiştirmez ve çalışma alanı dosyalarına asla yazmaz. Yalnızca `wiki` profiline kayıtlıdır (`core` ve `full` değil).

**Onay modeli ve dürüst sınır (TŞ §16A.6).** `userApproved: true` host tarafında bir onay bayrağıdır; bayrağı modelin kendisi koyar ve kullanıcının gerçekten onayladığının **kanıtı değildir**, sunucu da bunu doğrulayamaz. Araç açıklaması bu yüzden host modelden, çağırmadan önce kullanıcıya sormasını ve notun tam gövdesini göstermesini ister. MCP üzerinden yazılan her not bir host-model önerisidir: `authorKind: "host_model_proposal"`, `verified: false`, sayfada `AI PROPOSAL` etiketi; çağıran yazar türünü seçemez (`authorKind` girdiden kaldırılmıştır). İnsan yazımı bir not, modelin süremeyeceği ayrı bir akış gerektirir (TŞ §16A.6'daki CLI veya yerel UI yolu); bu sürüm böyle bir akış sunmaz, yani insan notu yazmak şimdilik mümkün değildir ve bu, Done olarak işaretlenmiş bir yetenek değildir ([§11](#11-limitler-ve-dürüst-eksikler)).

```ts
export const WikiAnnotateToolInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  action: z.enum(["add_note", "update_note", "remove_note", "add_alias", "remove_alias", "list_orphans"]),
  userApproved: z.literal(true).optional(),          // required (true) for every action except list_orphans; a confirmation flag, not proof of consent
  pageId: z.string().min(1).optional(),              // add_note, add_alias, remove_alias
  sectionKey: z.string().min(1).max(64).optional(),  // note anchor [a-z0-9-]{1,64}; default "notes"
  body: z.string().max(4000).optional(),             // add_note / update_note; plain text, 1–4,000 characters
  noteId: z.string().min(1).optional(),              // update_note, remove_note
  expectedVersion: z.number().int().min(0).optional(), // update_note, remove_note: the annotationVersion you last read
  alias: z.string().max(200).optional(),             // add_alias, remove_alias; one line, up to 200 characters
});

export const WikiAnnotateDataSchema = z.strictObject({
  action: z.enum(["add_note", "update_note", "remove_note", "add_alias", "remove_alias", "list_orphans"]),
  changed: z.boolean(),                              // false on an idempotent repeat and on a listing
  wikiSnapshotId: z.string().nullable(),
  note: WikiPageNoteSchema.optional(),               // add_note / update_note
  removedNoteId: z.string().optional(),              // remove_note
  alias: WikiPageAliasSchema.optional(),             // add_alias
  removedAlias: z.strictObject({ pageId: z.string(), alias: z.string() }).optional(), // remove_alias
  orphans: z.array(WikiOrphanNoteSchema).optional(), // list_orphans: noteId, pageId, sectionKey, annotationVersion, authorKind, updatedAt, orphan: true, bodyPreview
  orphanCount: z.number().int().nonnegative().optional(), // list_orphans: true total
  truncated: z.boolean().optional(),                 // list_orphans: the list holds at most 100 entries
});
```

- **Yalnızca düz metin.** Not gövdeleri ve alias'lar doğrulamadan sonra olduğu gibi saklanır ve render edilirken escape edilir; hiçbir not içeriği Markdown, HTML veya bağlantı olarak yorumlanmaz. Bir insanın okuyarak onayladığı metinde hiçbir şey gizlenemeyeceği için şunlar reddedilir: sekme (ve gövdelerde satır sonu) dışındaki C0/C1 kontrol karakterleri (NEL dahil), Unicode biçim karakterleri (sıfır genişlikli karakterler ve birleştiriciler, yön değiştiren bidi işaretleri ve geçersiz kılmaları, BOM, soft hyphen), U+E0000 etiket bloğu, satır ve paragraf ayırıcıları (U+2028 / U+2029), eşlenmemiş yedek (surrogate) yarımlar ve biçim karakteri olmayan ama bir notu ya da alias'ı boş gösteren görünüşte boş karakterler: Hangul dolgu karakterleri (U+115F, U+1160, U+3164, U+FFA0), Braille boşluğu (U+2800) ve bir taban karakteri izlemeyen varyasyon seçici (harften ya da emojiden sonra gelen izinlidir). Sıradan harfler, semboller, birleştiricisiz emoji, bölünmez boşluk ve ideografik boşluk kabul edilir; alias tek satırdır.
- **Deterministik ve idempotent.** Not kimliği `note:` + `[workspaceId, pageId, sectionKey, authorKind, body]` değerlerinin sha256'sıdır; aynı notu iki kez eklemek mevcut notu `changed: false` ile döndürür. Var olan bir alias'ı eklemek de etkisizdir.
- **İyimser eşzamanlılık.** `update_note` ve `remove_note`, çağıranın son okuduğu `expectedVersion` değerini taşımalıdır; bayat bir değer `WIKI_NOTE_CONFLICT` ile başarısız olur ve hiçbir şeyi değiştirmez. Her başarılı güncelleme `annotationVersion`'ı artırır; kaldırma aynı sürüme korumalı tek bir `DELETE`'tir.
- **Her not bir host-model önerisidir.** `authorKind: "host_model_proposal"` `verified: false` ile saklanır ve `AI PROPOSAL` etiketiyle render edilir. `update_note` ve `remove_note` veri kökünde başka bir yolla bulunan bir insan notunu yeniden etiketlemez, üzerine yazmaz ve silmez (`INVALID_ARGUMENT` ile reddeder).
- **`list_orphans`.** Sayfası güncel `WikiSnapshot`'ta olmayan notları listeler (`userApproved` gerekmez; hiçbir şeyi değiştirmez, `changed: false`). Her kayıt `noteId`, `pageId`, `sectionKey`, `annotationVersion`, `authorKind`, `updatedAt`, `orphan: true` ve en fazla 120 karakterlik bir `bodyPreview` taşır; sıra deterministiktir (sayfa, bölüm, kimlik), en fazla 100 kayıt döner, gerçek toplam `orphanCount` içindedir ve kesilmişse `truncated: true`'dur. Listelenen bir not `remove_note` (`expectedVersion` = listedeki `annotationVersion`) ile kaldırılır.
- **Sayfa denetimi.** `add_note` ve `add_alias`, sayfayı içeren yayımlanmış bir `WikiSnapshot` gerektirir (yoksa `INDEX_NOT_READY`; sayfa yoksa `WIKI_PAGE_NOT_FOUND`). Notlar kararlı sayfa kimliğiyle anahtarlanır, bu yüzden yeniden oluşturmalardan sağ çıkar; sonradan kaybolan bir sayfa notlarını silmeden `orphan` olarak işaretler.
- **Sınırlar** (`LIMIT_EXCEEDED`): sayfa başına 50 not, çalışma alanı başına 2.000 not, sayfa başına 20 manuel alias. Manuel alias'lar `source: "manual"` taşır; yalnızca kaydedilir ve sayfada gösterilir, aranmaz ve yönlendirme üretmez. Yeniden adlandırma tespitinin yazdıkları `source: "rename"` taşır ve `causoryn_wiki_get_page` / `causoryn_wiki_get_links` için yönlendirme adayıdır ([§5.7](#57-aliaslar)); `remove_alias` yalnızca manuel alias'ları kaldırır, yeniden adlandırma alias'ını `INVALID_ARGUMENT` ile reddeder.
- **İndekslenmez, export edilmez.** Notlar `causoryn_wiki_search` içinde yer almaz ve `causoryn_export_documentation(view="wiki")` içine girmez; `causoryn_wiki_get_page` ile okunur.
- Annotations: `readOnlyHint: false`, `destructiveHint: true` (notları yerinde değiştirir ve overlay satırlarını siler), `openWorldHint: false`.
- Hatalar: `WORKSPACE_NOT_AUTHORIZED`, `PATH_DENIED` (wiki veri kökü yok), `INDEX_NOT_READY`, `WIKI_PAGE_NOT_FOUND`, `WIKI_NOTE_CONFLICT`, `INVALID_ARGUMENT`, `LIMIT_EXCEEDED`, `INTERNAL_ERROR`.

### 8.11 MCP resources

Tasarım, `causoryn://wiki/{workspaceId}/{pageId}?snapshot={wikiSnapshotId}` resource URI şablonunu ayırır. Bu uygulanmamıştır: sunucu yalnızca `tools` yeteneğini (capability) duyurur. MCP Apps veya başka etkileşimli UI yüzeyleri sağlanmaz.

## 9. Yazma izinleri ve güvenlik sınırları

### 9.1 Veri kökü kuralı

- `causoryn_wiki_build` ve `causoryn_wiki_annotate` yalnızca `SqliteWikiStore` üzerinden yapılandırılmış veri köküne yazar; hiçbirinin çalışma alanı dosyalarını yazan bir kod yolu yoktur. Build, `.causoryn/architecture.rules.yaml` policy dosyasını ve timeline için salt okunur Git geçmiş önbelleğini okur; ikisine de asla yazmaz.
- `validateDataDbPath` (`context.ts`), açık bir `wiki.dataDbPath` değerini başlangıçta fail-closed biçimde denetler: mutlak yol; null byte yok; en az bir yetkilendirilmiş kök; her kökün sözcüksel (lexical) olarak dışında; üst dizin mevcut; veritabanı dosyası ve onun `-wal`, `-shm`, `-journal` yan dosyaları dizin olmamalıdır, sarkan (dangling) symlink'ler reddedilir ve üst dizinin ve mevcut her yapıtın (artifact) gerçek yolları her kökün gerçek yolunun dışında olmalıdır (symlink ve junction kaçışları reddedilir). İhlaller sunucuyu bir konfigürasyon hatasıyla durdurur.
- `--auto-data-dir` altında bunun yerine `buildWorkspaceAutoConfig`'in dizin denetimleri uygulanır ([§2.2](#22-veri-kökü)).
- Konfigürasyonda model sağlayıcı veya API anahtarı ayarı yoktur (LLM'siz politika).

### 9.2 Salt okunur Git

`causoryn_wiki_get_versions` yalnızca `packages/graph/src/git-read.ts` içindeki paylaşılan salt okunur çalıştırıcı üzerinden `git cat-file -t <ref>` çalıştırır; `causoryn_wiki_diff` hiç Git çalıştırmaz. İkisi de `checkout`, `reset` veya `clean` çalıştırmaz. Çalıştırıcının ortam sağlamlaştırması (etkili olması için Git 2.45 veya daha yenisini gerektiren `GIT_NO_LAZY_FETCH=1` dahil) [Güvenlik Denetimi](security-pass.md) sayfasında anlatılır.

### 9.3 Çevrimdışı wiki export'u

`exportWikiOffline` (`packages/wiki/src/export.ts`) kendi kendine yeten bir wiki yazar (`index.html`, `markdown/index.md`, sayfa başına bir `.md`) ve veri kökünden ayrıdır. `causoryn_export_documentation` aracının `view: "wiki"` biçimiyle (core araç; aşağıya bakın) ve ayrıca bir kütüphane fonksiyonu olarak erişilir:

- Hedef dizinler `OutputAccessPolicy` (`output.allowedOutputDirs`) ile yetkilendirilir; reddedilen bir hedefe hiçbir dosya ve alt dizin yazılmaz.
- Her dosya `OutputAccessPolicy.publishFile` üzerinden atomik olarak yazılır: export'un hedef dizinde kendisinin oluşturduğu rastgele adlı bir geçici dosya (`flag: "wx"`; mod `0666`, umask ile daraltılır), ardından hedefin üzerine rename. Dizin, rename'e kadar yetkili ve link'siz dizin olarak kalmalıdır; yazmadan önce ve rename'den önce geçici yoldaki girdi, export'un açık descriptor'ının dosyası olmalıdır (aksi hâlde `wiki/output-path-denied`, hiçbir şey yayımlanmaz). Yalnızca o geçici dosya silinir; `<target>.tmp` gibi başka bir geçici-benzeri yoldaki mevcut bir dosya asla izlenmez, silinmez veya yeniden kullanılmaz. Dosya kümesi bir bütün olarak transaction'lı değildir: sonraki bir dosya başarısız olursa önceki dosyalar yerinde kalır.
- HTML: her dinamik değer escape edilir; CSP `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`; script, harici kaynak, CDN veya telemetri yoktur; gezinme yalnızca aynı doküman içindeki anchor'larla yapılır; kaynak yollar metin olarak gösterilir, `file://` bağlantısı yoktur; gövde metnindeki ham `http(s)://` dizgeleri etkisizleştirilir (defang).
- Markdown: tablo hücreleri ve başlıklar escape edilir; bölüm gövdelerindeki satır içi HTML ve görsel gömmeleri etkisizleştirilir. Ortak `@causoryn/domain` yardımcıları ayrıca çıplak `https://` / `www.` autolink'lerini etkisizleştirir, her `@` işaretini `&#8203;@&#8203;` olarak yazar (iki yanda sıfır genişlikli boşluk; böylece e-posta bağlantısı veya `@`-mention oluşmaz) ve `&` işaretini `\&` olarak kaçışlar.
- Dosya adları: çakışmalarda ve Windows'un ayrılmış aygıt adları (`con`, `nul`, `com1`–`com9`, `lpt1`–`lpt9`, …) için deterministik kimlik sonekleri taşıyan, temizlenmiş slug'lar; kalan çakışmalar reddedilir, asla üzerine yazılmaz.
- Anotasyonlar dışa aktarılmaz.

**`causoryn_export_documentation(view="wiki")`.** Core araç, yayımlanmış en son `WikiSnapshot`'ı bu fonksiyon ve `OutputAccessPolicy` üzerinden dışa aktarır; bu yüzden diğer her export'un kuralları geçerlidir (bildirilmemiş bir çıktı dizini `EXPORT_NOT_ALLOWED`, güvensiz yollar `PATH_DENIED`, dosyalar atomik yazılır, çalışma alanına hiçbir şey yazılmaz). `format` `html` veya `markdown` olmalıdır (ikisi de aynı dosya kümesini yazar; başka format `INVALID_ARGUMENT`); dosya adları sabittir, bu yüzden `fileName`, `options` ve `annotations` `INVALID_ARGUMENT` ile reddedilir. Yayımlanmış wiki yoksa sonuç `INDEX_NOT_READY`'dir. Yanıt ortak export alanlarını korur (`path` `index.html` yoludur, `bytes`, `atomic`) ve `view: "wiki"` ile bir `wiki` özeti ekler (`wikiSnapshotId`, `outputDir`, `fileCount` ve `relativePath`, `path`, `bytes` taşıyan `files[]`). Export asla overlay notlarını içermez: `includeManualNotesInExport` anahtarı yoktur (TŞ §16A.8 varsayılanı). Araç `core` profilindedir ve diğer her `view` için değişmemiştir.

### 9.4 Yazma izni matrisi

| Araç / akış | Yazar mı | Hedef |
|---|---|---|
| `causoryn_wiki_build` | evet (`readOnlyHint: false`) | Yalnızca wiki SQLite veri kökü (snapshot'lar, retention silmesi, yeniden adlandırma alias'ları) |
| `causoryn_wiki_annotate` | evet (`readOnlyHint: false`, `destructiveHint: true`) | Yalnızca wiki SQLite veri kökü (`wiki_annotations`, `wiki_aliases`); `list_orphans` dışındaki eylemler `userApproved: true` gerektirir (kullanıcı onayının kanıtı değil, bir onay bayrağı) |
| `causoryn_wiki_get_tree`, `causoryn_wiki_get_page`, `causoryn_wiki_search`, `causoryn_wiki_get_links` | hayır (`readOnlyHint: true`) | — |
| `causoryn_wiki_get_versions` | hayır (`readOnlyHint: true`) | — (salt okunur Git; `working-tree` Git'siz çözülür) |
| `causoryn_wiki_diff` | hayır (`readOnlyHint: true`) | — (yalnızca saklanmış snapshot'lar) |
| `action: "refresh"` ile `causoryn_status` (`full` profilinde legacy `causoryn_refresh_index`) | evet | Yalnızca graf indeksi; wiki'yi yeniden oluşturmaz |
| `causoryn_export_documentation` | evet | Yalnızca `output.allowedOutputDirs`; `view: "wiki"` çevrimdışı wiki'yi oraya yazar |
| Anotasyon oluşturma / güncelleme / silme | evet | Yalnızca `causoryn_wiki_annotate` (host-model önerisi notları); CLI komutu yok ve insan notu yazan bir akış yok |

Sekiz wiki aracından yalnızca `causoryn_wiki_build` ve `causoryn_wiki_annotate` yazar ve yalnızca harici SQLite veri köküne yazar.

## 10. Testler ve kabul kriterleri

| Alan | Kabul kriteri | Kapsayan testler |
|---|---|---|
| Hiyerarşi | TypeScript orders fixture'ı (`examples/fixture-ts-orders`) taksonomi sırasında 12 kök, modüller / endpoint'ler için alt sayfalar ve açık `no_data` / `partial` durumları üretir | `packages/wiki/test/wiki-projection.test.ts`, `packages/mcp-server/test/wiki-tools.test.ts` |
| Çift yönlü bağlantılar | Her giden bağlantı aynı snapshot'ta hedefin backlink sorgusuyla bulunur; `verified` bağlantılar kanıt taşır | `packages/wiki/test/wiki-links.test.ts`, `wiki-tools.test.ts` |
| Arama sıralaması | Tam sembol veya rota eşleşmesi (örneğin `CreateOrder`, `post /orders`) genel gövde eşleşmelerinin üstünde sıralanır; `matchedFields` ve `evidenceIds` döndürülür | `packages/wiki/test/wiki-search.test.ts`, `wiki-tools.test.ts` |
| Sürümleme | İki Git commit'inden oluşturulmuş wiki'ler arasındaki diff; eklenen sayfaları, bağlantıları, değişen bölümleri ve kapsam farklarını raporlar ve working tree'ye dokunmaz | `wiki-tools.test.ts` |
| Artımlı build | Tek bir servisi değiştirmek yalnızca etkilenen sayfaları yeniden üretir; bağımsız sayfalar `contentHash` değerlerini korur; geri dönüşler `fallbackReason` raporlar | `packages/wiki/test/wiki-incremental.test.ts`, `packages/mcp-server/test/wiki-build-incremental.test.ts` |
| Anotasyonlar | Art arda iki yeniden oluşturma anotasyon satırlarını bayt bayt bozulmadan bırakır; kaldırılan sayfalar notları veri kaybı olmadan `orphan` olarak işaretler; bayat sürümler `wiki/annotation-conflict` fırlatır | `packages/wiki/test/wiki-overlay.test.ts`, `packages/storage-sqlite/test/wiki-annotation-overlay.test.ts` |
| Not ve alias aracı | `causoryn_wiki_annotate` yalnızca veri köküne yazar, `userApproved: true` ister (onay bayrağı, kanıt değil), her notu `AI PROPOSAL` / `verified: false` host-model önerisi olarak yazar (`authorKind` girdide yok), insan notlarına dokunmaz, idempotenttir, bayat `expectedVersion`'da `WIKI_NOTE_CONFLICT` döndürür, not gövdelerini escape eder ve görünmez/yön değiştiren karakterleri reddeder, sınırları uygular, yetim notları listeler ve kaldırır; `causoryn_wiki_get_page` overlay'i döndürür | `packages/mcp-server/test/wiki-surface-tools.test.ts`, `wiki-annotate-hardening.test.ts` |
| Alias yönlendirme | silinmiş bir `pageId`, kayıtlı yeniden adlandırma alias'ı üzerinden `causoryn_wiki_get_page` / `causoryn_wiki_get_links` içinde snapshot'taki en güvenilir adaya gider; uyarı ve `aliasRedirect` taşır, heuristic'tir | `packages/mcp-server/test/wiki-alias-redirect.test.ts` |
| Dar kalıcılık ve FTS eşdeğerliği | kopyalanan sayfaların bölümleri tek SQL ifadesiyle kopyalanır, FTS dokümanları tek `indexWikiFts` çağrısıyla kurulur; satırlar (FTS dahil) full build'le özdeştir; 20 saklanan snapshot ve binlerce sayfada bütçe içindedir | `packages/mcp-server/test/wiki-persist-narrow.test.ts`, `wiki-surface-build.test.ts`, `packages/storage-sqlite/test/wiki-surface-store.test.ts` |
| Extras sertleştirme | çakışan policy kimlikleri, atlanan timeline revizyonları ve sabit `no_data` nedenleri | `packages/wiki/test/wiki-extras-hardening.test.ts`, `packages/mcp-server/test/wiki-extras-surface.test.ts` |
| Sürüm geçmişi | Retention en yeni 20 snapshot'ı tutar; saklanan herhangi iki snapshot arasında diff; silinmiş veya bilinmeyen snapshot `WIKI_REVISION_NOT_AVAILABLE`; `SCHEMA_VERSION` değişmez | `packages/storage-sqlite/test/wiki-surface-store.test.ts`, `wiki-surface-tools.test.ts` |
| Yüzey kökleri ve sayfaları | Business Flows, Onboarding, Timeline, component, symbol ve policy sayfaları sınırlı motorlardan, dürüst `no_data` ile gelir; `supportedPageKinds` adapter yeteneklerini izler; dosya düzeyindeki `IMPORTS`, dosya tam olarak bir sayfa bildiriyorsa `DEPENDS_ON` bağlantısına dönüşür, aksi hâlde sayılıp uyarılır | `packages/wiki/test/wiki-surface-projection.test.ts`, `packages/mcp-server/test/wiki-surface-build.test.ts`, `packages/mcp-server/test/wiki-link-attribution.test.ts` |
| Dar artımlı build | Artımlı build, full rebuild ile satır satır eşittir ve değişmeyen sayfaları ve bağlantıları kopyalar | `packages/mcp-server/test/wiki-surface-build.test.ts` |
| Arama filtreleri | `kinds`, `scope`, `language`, `revision`, `resolution` sıralamadan önce süzer; geçersiz değerler `INVALID_ARGUMENT`'tır (hiçbir analyzer'ın kapsamadığı bir `language` `UNSUPPORTED_LANGUAGE`'dır) | `packages/wiki/test/wiki-search-filters.test.ts`, `wiki-surface-tools.test.ts`, `wiki-search-cache.test.ts` |
| Wiki export'u | `causoryn_export_documentation(view="wiki")` çevrimdışı wiki'yi yalnızca `output.allowedOutputDirs` içine yazar ve notları asla dışa aktarmaz | `wiki-surface-tools.test.ts` |
| Belirsizlik | Çözümlenmemiş edge'ler `partial` bölümler üretir ve asla `verified` bağlantı olarak gösterilmez | `wiki-projection.test.ts`, `wiki-links.test.ts` |
| Kontrat değişiklikleri | `added` / `removed` / `modified` kayıtları ve eksik graf geri dönüşü | `packages/wiki/test/contract-changes.test.ts`, `wiki-tools.test.ts` |
| Depolama | Atomik yayım, hatada `failed`, asılı kalan `building` kilidi yok, FK ve `CHECK` kısıtları | `packages/storage-sqlite/test/wiki-store.test.ts`, `wiki-tools.test.ts` |
| Güvenlik | Çalışma alanının içindeki veya bir symlink/junction arkasındaki veri kökü sunucuyu durdurur; export HTML'i escape edilir, CSP ile kısıtlanır ve ağ isteği yapmaz | `wiki-tools.test.ts`, `packages/wiki/test/wiki-export.test.ts` |

Her wiki aracının `wiki-tools.test.ts` içinde pozitif, negatif ve kısmi sonuç durumları vardır. Güncel geçti/kaldı kanıtları için bkz. [Uygulama Durumu](implementation-status.md).

## 11. Limitler ve dürüst eksikler

**Limitler**

| Limit | Değer |
|---|---|
| `limit` (ağaç, sayfa bölümleri, arama, bağlantılar, sürümler) | varsayılan 50, en fazla 200 |
| `depth` (`causoryn_wiki_get_tree`) | 1–8 |
| `refs` (`causoryn_wiki_get_versions`) | 1–200 |
| Arama snippet'i | 12 token |
| Şablon sürümü | `1.3.0` |
| Saklanan wiki snapshot'ları | çalışma alanı başına en yeni 20 (`WIKI_SNAPSHOT_RETENTION_LIMIT`) |
| Notlar | gövde başına 4.000 karakter; sayfa başına 50; çalışma alanı başına 2.000; sayfa başına 20 manuel alias, her biri 200 karakter |
| Extras | akışlar: 20 seed / seed başına 3 / 6 hop / 60 saklanan; timeline: en fazla 8 revizyon, yalnızca önbellek; policy'ler: 100 kural; her metin en fazla 300 karakterlik tek satıra indirgenir |
| Graftan gelen sayfa türleri | `module`: en fazla 500 (en çok dosya içeren modüller); `component` ve `symbol`: her biri en fazla 300; dosya düzeyi import bağlantıları, Module katmanı olmayan bir snapshot'ta yalnızca tek bildirimli dosyalar için üretilir (katman varken Module sayfasına yükseltilir) (yelpazeleme ve bu yol için ayrı bir üst sınır yoktur) |
| Eşzamanlı build'ler | çalışma alanı ve graph snapshot başına bir `building` satırı |

**Eksikler (uygulanmamış veya kısmi)**

1. Aramanın graf yakınlığı sıralama ayağı hiç beslenmez (`skippedRankLegs` her zaman `["graphProximity"]`'dir). Arama `language` filtresi kaynak kanıtı olmayan sayfaları (taksonomi kökleri, `no_data` sayfaları) dışlar ve graph retention'ın silmiş olabileceği arka graph snapshot'ı gerektirir.
2. Yalnızca `PARENT_OF`, `DEPENDS_ON`, `CALLS` ve `IMPLEMENTS` bağlantıları üretilir; `DOCUMENTS`, `PRODUCES`, `CONSUMES`, `TESTED_BY`, `FLOWS_TO`, `RELATED_CONTRACT`, `CHANGED_IN` yalnızca şemada vardır. `tags` arama sütunu her zaman boştur. Dosya düzeyindeki `IMPORTS` edge'leri `DEPENDS_ON` bağlantısı olur: türetilmiş Module katmanıyla Module sayfasına toplanır, katmansız bir snapshot'ta ise bir dosyanın bildirimleri üzerinden çıkarılır (dosya başına en fazla 4) ve her zaman `heuristic`'tir.
3. Business Flows, Onboarding ve Timeline kökleri graf motorlarına ve geçmişe bağlıdır: `Endpoint` seed'i yoksa, bir motor hata verirse veya analiz edilebilir revizyon ikiden azsa kök nedeni belirtilerek `no_data` kalır. Düz build'ler `revisionRef: "working-tree"` kaydeder; bu yüzden timeline, farklı commit benzeri `revision` etiketleriyle yapılan build'ler (veya dolu bir geçmiş önbelleği) olana kadar `no_data` kalır; commit olmayan veya çözümlenemeyen saklanmış etiketler atlanır ve atlanan sayı raporlanır; build hiçbir commit'i kendisi analiz etmez. Policy sayfaları graf kanıt referansı taşımaz. Tests & Quality altındaki `coverage-gaps` bölümü her zaman `no_data`'dır.
4. Yeniden indekslemeden sonra otomatik wiki yeniden oluşturma yoktur (`wiki.autoBuildOnSnapshot` mevcut değildir); `causoryn_wiki_build`'i açıkça çağırın.
5. Dar artımlı kalıcılık değişmeyen sayfaları ve bağlantıları kopyalar, ancak her yeni `WikiSnapshot` için sayfa, sürüm ve ebeveyn satırlarını yine yazar; extras kaynaklı sayfalar her zaman yeniden üretilir. Graph snapshot saklama politikası yalnızca en yeni iki yayımlanmış graph snapshot'ı tutar; bu yüzden sonraki yeniden indekslemelerden sonra artımlı bir build full build'e geri döner (önceki graf artık yoktur) ve daha eski wiki çiftleri için `contractChanges` bir uyarıyla `[]` olur.
6. Wiki retention sınırı (20) kodda sabittir, yapılandırılamaz (`historicalSnapshotRetention` mevcut değildir). Silinmiş bir snapshot ile hiç üretilmemiş olan ayırt edilemez: token snapshot ya da commit kimliği gibi görünüyorsa ikisi de `WIKI_REVISION_NOT_AVAILABLE`'dır. Retention ve yeniden adlandırma alias kaydı yayımdan sonra çalışır ve best-effort'tur: hata bir build uyarısıdır, başarısız build değildir.
7. `revisionRef` varsayılan olarak `working-tree`'dir ve build'e bir `revision` etiketi verilmedikçe bir Git commit'ine bağlı değildir. `supportedPageKinds` adapter'ların framework-linker yeteneğini izler; gönderilen sekiz adapter ile her sayfa türü desteklenir, bu yüzden bugün hiçbir davranışı değiştirmez.
8. Yeniden adlandırma tespiti (`detectWikiRenames`) yalnızca kanıt dosyası gösteren sayfaları (hiç çağrı edge'i olmayan bir fonksiyonun yoktur) ve yalnızca aynı sayfa türünün belirsiz olmayan bire bir yeniden adlandırmasını eşler; geri kalan her şey kaldırılmış artı eklenmiş sayfa olarak raporlanır. Notlar aranamaz ve dışa aktarılamaz (`includeManualNotesInSearch` / `includeManualNotesInExport` seçenekleri mevcut değildir). `causoryn_wiki_annotate` yalnızca `wiki` profilindedir, `full` içinde değildir.
9. Core `causoryn_export_documentation` aracının açıklama metni `view: "wiki"`'dan söz etmez; `view` parametresinin açıklaması söz eder.
10. Bir not yazımı, host'un `userApproved: true` geçirmesini gerektirir; bu bayrağı modelin kendisi koyar ve bir insanın gerçekten onaylayıp onaylamadığının **kanıtı değildir** (sunucu bunu doğrulayamaz). Bu yüzden MCP üzerinden yazılan her not bir host-model önerisidir (`authorKind: "host_model_proposal"`, `verified: false`, `AI PROPOSAL` etiketi); çağıran yazar türünü seçemez ve `authorKind` girdiden kaldırılmıştır. İnsan yazımı bir notun, modelin süremeyeceği ayrı bir akışa (TŞ §16A.6'daki CLI veya yerel UI yolu) ihtiyacı vardır ve **bu sürüm böyle bir akış sunmaz**: insan notu yazmak şimdilik mümkün değildir (dürüst sınır; bu yetenek Done değildir). Mevcut bir insan notunu `update_note` / `remove_note` değiştirmez veya silmez.
11. Wiki sayfaları için MCP resources yayımlanmaz.
12. Uyarı, `reason` ve `summary` metinleri, hata mesajları ve üretilen Markdown etiketleri İngilizce serbest metindir; istemciler mesaj ifadelerine değil kodlara ve enum değerlerine dayanmalıdır.
13. Planlanan konfigürasyon anahtarları (`enabled`, `autoBuildOnSnapshot`, `includeManualNotesInSearch`, `includeManualNotesInExport`, `historicalSnapshotRetention`, `offlineExportDefault`) ve planlanan metrikler (`wiki_projection_duration`, `wiki_fts_update_duration`, `wiki_stale_queries`, `wiki_orphaned_notes`, …) mevcut değildir; katı konfigürasyon şeması bu anahtarları reddeder. `pagesRegenerated` ve `brokenLinks`, `causoryn_wiki_build` yanıtlarında raporlanır.
14. Yetim notlar (ait oldukları sayfa güncel snapshot'ta artık yoktur) veri kökünde dokunulmadan saklanır; `causoryn_wiki_annotate` `action: "list_orphans"` onları listeler (not kimliği, sürüm, sayfa kimliği, `orphan` bayrağı ve kısa bir gövde önizlemesi; en fazla 100 satır, gerçek toplam `orphanCount` ile ve `truncated` bayrağıyla; sıra deterministiktir) ve `remove_note` onları kaldırır. `causoryn_wiki_get_page` hâlâ yalnızca mevcut sayfaların notlarını gösterir; sayfa geri gelirse yetim not yeniden görünür.

## 12. Diğer ilgili dokümanlar

- [Dokümantasyon Merkezi](README.md) · [5 Dakikalık Hızlı Başlangıç](en/tutorial-5-minutes.md) (İngilizce)
- [MCP Araç Sözleşmeleri](tool-contracts.md) — araç profilleri, envelope, hata kodları, yazma izni özeti
- [CLI ve Konfigürasyon](cli-and-configuration.md) — `--tool-profile`, `CAUSORYN_TOOL_PROFILE`, `--auto-data-dir`, `wiki.dataDbPath`, veri dizini yerleşimi
- [Mimari Özeti](architecture.md) — paket haritası ve depolama yerleşimi
- [Güvenlik Denetimi](security-pass.md) — salt okunur Git sağlamlaştırması ve export güvenliği
- [Prompt ve Mimari Portal Rehberi](prompting-and-architecture-portals.md) — `causoryn_export_documentation`
- [Uygulama Durumu](implementation-status.md) · [English Specification](en/wiki-spec.md)
