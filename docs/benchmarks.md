# Causoryn Performans Benchmark'ları

> **Dil / Language:** **Türkçe** | [English](en/benchmarks.md) · [Dokümantasyon Merkezi](README.md)
>
> **Durum:** Causoryn 0.3.0'ı yansıtır. Bu sayfa iki ayrı benchmark'ı belgeler: sentetik 1,000 dosyalık fixture mikro-benchmark'ı (`npm run bench`, son koşum 2026-11-10) ve paketlenmiş tarball üzerinde çalışan [gerçek depo değerlendirmesi](#gerçek-depo-değerlendirmesi-scriptsbenchreal-repo-evalmjs) (`scripts/bench/real-repo-eval.mjs`); ikincisi artık CALLS kenarlarını hedefe göre ayırır ve unresolved oranını dil başına raporlar.

**Ölçüm dürüstlüğü kuralı:** Ölçülmemiş sayılar asla ölçülmüş sonuç olarak raporlanmaz. Fixture tablosundaki referans tasarım hedefleri karşılaştırma tabanıdır, ulaşılmış sonuç değildir; yalnızca fiilen koşulmuş ölçümler raporlanır. Çağrı deadline'ına takılan veya bir ortam kesintisine uğrayan satır, sayı yerine `not measured (<reason>)` olarak kaydedilir. Başkasının ölçtüğü değerler kaynaklarıyla etiketlenir.

## Güncel Çalışma Zamanı ve Ölçeklenebilirlik Mimarisi

Aşağıdaki fixture tablosu, 10 Kasım 2026 tarihli sentetik 1,000 dosyalık TypeScript fixture benchmark'ını korur. Sıcak gecikmeyi, event loop yanıt verebilirliğini, bellek yükünü ve artımlı yeniden derlemeleri hedefleyen sonraki çalışma zamanı değişiklikleri şunlardır:

- **Sıcak başlangıçta metadata okuma ve akış halinde SHA-256 hash'leme:** `getLatestSnapshotMeta`, başlangıçta grafların tamamının belleğe yüklenmesini önler; `computeStreamingSnapshotId` düğümleri, kenarları ve kanıtları dev, tek parça JSON dizgileri ayırmadan tek bir akış geçişinde hash'ler; `MAX_PUBLISHED_CACHE_ENTRIES = 1` sıcak RSS'i sınırlar; `pruneOldSnapshots` yayımlanmış son 2 snapshot'ı tutar ve yetim `symbol_fts` satırlarını siler.
- **Bloklamayan `worker_threads` WAL indeksleme:** Tam ve artımlı analiz, MCP event loop'unun dışında, `dist/index-worker.mjs` içinde SQLite WAL (`PRAGMA busy_timeout=5000`) üzerinde çalışır; `notifications/progress` akışı yayımlarken eşzamanlı sorguları mevcut snapshot'lardan yanıtlar.
- **Erken kesmeli (early cutoff) dosya başına artımlı indeksleme (`file_facts`):** Değişmeyen dosyalar önbelleğe alınmış SQLite `file_facts` kayıtlarını yeniden kullanır; `public_interface_hash` değerini koruyan yalnızca yorum/biçimlendirme/gövde düzenlemeleri ters bağımlıları atlar (erken kesme) ve önceki TypeScript `oldProgram`'ı yeniden kullanır.
- **Bloklamayan envanter ve sıfır-RegExp eşleme:** `collectInventoryAsync` her 64 girdide bir kontrolü bırakır ve `ignore-matcher.ts` sıfır `RegExp` geri izlemesiyle doğrusal/polinom zamanda çalışır.

Fixture tablosunda bu sonraki değişiklikler için süre raporlanmaz; tablo yalnızca 2026-11-10'da fiilen koşulmuş ölçümü kaydeder. Süreç bütününe ait sayıların (el sıkışma, soğuk indeks, event loop takılması, RSS, SQLite boyutu) paketlenmiş tarball'a karşı ölçüldüğü yer, aşağıdaki gerçek depo değerlendirmesidir.

## Sentetik 1,000 Dosyalık Fixture Benchmark'ı

### Ölçüm Yöntemi

