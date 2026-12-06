# Teknik Backlog — Faz Sıralaması ve Açık `1.0.0` Kapıları

> **Dil / Language:** **Türkçe** | [English](en/BACKLOG.md) · [Dokümantasyon Merkezi](README.md)

> **Durum:** Causoryn 0.5.3'ü yansıtır (11 araçlık varsayılan `core` araç profili). `1.0.0` ilan edilmemiştir.

Bu sayfa; özgün teslim fazlarının bağımlılık sırasını, o plandan sonra teslim edilenleri, kapanış koşullarıyla birlikte açık `1.0.0` sürüm kapılarını ve 1.0 sonrası adayları kaydeder. Her durumun kanıtı [Uygulama Durumu](implementation-status.md) belgesindedir; sürüm notları [CHANGELOG.md](../CHANGELOG.md) içindedir. Çalışmayan hiçbir şey `Done` olarak işaretlenmez.

## 1. Teslim Fazları ve Güncel Durum

| Sıra | Faz | Issue | Bağlı olduğu | Ana bileşenler | Kabul kapısı | Durum |
|---|---|---|---|---|---|---|
| 0 | **Temel (Foundation)** | *(doğrudan teslim edildi)* | — | `packages/domain`, `packages/workspace`, `packages/indexing`, `packages/graph`, `packages/storage-sqlite`, `packages/mcp-server`, `adapters/typescript` | Gerçek araç çağrıları, fixture golden dosyaları, güvenlik testleri | **Done** (11/11, PR #7) |
| 1 | **Derin eşleme (Deep mapping)** | [#1](https://github.com/MrBekoX/Causoryn/issues/1) | Temel (sert) | `native/roslyn-worker/`, `adapters/csharp-roslyn/`, `packages/indexing`, `packages/graph`, `packages/mcp-server` | C# + TypeScript sınır ötesi (cross-boundary) kanıt zinciri | **7/8 Done · Live Architecture watcher Partial** (dosya bazlı yeniden kullanım 0.3.0'da `file_facts` ile geldi; watcher hâlâ bir MCP yüzeyi değil) |
| 2 | **Mimari zekâ (Architecture intelligence)** | [#2](https://github.com/MrBekoX/Causoryn/issues/2) | Temel + Derin eşleme (sert); Living Wiki ve sözleşmeler (yumuşak, temiz biçimde degrade olur) | `packages/graph`, `packages/mcp-server`, `packages/workspace` (`OutputAccessPolicy`) | Gerçek fixture'lar üzerinde mimari ve değişiklik zekâsı özellikleri | **Done** (PR #9) |
| 3 | **Living Wiki** | [#3](https://github.com/MrBekoX/Causoryn/issues/3) | Temel (sert); Derin eşleme (önerilen sıra, sert değil) | `packages/wiki`, `packages/storage-sqlite`, `packages/mcp-server` | 7 wiki aracı canlı test edildi; manuel notlar iki yeniden indekslemeden sağ çıkar | **Done** (8/8, PR #10) |
| 4 | **Sözleşmeler, preflight ve iş akışı** | [#4](https://github.com/MrBekoX/Causoryn/issues/4) | Temel + Derin eşleme + Mimari zekâ (sert); Living Wiki (yumuşak) | `packages/contracts`, `packages/preflight`, `packages/indexing`, `packages/mcp-server` | Sözleşme/drift fixture'ları ve yalnızca aday üreten (candidate-only) preflight | **Done** (PR #11) |
| 5 | **Ajan değişiklik koruması (Agent change guard)** | [#5](https://github.com/MrBekoX/Causoryn/issues/5) | Yukarıdakilerin tümü; preflight manifestine (`preflightId`) **sert** bağımlılık; Living Wiki (yumuşak) | `packages/verification`, `apps/visualizer`, `packages/mcp-server` | Bayt düzeyinde deterministik `verify_change`; testlerin koştuğunu asla iddia etmez | **Done** (PR #12) |
| 6 | **Cross-host sürüm (Cross-host release)** | [#6](https://github.com/MrBekoX/Causoryn/issues/6) | Önceki tüm fazlar (kapı: tüm modüller ve Living Wiki Done) | `packages/mcp-server` (esbuild bundle), `integrations/*`, `docs/` | Sürüm güvenlik ve benchmark matrisi, changelog, sürüm kararı | **Done** (PR #13 → `v0.1.0` snapshot `4c9c188`; Antigravity `agy` CLI `NOT RUN`) |

## 2. Bağımlılık Grafiği ve Sıralama Gerekçesi

```text
Temel (Foundation)
└─► Derin eşleme (#1)                       ← yalnızca Temel'e sert bağımlı
    └─► Mimari zekâ (#2)                    ← Temel + Derin eşleme; etki analizi preflight'ı besler
        └─► Living Wiki (#3)                ← yalnızca Temel'e sert bağımlı; dikey dilimden sonra sıralandı
            └─► Sözleşmeler ve preflight (#4)  ← rota kenarları + etki analizi; iç sıra: keşif → uyumluluk → drift → iş akışı → test planı → preflight manifesti
                └─► Ajan değişiklik koruması (#5) ← preflight kimliği SERT bağımlılıktır
                    └─► Cross-host sürüm (#6)     ← önceki tüm fazlar
```

Sert bağımlılık omurgası: **Temel → Derin eşleme → Mimari zekâ → Sözleşmeler ve preflight → Ajan değişiklik koruması → Cross-host sürüm**. Living Wiki kesin olarak yalnızca Temel'e bağlıdır.

1. **Önce Temel:** her faz `GraphSnapshot`, `WorkspaceAccessPolicy` ve MCP stdio envelope'u üzerine kurulur.
2. **İkinci olarak Derin eşleme:** Roslyn (C#) ve framework `Endpoint` kenarları olmadan sözleşme keşfi ile iş akışı izlemenin rota çapası yoktur ve etki analizi API sınırlarını kaçırır.
3. **Üçüncü olarak Mimari zekâ:** Architecture Guard, diff/timeline, ajan bağlamı, onboarding ve deterministik dışa aktarımlar grafın üzerinde değer üretir; etki analizi de preflight manifestini besler.
4. **Dördüncü olarak Living Wiki:** projeksiyon yalnızca `GraphSnapshot` ve SQLite gerektirir; derin eşlemeden sonraya konması önce dikey dilim önceliğini yansıtır (iptal değil, erteleme).
5. **Beşinci olarak Sözleşmeler ve preflight:** preflight manifesti etki adaylarını, sözleşme denetimlerini ve bir test planı kimliğini birleştirir.
6. **Altıncı olarak Ajan değişiklik koruması:** `causoryn_verify_change` bir `preflightId` gerektirir; yalnızca `causoryn_get_evidence` kanıt zinciri zenginleştirmesi bağımsız ilerleyebilirdi.
7. **En son Cross-host sürüm:** sürüm etiketlemesi dürüstlük politikasını izler — host veya sadakat kapıları açıkken `1.0.0` ilan edilmez (karar önce bir `0.1.0` kamuya açık snapshot, sonra `0.2.0`, şimdi `0.3.0` oldu).

## 3. Özgün Plandan Sonra Teslim Edilenler

| Teslim | Kapsam | Durum |
|---|---|---|
| **Çok dilli derin analiz** (PR #14) | `native/python-worker` (stdlib `ast`), `native/go-worker` (stdlib `go/parser`), `native/rust-worker` (`syn`), `adapters/{python,go,rust}`, birleşik 5 dilli `INDEXED_ADAPTERS` | **Done** |
| **Harici denetim kapanışı** | 5 dilde `ROUTES_TO` çözümleme doğruluğu; Antigravity `$schema`'sız `plugin.json`, `mcp_config.json`, `scripts/mcp-server.mjs` sahnelemesi; yapılandırılmış MCP araç anotasyonları (`readOnlyHint`); `scripts/secret-scan.mjs` | **Done** |
| **Pre-1.0 mühendislik iyileştirmeleri** | İsteğe bağlı kalıcı SQLite deposu (`storage.dataDbPath`) + `symbol_fts` ajan bağlamı ayağı; incremental `refresh_index`; TypeScript BDD `Test` / `TESTS` çıkarımı; `export_documentation(format="snapshot")`; `@causoryn/sidecar-ipc`; GitHub Actions CI | **Done** |
| **Açık kaynak çoklu host dağıtımı** (`packages/causoryn`) | Yayımlanabilir `causoryn` npm paketi (`setup` / `doctor` / `mcp`), 4 host pazaryeri manifesti ve kanonik `skills/`, sıfır ayarlı `--allow-cwd` + MCP `roots/list` + `--auto-data-dir`, pakete dahil `dist/typescript-lib/lib*.d.ts` | **Done** |
| **Açık kaynak yönetişimi ve tedarik zinciri** (`0.2.0`) | `MIT` + `THIRD-PARTY-NOTICES.md` + `licenses/`, deterministik Release Roslyn derlemesi, yönetişim dosyaları ve şablonları, temiz kamuya açık dışa aktarıcı, SHA sabitlemeli 3-OS `ci.yml`, CycloneDX SBOM'lu OIDC `release.yml`, 13 köklü secret taraması, kök reddi listesi ve Git TOCTOU/env sertleştirmesi, `npm audit` = 0 güvenlik açığı | **Done** |
| **`0.2.1` — başlatma ve indeksleme** | MCP el sıkışmasından sonra arka plan indekslemesi, build/önbellek dışlamaları ve kök `.gitignore`, dış düğüm tekilleştirmesi, toplu SQLite transaction'ları, sınırlı iş tanıları | **Done** |
| **`0.2.2` — görsel mimari dışa aktarımları** | Katmanlı SVG, Mermaid, Markdown ve JSON görünümleri, yalnızca HTML etkileşimli portal, doğrulanan çağıran anotasyonları, `architecture-blueprint` skill'i, `PRAGMA data_version` korumalı snapshot önbelleği, sürümünü manifestten alan `doctor` | **Done** |
| **`0.2.3` — JavaScript/CommonJS ve sınırlandırılmış analiz** | `ts-adapter` içinde `.js` / `.jsx` / `.mjs` / `.cjs` + CommonJS + JavaScript Express/Next.js; köke hapsedilmiş `tsconfig.json` / `jsconfig.json`; polinom zamanlı glob eşleştirici, `.git/info/exclude`, iç içe `.gitignore`, `bin/` işleme; `collectInventoryAsync`; varsayılan `causoryn-architecture-interactive.html` | **Done** |
| **`0.2.4` — CI/CD ve tedarik zinciri sertleştirmesi** | `security.yml` (`zizmor`, `dependency-review-action`, `npm audit --audit-level=high`, kilitli modda NuGet taraması), CodeQL, OpenSSF Scorecard, provenance'lı release hattı, `-p:RestoreLockedMode=true`, `export-public-tree.mjs --verify-temp --ref HEAD`, 7 günlük Dependabot soğuma süresi, `tests/ci-workflow.test.ts` | **Done** |
| **`0.2.4` — skill'ler ve dokümantasyon** | İki dilli doğal dil skill tetikleyicileri, `causoryn_export_documentation` üzerinde Zod `.describe()` belgeleri, [Prompt ve Mimari Portal Rehberi](prompting-and-architecture-portals.md) dahil TR/EN dokümantasyon merkezi, deterministik vs. anotasyonlu prompt örnekleri | **Done** |
| **`0.3.0` — yalın MCP yüzeyi** | 11 araçlık `core` varsayılanı, `wiki` / `history` / `full` profilleri (`--tool-profile`, `CAUSORYN_TOOL_PROFILE`, `CAUSORYN_CONFIG.toolProfile`, `causoryn setup --tool-profile`), birleştirilmiş `causoryn_status` / `causoryn_trace` / `causoryn_contracts`, varsayılan olarak çıkarılan `outputSchema`, İngilizce araç açıklamaları | **Done** |
| **`0.3.0` — çalışma zamanı** | İlerleme bildirimleri ve sınırlı ilk indeks beklemesiyle `worker_threads` indekslemesi; dosya bazlı `file_facts` erken kesmesi ve TypeScript `oldProgram` yeniden kullanımı; akışlı (streaming) snapshot kimlikleri, hafif sıcak açılış ve snapshot saklama | **Done** |
| **`0.3.0` — paylaşımlı workspace veritabanı** | Tüm host'lar için (ZCode dahil) workspace başına tek `graph.sqlite`, host/PID canlılıklı `build_leases` ile tek yazıcılı yayımlama, canlı bir eşin build'ini bekleme ve yeniden kullanma, dürüst iş durumları (`reused`, `outcome`, `published`), sahipsiz `building` kurtarması, daha yeni şema korumalı şema v5, eski `graph-<client>.sqlite` dosyalarının tek seferlik taşınması | **Done** (bkz. [Uygulama Durumu](implementation-status.md)) |
| **`0.3.0` — güvenlik sertleştirmesi** | Analiz edilen depolar için araç zinciri izolasyonu (Git, Go, Python, Roslyn, Cargo, `doctor`): workspace dışında çözümlenen mutlak çalıştırılabilirler, güvenilir çalışma dizinleri, hazırlanmış crate kopyasından Rust worker derlemesi, sertleştirilmiş salt-okunur Git; sözcüksel UNC/aygıt yolu reddi, proje kökü olarak `$HOME` ve üst dizinlerinin reddi, etkileşimli portal için SHA-256 CSP, üç işli release iş akışı | **Done** |
| **`0.3.0` — analiz doğruluğu** | Go dizin + `go.mod` paket anahtarlaması; `heuristic` etiketli Rust sonek eşleşmeleri ve `unresolved` çok adaylı çağrılar; TypeScript bildirim span'leri ve dosya başına ESM/CJS algılama (`fp3` parmak izi); `verify_change` güvenilir taban kuralları ve `host_asserted` test durumu; preflight tabanlı test planları; ajan bağlamı konumlandırma sıralaması; TypeScript monorepo workspace'leri, çağrı imzaları, TypeScript ve C# için sınıf hiyerarşisi kenarları; salt okunur NuGet keşfi; `coverage.byLanguage` | **Done** |
| **`0.3.0` — güvenilir geçmiş kaynakları** | `causoryn_compare_architecture` ve `causoryn_architecture_timeline`, yayımlanmış yerel indeksi birebir eşleştiği kanıtlanan commit için ve `working-tree` için kullanır; 0.3.1'den beri diğer commit'leri git nesnelerinden salt okunur analiz eder (çağrı başına bütçeli, data root altında önbellekli); commit'lenmiş snapshot blob'u (`snapshot-loaded-from-committed-git-blob`) yalnızca son yedektir | **Partial** (commit analizi proje ve build girdilerini çalışma ağacından alır; bkz. kapı 8) |
| **Kontrat denetimleri** *(yayımlanmamış)* | Adapter route kayıtları kontrat çapası olarak (indeks ve `causoryn_contracts` drift), `causoryn_preflight_change` kontrat bağlantı kayıtları, `causoryn_verify_change`'in verdict eşlemeli isteğe bağlı `contracts` denetimi | **Done** (otomatik testler); dört hostta canlı koşu **NOT RUN**, takip işleri açık (bkz. bölüm 4) |
| **`0.3.0` — değerlendirme ve dokümanlar** | Gerçek depo kesinlik/duyarlılık/gecikme düzeneği (`scripts/bench/real-repo-eval.mjs`), [5 dakikalık eğitim](en/tutorial-5-minutes.md) (İngilizce), İngilizce kamuya açık dokümanlar, `CHANGELOG.md` ve CLI çıktısı | **Done** |

## 4. Açık `1.0.0` Sürüm Kapıları

| # | Kapı | Mevcut durum | Kapanış koşulu |
|---|---|---|---|
| 1 | **Antigravity `agy` CLI kurulum + smoke** | **Partial** — Windows x64'te canlı Antigravity oturumları koşuldu: `agy` 1.5.16 (2026-11-30; paket dizininden `agy plugin install`, `agy -p` ile `causoryn_status` / `causoryn_find_symbols` / `causoryn_get_symbol_context`, ardından `agy plugin uninstall`) ve `agy` 1.5.20 (0.5.0 yerel build'i 2026-12-01 ve yayımlanmış 0.5.2 2026-12-04; `causoryn_find_symbols`, `causoryn_get_symbol_context`, `causoryn_map_system`); 0.5.3 dal paketiyle 2026-12-04'te (`agy` sürümü kayıtlı değil) C# örnekli projede `causoryn_get_agent_context` / `causoryn_get_evidence` ile bir çağıran ve bir tanı bulundu. **NOT RUN:** macOS'ta `agy`, depo kökü plugin'inin canlı kurulumu, canlı `causoryn_preflight_change` / `causoryn_verify_change` çağrıları. Doğrudan stdio el sıkışması (11 core araç) ayrıca `antigravity-plugin.test.ts` ile kapsanır | macOS'ta aynı canlı koşumları, depo kökü plugin'inin canlı kurulumunu ve `causoryn_preflight_change` / `causoryn_verify_change` çağrılarını kaydetmek ([Antigravity kılavuzu](hosts/antigravity.md)) |
| 2 | **ZCode masaüstü GUI kurulumu + `tools/list` smoke** | **Partial** — manifestler ve izole CLI yapılandırması testlerle doğrulandı; ZCode CLI 0.17.1 ile release zip'i kuruldu (0.4.0 yerel build'i: 216 dosya; 0.5.3 dal paketi: 242 dosya, paketle aynı) ve yayımlanmış 0.5.2 plugin'i gerçek GitHub sürüm pazar yerinden kuruldu (265 dosya npm paketiyle bayt bayt aynı; manifest biçimli sunucu doğru sembolü buldu). **NOT RUN:** masaüstü GUI kurulumu ve ZCode model oturumu | Kullanıcının onayıyla canlı bir masaüstü ZCode kurulumu, araç keşfi smoke'u ve bir ZCode model oturumu koşmak |
| 3 | **Canlı macOS / Linux / ARM64 host smoke** | **Partial** — 3-OS CI `ubuntu-latest`, `windows-latest`, Intel `macos-26-intel` üzerinde (gece ve elle başlatılan koşuda ayrıca Apple Silicon `macos-26`; ana dalda 0.5.3 için bu bacak doğrulandı: GitHub Actions koşusu 47453141998 (`Verify (macos-26)`, `macos-26-arm64` imajı), 2026-12-05); canlı host koşumları yalnızca Windows x64 için mevcut (Linux/WSL'de yalnızca bir `agy plugin install` mod ölçümü yapıldı): Claude Code, Codex, Antigravity ve ZCode CLI ile 0.4.0 (2026-11-30), 0.5.0 (2026-12-01), 0.5.2 ve 0.5.3 dal paketi (2026-12-04) | macOS ve Linux (`x64` / `arm64`) üzerinde canlı CLI/masaüstü host smoke koşumlarını kaydetmek |
| 4 | **MCP TypeScript SDK v1.x → v2** | **Open** — `@modelcontextprotocol/sdk` `^1.32.2` | Kararlı v2 SDK'ya geçmek ve her araç profilini ve sözleşmeyi yeniden doğrulamak |
| 5 | **Live Architecture watcher MCP yüzeyi** | **Partial** — `file_facts` erken kesmesi ve `oldProgram` yeniden kullanımı teslim edildi; `WorkspaceWatcher` yalnızca süreç içi | Dosya sistemi watcher yaşam döngüsünü MCP üzerinden güvenli biçimde açmak |
| 6 | **Sidecar dillerinde `Test` / `TESTS` çıkarımı** (C#, Python, Go, Rust) | **Partial** — yalnızca TypeScript/JavaScript için etkin; Roslyn ve Python worker'ları bu türleri yalnızca C# ve Python protokol enum'larında listeler (Go ve Rust protokollerinde yok) | Roslyn, Python, Go ve Rust worker'larından `Test` düğümleri ve `TESTS` kenarları üretmek |
| 7 | **Sözleşme ve drift sadakati** | **Partial** — OpenAPI istek ve yanıt şemaları, AsyncAPI (olay sürümü kuralı), SQL (`RENAME` `breaking_candidate`), JSON Schema, Protobuf ve GraphQL SDL yayımlanmamış sürümde etkin; adapter route'ları kontratlara çapa olur | Aşağıdaki açık takip işlerini kapatmak; önce `app` / `router` alıcılarında producer atfı ve Express ile Next.js dışındaki framework linker'ları |
| 8 | **Salt okunur snapshot revizyon iş akışı** | **Partial** — `causoryn_export_documentation(format="snapshot")` yetkili çıktı dizinlerine yazar; MCP timeline/compare, yayımlanmış yerel indeksi birebir eşleştiği kanıtlanan commit ve `working-tree` için kullanır, diğer her commit'i git nesnelerinden analiz eder (salt okunur, data root altında önbellekli, çağrı başına bütçeli); commit'lenmiş `.causoryn/architecture-snapshot.json` blob'ları (güven uyarısıyla) yalnızca son yedektir | Proje ve build girdilerini (C# proje dosyaları, paket manifestleri) de commit'ten okumak; böylece commit analizi bunları çalışma ağacından almaz |
| 9 | **Living Wiki yüzeyi** | **Partial** — FTS5 arama, CAS overlay ve incremental sayfa seçimi etkin; `wiki_search` `kinds` / `scope` / `language` / `revision` / `resolution` filtrelerini bildirir ancak reddeder | Bu filtreleri kabul etmek, onaylı bir not yazma akışıyla birlikte `WIKI_NOTE_CONFLICT` kodunu MCP hata rehberliğine eklemek ve incremental link/FTS yeniden yazımlarını daraltmak |
| 10 | **Etkileşimli portal ve visualizer tarayıcı kabulü** | **Partial** — DOM ve güvenlik testleri ile SHA-256 CSP doğrulandı | Çevrimdışı etkileşimlerin gerçek tarayıcıda kabulü |
| 11 | **Çıplak monorepo bundle'ında default-lib kapsamı** | **Partial** — `packages/causoryn` `dist/typescript-lib/lib*.d.ts` dosyalarını paketler ve `state: "ready"` durumuna ulaşır; `packages/mcp-server/dist/` ulaşmaz | Default-lib `.d.ts` dosyalarını çıplak bundle'a sahnelemek ya da bu sınırı kalıcı olarak belgelemek |
| 12 | **Rate-limit / eşzamanlılık bütçesi** | **Open** — boyut, derinlik ve timeout tavanları uygulanıyor; genel bir istek eşzamanlılık sınırlayıcısı yok (history araçlarının taze commit analizlerinin kendi eşzamanlılık sınırı ve bayt/süre bütçeleri var) | MCP istekleri genelinde eşzamanlı çağrı ve kaynak bütçesi uygulamasını eklemek |

### Kontrat denetimlerinden sonra açık takip işleri (yayımlanmamış)

| # | Takip işi | Durum |
|---|---|---|
| a | **`app` / `router` producer atfı:** bu alıcılarda satır tarayıcısının çapası (`verified`) kayıt satırını çevreleyen sembole veya dosyaya bağlanır; bu yüzden handler fonksiyonu producer değildir | **Open** |
| b | **Git okumaları için toplam son tarih yok:** `causoryn_verify_change` kontrat denetimi git okumalarını sırayla yapar, her birinin kendi zaman aşımı vardır | **Open** |
| c | **Kontrol karakterli adlar:** adı kontrol karakteri içeren bir kontrat, tüketicileri olmadan tüketilmeyen bir değişiklik olarak raporlanır | **Open** |
| d | **Portal:** mimari portal bir kontratın producer ve consumer'larını göstermez | **Open** |
| e | **Dört hostta canlı koşu** (Claude Code, Codex, ZCode, Antigravity): route çapaları, preflight kontrat bağlantıları ve verify contracts denetiminin kullanıcı profillerinde koşusu | **NOT RUN** |
| f | **Framework linker'ları ve route biçimleri:** Fastify, Koa ve Hono route'ları, başka dosyadan içe aktarılan `router` ve Go 1.22 `"GET /x"` kalıpları kanıtlı değil veya okunmuyor | **Open** |

### Kapı listesi dışındaki bilinen sınırlar

- **Endpoint node span'leri:** TypeScript endpoint node'ları gerçek span taşır (`aa53ef6`); C#, Python ve Go endpoint node'ları dosya çapasını (`startLine = endLine = 1`) korur; Rust endpoint node'ları sanaldır ve konum taşımaz. Sembol node'ları her dilde gerçek bildirim span'lerini taşır.
- **Host smoke güncelliği:** Claude Code, Codex, Antigravity ve ZCode CLI için canlı koşumlar 0.4.0, 0.5.0, 0.5.2 ve 0.5.3 dal paketiyle Windows x64'te kayıtlıdır (host kılavuzlarının doğrulama kayıtları ve [uyumluluk matrisi](compatibility-matrix.md)); macOS, Linux ve ARM64'te canlı host model oturumu / etkileşimli host smoke'u yoktur (kapı 3); yalnızca Linux/WSL'de `agy` 1.5.20 ile `agy plugin install` mod koruması ölçüldü ([Antigravity kılavuzu](hosts/antigravity.md)).

## 5. 1.0 Sonrası Adaylar ve Küçük Teknik Borçlar

- **Go ve Rust için isteğe bağlı daha derin semantik:** `native/go-worker` içinde isteğe bağlı `go/types` çözümlemesi ve `native/rust-worker` içinde trait-dispatch çözümlemesi; kullanılamadıklarında dürüst etiketler korunur.
- **Dil başına dosya sayaçları:** durum yüklerinde `tsFileCount` yanında `csFileCount` (iş kaydında izlenir) ve Python / Go / Rust sayılarını göstermek.
- **İsteğe bağlı Antigravity plugin uzantıları:** `integrations/antigravity/causoryn/` altında `agents/`, `rules/` veya `hooks.json` (`skills/` zaten depo kökünde ve `packages/causoryn` içinde gelir).
- **İç temizlikler:** `packages/wiki/src/index.ts` içinden `overlay` re-export'u, `candidateStatuses` için bağımsız bir Zod şeması ve yinelemeli Tarjan SCC'nin üç ayrı kopyasının (`guard.ts`, `onboarding-types.ts`, `architecture-projection-clustering.ts`) tek bir paylaşılan yardımcıda birleştirilmesi.

## 6. GitHub Issue Referansları

| Issue | Faz |
|---|---|
| [#1](https://github.com/MrBekoX/Causoryn/issues/1) | Derin eşleme (Deep mapping) |
| [#2](https://github.com/MrBekoX/Causoryn/issues/2) | Mimari zekâ (özgün özellikler) |
| [#3](https://github.com/MrBekoX/Causoryn/issues/3) | Living Wiki |
| [#4](https://github.com/MrBekoX/Causoryn/issues/4) | Sözleşmeler, preflight ve iş akışı (farklılaşma) |
| [#5](https://github.com/MrBekoX/Causoryn/issues/5) | Ajan değişiklik koruması (Agent change guard) |
| [#6](https://github.com/MrBekoX/Causoryn/issues/6) | Cross-host sürüm (Cross-host release) |

## İlgili sayfalar

- [Uygulama Durumu](implementation-status.md) — faz bazlı kanıt tabloları ve 0.3.0 yetenek tablosu
- [CHANGELOG.md](../CHANGELOG.md) — sürüm notları
- [Mimari Özeti](architecture.md) — workspace paketleri ve native sidecar'lar
- [Host Uyumluluk Matrisi](compatibility-matrix.md) — host × sonuç matrisi