- **Fixture:** Deterministik sentetik TypeScript workspace, 1,000 dosya (`tests/bench-release/fixture.ts`; aynı `fileCount` bayt düzeyinde aynı içeriği üretir; sha256: `2b14c5ab89f5f1c2059f3152d5da6156d726d9d498343acd2fbf2aea64e8d958`).
- **Ölçüm katmanı:** MCP protokol katmanı (`@modelcontextprotocol/client` `InMemoryTransport` üzerinden `client.callTool`), süre `process.hrtime.bigint()` ile ölçülür; 1 ölçülmeyen ısınma çağrısı + medyanı raporlanan N=3 ölçülen koşum (çağrı başına deadline: `30000 ms`). Deadline aşımı veya istisna satırı `not measured` olarak işaretler.
- **Referans hedefler:** tablodaki hedefler (1,000 dosyalık bir TypeScript fixture üzerinde sıcak workspace özeti < 1 sn, küçük graf komşuluğu < 500 ms, 200 düğümle sınırlı harita < 2 sn) orijinal tasarım dokümanındaki tasarım hedefleridir, sonuç değildir.
- **Soğuk indeks (bilgi amaçlı):** `16370.3 ms` (1,000 dosya); soğuk indeksleme için sabit bir duvar saati SLA'sı vaat edilmez. Snapshot durumu `ready`, `0` ayrıştırma tanısı (tanısız fixture).
- **Ortam:** Node.js `v24.16.0`, `win32 10.0.26300 x64`, Intel Core i7-10750H @ 2.60 GHz, 32 GB RAM.
- **Yeniden üretim:** `CAUSORYN_BENCH_WRITE_DOCS=1 npm run bench` (`vitest.bench.config.ts`). Varsayılan `npm test` koşumu, duvar saati ölçümleri paralel süit yükü altında kararsızlaşmasın diye `tests/bench-release/**`'ı dışlar ve varsayılan koşum depoya hiçbir zaman yazmaz.

### Sonuçlar — Koşum 2026-11-10T19:29:35.301Z

| Ölçüm | Araç çağrısı | Referans tasarım hedefi | Koşumlar (ms, N=3) | Medyan (ms) | Değerlendirme |
|---|---|---|---|---|---|
| `workspace_summary_warm` | `causoryn_workspace_summary` `{}` | < 1000 ms | 11.9 / 11.0 / 11.8 | 11.8 | hedef içinde (< 1000 ms) |
| `graph_neighborhood_small` | `causoryn_get_symbol_context` `{ symbolId: <first class>, depth: 1 }` | < 500 ms | 13.0 / 14.9 / 12.3 | 13.0 | hedef içinde (< 500 ms) |
| `map_system_200` | `causoryn_map_system` `{ level: "L2", maxNodes: 200 }` | < 2000 ms | 20.5 / 10.7 / 9.3 | 10.7 | hedef içinde (< 2000 ms) |

`causoryn_workspace_summary`, koşum sırasındaki araç adıydı; 0.3.0'da varsayılan `core` profili aynı veriyi `causoryn_status` (`action: "inspect"`) üzerinden sunar ve legacy ad `full` profilinde kullanılabilir kalır.

### Notlar

- Ölçümler MCP protokol işlemenin tamamını içerir: Zod girdi doğrulaması, motor sorgusunun yürütülmesi ve yapılandırılmış envelope serileştirmesi.
- Tek tek örnekler host yüküne göre değişir; karşılaştırma için **Medyan (ms)** sütununu kullanın. Süre, ölçüm ortamına bağlıdır.
- Fixture SHA-256 özeti `tests/release-docs.test.ts` içinde `buildFixtureModel(1000).hash` ile çapraz pinlenmiştir; böylece belgelenen hash sessizce kayamaz.

## Gerçek depo değerlendirmesi (scripts/bench/real-repo-eval.mjs)

[`scripts/bench/real-repo-eval.mjs`](../scripts/bench/real-repo-eval.mjs), paketi tam olarak kullanıcıların aldığı biçimiyle değerlendirir. Yerel `packages/causoryn/dist/` dizinini hiçbir zaman doğrudan okumaz:

1. `packages/causoryn` üzerinde `npm pack --pack-destination <tmp>` çalıştırır (veya `--tarball <path>` alır), tarball'ı yeni bir geçici dizine açar ve tarball SHA-256'sını ve `dist/mcp-server.mjs` SHA-256'sını rapora kaydeder.
2. Açılmış `scripts/causoryn.mjs mcp --allow-cwd --auto-data-dir --data-dir <tmp>` sürecini başlatır ve bir MCP host'u gibi stdio üzerinde JSON-RPC 2.0 ile onunla konuşur.
3. Yalnızca Node.js yerleşiklerini kullanır, her alt süreç için `shell: false` kullanır, analiz edilen depoyu salt okunur kabul eder, fixture'ları yalnızca geçici dizinlere yazar ve her geçici dizini bir `finally` bloğunda siler.

### Neleri ölçer

**Bölüm 1 — kendi deposu** (Causoryn monorepo'su veya `--repo <path>`):

- Soğuk `initialize` el sıkışması, `tools/list` araç sayısı ve serileştirilmiş boyutu.
- Soğuk tam indeksin duvar saati süresi, sunucu sürecinin tepe RSS değeri ve en kötü ana iş parçacığı event loop takılması; bu sonuncusu, arka plan indekslemesi çalışırken her 250 ms'de bir `causoryn_status` çağrılarak ölçülür.
- Envelope `coverage` içinden genel unresolved kenar oranı (`unresolvedEdges / totalEdges`, tüm kenar türleri) ve dil başına `coverage.byLanguage` tablosu.
- **CALLS kenar dağılımı ve dil başına unresolved oranı** (bkz. [aşağıda](#calls-kenar-dağılımı-ve-dil-başına-unresolved-oranı)).
- Hâlâ `UnknownExternal`'da sonlanan workspace içi importlar (workspace paket kapsamları ve göreli belirteçler).
- Kod konumlandırma kontrolü: "Where are MCP tools registered?" sorusu için `causoryn_get_agent_context` içinde `packages/mcp-server/src/server.ts` dosyasının sırası.
- `causoryn_find_symbols("createCausorynMcpServer")`, `AMBIGUOUS_SYMBOL` olmadan gerçek fonksiyonu döner.
- `server.ts` üzerinde `causoryn_preflight_change`, etki adayı olarak hiçbir `Workspace` düğümü döndürmez.
- Retention GC sonrasında SQLite veritabanı boyutu ve aynı veri dizinine karşı sıcak yeniden başlatma el sıkışması.

**Bölüm 2 — karşılaştırmalı (head-to-head) demo** (`examples/fixture-ts-orders`, geçici bir dizine kopyalanır ve tek kullanımlık bir git deposuna commit edilir): `OrderRepository` / `.save(` için sabit dizgeli bir arama çok adımlı rota ve test dosyalarını kaçırırken, `OrderRepository.save` üzerinde `causoryn_preflight_change` doğrulanmış çağıranlar `OrdersService.create` ve `createOrdersRoute`'u, rota testini doğrulanmış bir etki olarak ve bir çağrı noktası test planı adayını döndürmelidir; varsayılan `causoryn_verify_change`, `not_requested` kontratlarla ve güven uyarısı olmadan `no_findings` kararını raporlamalıdır.

**Bölüm 3 — çok dilli çağrı grafı dürüstlük fixture'ları** (adını Judge çağrı grafı sağlamlık çalışmasından, ISSTA 2019, alır):

- TypeScript workspace monorepo'su: sıfır unresolved kenar, doğrulanmış `INHERITS` / `IMPLEMENTS` ve `PaymentGateway`'den `StripeGateway`'e sınıf hiyerarşisi (CHA) etkisi.
- Go: aynı paket içi çok dosyalı çağrı doğrulanır, `go.mod` üzerinden paketler arası çağrı doğrulanır ve iki `package main` dizini arasında yanlış kenar oluşmaz.
- Rust: iki segmentli yol çağrısı `heuristic` kalır, aynı dosya içi çağrı `verified` olur.

Araç zinciri `PATH` üzerinde değilse veya worker `L0` düzeyine düşerse bir Go veya Rust fixture'ı `SKIPPED` olarak raporlanır (ve kapıyı başarısız kılmaz); rapor hangisi olduğunu belirtir.

### Nasıl çalıştırılır

```bash
# packages/causoryn'i paketle ve üç bölümün tamamını çalıştır
node scripts/bench/real-repo-eval.mjs

# Mevcut bir tarball'ı değerlendir ve tam JSON raporunu sakla
node scripts/bench/real-repo-eval.mjs --tarball path/to/causoryn-0.3.0.tgz --json out/eval.json

# Yalnızca kendi deposu bölümü, daha uzun indeksleme zaman aşımıyla
node scripts/bench/real-repo-eval.mjs --skip-head-to-head --skip-judge --timeout-ms 600000
```

| Seçenek | Anlamı |
|---|---|
| `--tarball <path>` | `npm pack` çalıştırmak yerine mevcut bir `causoryn-*.tgz` dosyasını değerlendirir |
| `--repo <path>` | Kendi deposu bölümünün hedef kökü (varsayılan: monorepo kökü) |
| `--json <outPath>` | Tam yapılandırılmış raporu JSON olarak yazar |
| `--timeout-ms <ms>` | Workspace başına indeksleme zaman aşımı (varsayılan `300000`, en az `5000`) |
| `--skip-self-repo` / `--skip-head-to-head` / `--skip-judge` | Bölüm 1 / 2 / 3'ü atlar |

Gereksinimler: Node.js >= 24 ve `PATH` üzerinde `git` (Bölüm 2); `go` ve `cargo` isteğe bağlıdır (Bölüm 3). Markdown raporu stdout'a, ilerleme satırları stderr'e gider; genel kapı başarısız olduğunda çıkış kodu `1` olur. Windows'ta `tar`'ın Windows `tar.exe`'ye çözümlenmesi için betiği PowerShell'den veya `cmd`'den çalıştırın; Git Bash ile gelen GNU `tar`, arşiv yolundaki `C:` ifadesini uzak bir host olarak yorumlar.

### SLO kapıları

Aşağıdakilerden herhangi biri başarısız olursa genel kapı başarısız olur (eşikler betikteki `SLO` sabitinden gelir):

| Kontrol | Geçme koşulu |
|---|---|
| `tools/list` araç sayısı (varsayılan `core` profili) | tam olarak `11` |
| `tools/list` serileştirilmiş boyutu | <= 15,000 karakter |
| Soğuk indeks sırasında azami event loop takılması | < 500 ms |
| Genel unresolved kenar yüzdesi (tüm kenar türleri) | < %10.0 |
| `causoryn_get_agent_context` içinde `server.ts` sırası | <= #3 |
| `find_symbols("createCausorynMcpServer")` | `AMBIGUOUS_SYMBOL` yok, gerçek fonksiyon mevcut |
| `preflight_change(server.ts)` | 0 `Workspace` düğümü |
| Sıcak yeniden başlatma el sıkışması | < 1,000 ms |
| Bölüm 2 karşılaştırmalı demo | tüm kontroller geçer |
| Bölüm 3 fixture'ları | `PASS` veya `SKIPPED` |

Soğuk el sıkışma, soğuk indeks süresi, tepe RSS, SQLite boyutu, workspace içi unresolved importlar ve CALLS dağılımı bilgi amaçlıdır ve kapıyı hiçbir zaman değiştirmez.

### CALLS kenar dağılımı ve dil başına unresolved oranı

Genel unresolved kenar yüzdesi her `verified` veya `heuristic` kenarı çözümlenmiş sayar; bu yüzden bir iyileşmenin nereden geldiğini göstermez. Özellikle TypeScript analizörü (`adapters/typescript/src/analyzer.ts`), TypeScript checker çağrılan fonksiyonu analiz edilen dosyaların dışındaki bir bildirime (örneğin bir test framework doğrulamasına veya bir standart kütüphane metoduna) çözümlediğinde **bir `UnknownExternal` düğümüne `verified` CALLS kenarı** üretir. Böyle bir kenar, bir kütüphaneye, çalışma zamanına veya test framework'üne yapılan doğru etiketlenmiş bir çağrıdır; bir proje sembolüne çözümlenmiş bir çağrı değildir. Hiç çözümlenemeyen bir çağrı hedefi, bir `UnknownExternal` düğümüne `unresolved` CALLS kenarı olur. Checker'ın düğüm olarak modellenmeyen yerel hedeflere (callback parametreleri, closure'lar, nesne literal'leri, hemen çağrılan fonksiyonlar) çözümlediği çağrılar kenar üretmez; dolayısıyla iki sayımın hiçbirine girmez.

Bunu görünür kılmak için Bölüm 1 artık soğuk sunucu süreci çıktıktan sonra benchmark'ın geçici veri dizinindeki Causoryn'in kendi `graph.sqlite` dosyasını okur. Veritabanı, açılmış tarball'ın içinde paketlenen `better-sqlite3` sürücüsüyle salt okunur (`readonly: true, fileMustExist: true`) açılır; bu yüzden betik hiçbir bağımlılık eklemez. Okuma kısa ömürlü bir alt süreçte ([`scripts/bench/read-edge-breakdown.mjs`](../scripts/bench/read-edge-breakdown.mjs)) yapılır, çünkü Windows yüklenmiş bir native addon'u süreci çıkana kadar kilitli tutar ve bu, geçici dizinin silinmesini engellerdi. Yalnızca **yayımlanmış en son snapshot** sayılır (motorun workspace özetiyle aynı sıralama) ve bu, `causoryn_status`'un raporladığı snapshot kimliği olmalıdır; aksi hâlde dağılım, nedeniyle birlikte ölçülmedi olarak raporlanır.

CALLS kenarları dört kovaya ayrılır (sayılar ve tüm CALLS kenarlarının yüzdesi):

| Kova | Tanım |
|---|---|
| `verifiedInternal` | `resolution = verified`, hedef düğüm bir proje sembolüdür (`UnknownExternal` dışındaki herhangi bir tür) |
| `verifiedExternal` | `resolution = verified`, hedef düğüm türü `UnknownExternal`'dır (kütüphane / çalışma zamanı / test framework çağrısı) |
| `heuristic` | `resolution = heuristic` |
| `unresolved` | `resolution = unresolved` |

**Dil başına unresolved oranı**, sayılarla birlikte `unresolved kenarlar / o dile atfedilen tüm kenarlar` biçimindedir. Bir kenar kaynak düğümünün diline, o yoksa hedef düğümünün diline atfedilir; `Workspace --CONTAINS-->` kenarları ve dili olmayan düğümler arasındaki kenarlar "(no language)" olarak listelenir. Bu, motorun `coverage.byLanguage` için kullandığı kuralın aynısıdır ve betik veritabanı sayımlarını aynı snapshot'ın MCP `coverage` değeriyle çapraz kontrol eder (`consistencyWithMcpCoverage`). Markdown raporu her iki tabloyu "CALLS Edge Resolution Breakdown" ve "Unresolved Edge Ratio by Language" başlıkları altında, `verifiedExternal` çağrılarının çözümlenmiş iç kenarlar olmadığını belirten bir notun yanında yazdırır.

Yeni JSON alanları (`--json` ile yazılır; başlık değerleri `selfRepo.unresolvedEdgePct` ve `selfRepo.slos` değişmez):

```text
selfRepo.edgeBreakdown = {
  available: true,
  source, databaseFile, workspaceId, snapshotId, snapshotState,
  totalEdges, unresolvedEdges, unresolvedPct,
  calls: { total, verifiedInternal, verifiedExternal, heuristic, unresolved,
           pct: { verifiedInternal, verifiedExternal, heuristic, unresolved } },
  byLanguage: { <language>: { totalEdges, verifiedEdges, heuristicEdges, unresolvedEdges,
                              unresolvedPct, calls: { ...same shape as calls } } },
  unattributed: { totalEdges, unresolvedEdges },
  consistencyWithMcpCoverage: { compared, totalsMatch, mismatchedLanguages }
}
// veya ölçülemediğinde:
selfRepo.edgeBreakdown = { available: false, reason }
```

Yüzdeler iki ondalık basamağa yuvarlanır ve payda 0 olduğunda `null` olur. Sayım mantığı [`scripts/bench/calls-breakdown.mjs`](../scripts/bench/calls-breakdown.mjs) içindedir ve motorun kendi dil başına toplulaştırmasıyla eşitlik dahil, gerçek şemalı bir SQLite veritabanına karşı [`tests/bench-calls-breakdown.test.ts`](../tests/bench-calls-breakdown.test.ts) içinde birim testine tabidir.

### Bağımsız doğrulama değerleri (2026-11-24, paketlenmiş tarball)

Bu alt bölümdeki değerler, **2026-11-24'te paketlenmiş tarball üzerinde yapılan bağımsız bir doğrulama koşumundan** gelir ve v0.2.4 üzerindeki aynı ölçümle karşılaştırılmıştır. Bu değerler CI tarafından veya bu depoda kaydedilmiş bir koşum tarafından üretilmemiştir; başlık değerinin bağlamı içinde okunabilmesi için raporlandığı haliyle aktarılmıştır.

- Genel unresolved kenar oranı (tüm kenar türleri): betikte kayıtlı v0.2.4 tabanındaki (`V024_BASELINE`) %33.5'e karşı **%1.92 (761 / 39,578 kenar)**. Sayı doğrudur, ancak değişimin büyük kısmı dış çağrıların nasıl etiketlendiğindedir.
- CALLS kenarları, v0.2.4 → 2026-11-24 doğrulaması:

| CALLS kovası | v0.2.4 | 2026-11-24 doğrulaması |
|---|---|---|
| `unresolved` | 12,629 | 745 |
| `verifiedExternal` (verified, hedef `UnknownExternal`) | 8,200 | 16,434 |
| `verifiedInternal` (verified, hedef bir proje sembolü) | 6,999 | 9,756 |

- Bu raporlanan değerler üzerinde aritmetik: unresolved CALLS 11,884 azaldı; `verifiedExternal` 8,234 arttı (bu azalmanın yaklaşık %70'i) ve `verifiedInternal` 2,757 arttı (yaklaşık %23). Doğrulama `heuristic` CALLS sayılarını raporlamadığı için kalan kısım burada bir kovaya atfedilmez.
- En büyük `verifiedExternal` hedefleri `globalExpect` (1,866 kenar), `JestAssertion.toBe` (1,551) ve `Array.push` gibi kütüphane ve test çağrılarıydı.
- Dil başına unresolved oranı (tüm kenar türleri): Rust %63 (243 / 384), Python %51, C# %33, Go %18. Sayılar yalnızca Rust için raporlandı. Doğrulamaya göre TypeScript dışındaki analizörler v0.2.4'e göre çok az değişti; kendi deposu çoğunlukla TypeScript olduğu için genel değere TypeScript kenarları hâkimdir.

`node scripts/bench/real-repo-eval.mjs --json <out>` yeniden çalıştırıldığında, test edilen tarball için bu dağılımlar (`selfRepo.edgeBreakdown`) üretilir.

## Java, Kotlin ve PHP çözümleyicisi (tree-sitter worker)

Bu bölüm 2026-12-06'da Windows 11 x64 üzerinde, Node 24.16 ile ve üretilmiş sentetik kaynakla ölçülmüş değerleri kaydeder. Linux ve macOS süreleri ölçülmemiştir (`NOT RUN`); Apple Silicon koşusu da yapılmamıştır. Süreler koşular arasında yaklaşık %50 oynar (üç koşuluk aralıklar aşağıda verilmiştir); en yüksek bellek ise kararlıdır.

| Ölçüm | Java | Kotlin | PHP |
|---|---|---|---|
| Kaynakta 1 MB üretilmiş dosya: en yüksek bellek (tüm süreç, worker bayraklarıyla) | 154 MiB | 175 MiB | 128 MiB |
| Yalnızca ayrıştırma çağrısı, 1 MB (ham, bayraksız): en yüksek bellek | 97-98 MiB | 583 MiB (`--liftoff-only` ile 116 MiB) | 112-113 MiB |
| 1 MB ayrıştırma süresi (3 koşu) | 355-480 ms | 505-590 ms | 390-800 ms |
| Küçük dosya: ilk ayrıştırma / sıcak medyan | 6,5-8,8 ms / 0,8-0,9 ms | 11,9-12,1 ms / 0,9-1,0 ms | 9,6-11,3 ms / 1,1-1,2 ms |
| Süreç başlangıcından ilk sonuca (5 koşu medyanı) | 179-191 ms | 496-690 ms | 169-254 ms |
| 20 MB PHP kaynağı: en yüksek bellek | | | yaklaşık 507 MiB |

- **Linux, konteynerde ölçüldü (CI'da değil):** geliştirme makinesinde bir `node:24` konteyneri (Node 24.23.0, 4 CPU); her değer beş koşu, tüm sürecin en yüksek yerleşik belleği (`VmHWM`) ve aynı 1 MB girdilerin duvar süresi. Bellek değişikliğinden önce / sonra: Java 216-221 / 156-161 MiB (1,4-1,5 s / 1,5-1,7 s), Kotlin 282-288 / 176-177 MiB (2,5-2,7 s / 2,8-3,1 s), PHP 220-228 / 142-149 MiB (1,5-1,6 s / 1,6-1,7 s); aynı anda bir Kotlin ve bir PHP isteği toplam 525-534 / 382-396 MiB (test sınırı 450 MiB); on dosyada 20 MB (tek koşu, yanıt 40 MB bütçede kesilir): Java 782 / 525 MiB, Kotlin 808 / 534 MiB, PHP 760 / 535 MiB; 5.000 küçük dosyada 231-254 / 135-139 MiB. Her yanıt önce ve sonra bayt düzeyinde aynıdır. macOS yalnızca CI'da ölçülür.
- **Kotlin ve `--liftoff-only`:** Kotlin gramerindeki çok büyük üretilmiş sözcük çözümleyicisini V8'in TurboFan derleyicisi derlerken bellek, dosya boyutundan bağımsız olarak yaklaşık 580 MiB'a çıkar (100 KB'lık dosyada bile). Kotlin çocuk süreci bu yüzden `--liftoff-only` ile başlatılır: ayrıştırma belleği 583 MiB'tan 116 MiB'a düşer, kısa bir Kotlin koşusunun çıkış süresi 1,5-1,9 s'den 0,63-0,76 s'ye iner; bedel, 1 MB'ta yaklaşık 1,5 kat ayrıştırma süresidir (başa baş noktası istek başına yaklaşık 3,5 MB Kotlin kaynağıdır). Bayrak komut satırında olmalıdır; süreç içinden `v8.setFlagsFromString` ile ayarlamak bellek zirvesini düşürmez. Java ve PHP bayraksız yaklaşık 100 MiB'ta kalır ve bayrakla 1,7 kat yavaşlar; bu yüzden yalnızca Kotlin bayrağı alır.
- **Yanıt boyutu:** worker yanıtı kaynak boyutunun yaklaşık 26-27 katıdır; workspace'teki her Kotlin dosyasını taşıyan tek bir istekte toplam yaklaşık 1,5 MB Kotlin kaynağı `RESPONSE_TRUNCATED` sınırına ulaşır (bkz. [Dil Analizörleri](language-analyzers.md)).
- **Paket maliyeti (`9e1e0de` commit'inde, paketlenmiş tarball'ın bir dal build'inden 2026-12-07'de ölçüldü; sürüm kapısı ölçümü henüz yapılmadı):** worker'ın eklediği dosyalar (`dist/tree-sitter-worker.mjs` ve `dist/tree-sitter/` altındaki dört wasm dosyası) 5.538.429 bayttır, gzip'li 627.721 (worker bundle'ı 412.515 bayt, gzip -9 ile 92.632); wasm dosyalarının gzip -9 boyutları: çekirdek 83.337, Java 49.771, Kotlin 295.551, PHP 106.430 bayt. Tarball paketlenmiş 18.730.370, açılmış 64.687.338 bayttır; `causoryn@0.5.3` için bu değerler 17.695.539 ve 57.577.580'dir (+1.034.831 bayt, paketlenmişte yaklaşık +%5,8; +7.109.758 bayt, açılmışta yaklaşık +%12,3); büyümenin worker olmayan kısmı 0.5.3'ten beri sunucu bundle'larından gelir. `dependencies` `{}` kalır.
- **Zaman koruması:** süre bütçesi kaynak boyutuna göredir (`5.000 ms + bayt / 64`); aşılırsa dosya `PARSE_TIME_EXCEEDED` taşır. İstek süresi `max(30 s, 20 s + bayt / 64 KiB/s)`, istek son tarihi `max(T/2, T - max(5 s, T'nin %20'si))` ve adım bütçesi `10.000 + bayt / 16` olarak hesaplanır. Süreler makineye bağlı olduğundan, bir süre koruması devreye girerse çıktı aynı girdi için bayt düzeyinde aynı olmayabilir; etkilenen dosyalar bu durumu tanı kaydıyla bildirir. Ana süreç worker'ı istek süresinde öldürürse dilin tamamı "worker kullanılamıyor" uyarısıyla ve dosya başına tanı kaydı olmadan `L0`'a düşer.

## İlgili sayfalar

- [Mimari Genel Bakış](architecture.md) · [Host Uyumluluk Matrisi](compatibility-matrix.md)
- [Güvenlik Denetimi](security-pass.md) · [Uygulama Durumu](implementation-status.md)
- [Dil Analizörleri](language-analyzers.md) — dil başına `verified` / `heuristic` / `unresolved` koşulları · [Araç Sözleşmeleri](tool-contracts.md) — envelope `coverage` ve `coverage.byLanguage`
