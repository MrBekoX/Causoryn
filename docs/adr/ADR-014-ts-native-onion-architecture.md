# Karar Kaydı: TS-Native Onion Mimarisi ve Açık Bileşim Kökü

> **Dil / Language:** **Türkçe** · [Dokümantasyon Merkezi](../README.md) · [Mimari Özeti](../architecture.md)
>
> **Durum:** **Uygulandı (Implemented — Wave 0–4 tamamlandı, 2026-12-02)** — Causoryn 0.5.1 (pre-1.0) üzerinde 5 dalgalı geçiş planı tamamlanmıştır; sıfır TS/native dosya boyutu muafiyeti ve sıfır mimari baseline baskılaması kalıcı regresyon testleriyle kilitlidir.
> **Tarihler:** 2026-12-01'de kaydedildi; 2026-12-02'de Wave 0–4 tamamlanarak uygulamaya geçirildi.
>
> **Düzeltme (2026-12-02, 0.5.1 sonrası):** İlk metin Ring 1'in Ring 2'ye hiç bağımlı olmadığını ve `.causoryn/architecture.rules.yaml` politikasının bu repoya uygulandığını söylüyordu. Gerçekte üç Ring 1 → Ring 2 bağlantısı vardı ve kural dosyası yalnızca yapay test graflarında sınanıyordu. Metin kodun gerçek hâline göre düzeltildi; izinli bağlantılar §1a'daki kapalı listeye bağlandı, ESLint ve kural dosyası bu listenin dışını reddedecek şekilde sıkılaştırıldı ve kural dosyası artık repo'nun gerçek import grafında da çalıştırılıyor.

## Bağlam

Causoryn monorepo'su 18 npm workspace paketi (`packages/*`, `adapters/*`, `integrations/zcode/causoryn`) ve 4 yerel (`native/*`) dil worker'ı üzerinde büyümüştür. Önceki katmanlı düzen işlevsel olsa da statik sınır denetimlerinde üç yapısal sürtünme noktası belirginleşmişti:

1. **Çekirdek–altyapı sızıntıları:** `packages/storage-sqlite`, graf depo sözleşmesi ve yardımcı işlevler için doğrudan `@causoryn/graph` paketini import ediyordu; `packages/indexing` ise dil portları yerine doğrudan 5 `adapters/*` paketine bağımlıydı.
2. **Örtük bileşim ve eski mutlak ifade:** [Mimari Özeti](../architecture.md) içindeki eski Sınır #3 (`packages/mcp-server` yalnızca uygulama düzeyindeki servis arayüzlerini tüketir) mutlak bir ifade taşıyordu; oysa gerçekte `packages/mcp-server`, `SqliteGraphRepository`, `IndexService` ve workspace politikalarını birbirine bağlayan dağıtım ve bileşim katmanıdır.
3. **Büyük üretim dosyaları ve eksik çözüm referansları:** TypeScript çekirdeğindeki ve `native/*` worker'larındaki bazı üretim dosyaları 500 satır eşiğinin üzerine çıkmıştı; kök `tsconfig.json` ise `contracts`, `preflight` ve `verification` paketlerini doğrudan proje referansı olarak listelemiyordu.

Bu karar, Causoryn'in sıfır-LLM ve determinizm ilkelerini ([No-LLM karar kaydı](ADR-002-no-llm.md)) koruyarak monorepo bağımlılık yönünü **TS-Native Onion (4 Halkalı Soğan) Mimarisi** ile mekanik olarak zorunlu kılar ve dış sözleşmeleri hiç bozmadan iç sınırları 5 dalgada temizler.

## Karar

Causoryn iç bağımlılıkları dört eşmerkezli halkaya ayırır: **Ring 0 → Ring 1 → Ring 2 → Ring 3**. Bağımlılık yönü içe doğrudur: bir halka kendisinden dışarıdaki bir halkaya bağımlı olamaz. **Tek istisna, §1a'daki kapalı listede adı geçen Ring 1 → Ring 2 bağlantılarıdır**; listenin dışındaki her dışa doğru bağlantı ESLint ve `.causoryn/architecture.rules.yaml` tarafından reddedilir.

### 1. Dört Halkalı TS-Native Onion Yapısı

| Halka | Rol | Paketler / Dizinler | İzinli Bağımlılık Yönü |
|---|---|---|---|
| **Ring 0 — Domain & Portlar** | Saf alan modeli, kimlikler, şemalar, kaçış yardımcıları ve saf port arayüzleri | `packages/domain` (`@causoryn/domain`, `@causoryn/domain/ports`) | Yalnızca kendi modülleri + `zod` (sıfır `node:*`, sıfır `@causoryn/*`) |
| **Ring 1 — Saf Çekirdek (Pure Core)** | Graf sorguları, guard, etki/akış analizi, kontrat keşfi, preflight, doğrulama, Living Wiki projeksiyonu, indeksleme orkestrasyonu | `packages/{graph,contracts,preflight,verification,wiki,indexing}` | **Ring 0** ve izinli Ring 1 çekirdek arayüzleri; Ring 2'ye yalnızca §1a'daki kapalı istisnalar. `mcp-server`, `storage-sqlite`, `adapters/*` ve `causoryn` yasak; `graph`/`contracts`/`preflight`/`verification`/`wiki` için `node:fs`/`node:child_process`/`node:module`, dinamik `import()` ve `require()` yasak |
| **Ring 2 — Altyapı & Adaptörler** | SQLite kalıcılığı, workspace/output erişim kapıları, sidecar IPC çekirdeği, 5 dil adaptörü ve yerel worker'lar | `packages/{storage-sqlite,workspace,sidecar-ipc}`, `adapters/*`, `native/*` | **Ring 0** portları/tipleri; Ring 2 içinde yalnızca şu yatay bağlantılar: `sidecar-ipc` → `@causoryn/workspace/exec`, sidecar adaptörleri (`csharp`/`go`/`python`/`rust`) → `@causoryn/sidecar-ipc` |
| **Ring 3 — Teslimat & Bileşim (Delivery)** | MCP `stdio` sunucusu, `packages/mcp-server/src/tools/*` dikey dilimleri (Vertical Slices), açık bileşim kökü, worker giriş noktası, CLI ve host eklentileri | `packages/{mcp-server,causoryn}` | **Ring 0, Ring 1, Ring 2** (`packages/mcp-server` içinde `adapters/*` yalnızca `src/composition/**` ve `src/index-worker-entry.ts` içinde bağlanır) |

### 1a. Belgelenmiş Ring 1 → Ring 2 İstisnaları (Kapalı Liste)

Ring 1'de G/Ç'ye dokunan bağlantılar yalnızca şunlardır:

| Ring 1 kaynağı | Ring 2 hedefi | Neden |
|---|---|---|
| `packages/graph/src/export.ts` | `@causoryn/workspace` paket kökü (`OutputAccessPolicy`, `OutputPolicyError`) | Graf dışa aktarımını yalnızca yetkilendirilmiş export dizinine yazmak |
| `packages/contracts/src/discover.ts` | `@causoryn/workspace` paket kökü (`WorkspaceAccessPolicy`, `readBoundedTextFile`, `PolicyDecision`) | OpenAPI/AsyncAPI spec dosyalarını workspace politikasıyla, sınırlı boyutta okumak |
| `packages/indexing/src/**` | `@causoryn/workspace`, `@causoryn/sidecar-ipc` | İndeksleme orkestrasyonu: workspace envanteri/politikası ve worker thread içindeki sidecar süreçlerinin yaşam döngüsü |

Mekanik zorunluluk:

- **ESLint (`eslint.config.js`):** `graph` ve `contracts` içinde `@causoryn/workspace` yalnızca yukarıdaki iki dosyada ve yalnızca paket kökünden import edilebilir (`@causoryn/workspace/*` alt yolları yasak). `preflight`, `verification` ve `wiki` ne `@causoryn/workspace` ne `@causoryn/sidecar-ipc` import edebilir; `graph` ve `contracts` `@causoryn/sidecar-ipc` import edemez. Ring 0 ve Ring 1 saf çekirdekte dinamik `import()`, `require()` ve `createRequire` (`node:module`) yasaktır; Ring 0'da Node.js'in tüm yerleşik modülleri (`builtinModules`) yasaktır.
- **Kural dosyası (`.causoryn/architecture.rules.yaml`):** `preflight|verification|wiki-no-workspace` ve `graph|contracts|preflight|verification|wiki-no-sidecar-ipc` kuralları paket düzeyinde aynı sınırı korur; dosya düzeyindeki ayrım ESLint'tedir.
- **Kalıcı test:** `tests/architecture-guardrails.test.ts` istisna dışı her bağlantının reddedildiğini, listedeki bağlantıların ise geçtiğini sınar.

Bu istisnaları Ring 0 portlarının arkasına taşımak (ör. export yazıcısı ve spec okuyucu için port) ayrı bir iyileştirme olarak açıktır (öneri; bu kararın parçası değildir).

### 2. `@causoryn/domain/ports` ve 4 Markalı Tip (Branded Types)

- **`@causoryn/domain/ports`:** Ring 1 ile Ring 2 arasındaki bağımlılık tersine çevrimi (Dependency Inversion) `packages/domain` içindeki saf TypeScript port arayüzleriyle kurulur. `GraphRepository`, `SymbolSearchStore`, `GraphRepositoryError`, `GitReader`, `SourceRevisionReader`, `WikiArtifactWriter`, `ExecutableResolver` ve `IndexingAdaptersPort` sözleşmeleri ile saf yardımcı işlevler bu alt yoldan dışa aktarılır. Böylece `packages/storage-sqlite` ve `adapters/*` Ring 0'a bağımlı kalır; `packages/indexing` ise somut adaptör paketleri yerine `IndexingAdaptersPort` sözleşmesini tüketir.
- **4 Markalı Tip (Branded Types):** Yol ve kimlik karışmalarını çalışma zamanı maliyeti olmadan derleme zamanında önlemek için `packages/domain` dört markalı tip (`packages/domain/src/branded.ts`) ve saf doğrulayıcı/tip koruyucu kurucular tanımlar:
  - `CanonicalRootPath` — `WorkspaceAccessPolicy` / gerçek yol çözümlemesinden geçmiş kanonik workspace kök yolu.
  - `RelativePath` — `/` ayraçlı, normalize edilmiş workspace-göreli POSIX yolu.
  - `SnapshotId` — `snapshot:<sha256>` biçimindeki deterministik snapshot kimliği.
  - `WorkspaceId` — Yetkilendirilmiş workspace kaydının opak kimliği.

### 3. Açık Bileşim Kökü (Explicit Composition Root), Vertical Slices ve Sınır #3'ün Güncellenmesi

Bu karar, [Mimari Özeti](../architecture.md) içindeki eski Bağımlılık Kuralı #3'ün mutlak ifadesini günceller ve yerine geçer:

- **Eski ifade:** "`packages/mcp-server` yalnızca uygulama düzeyindeki servis arayüzlerini tüketir."
- **Yeni sınır (Explicit Composition Root):** Somut Ring 2 gerçeklemelerini (`SqliteGraphRepository`, `SqliteWikiStore`, `WorkspaceAccessPolicy`, `OutputAccessPolicy`, 5 dil adaptörü ve `@causoryn/workspace/{exec,security,git,io}` bağlayıcıları) Ring 1 servislerine (`IndexService`, `IndexJobManager`, `verifyChange`) bağlama sorumluluğu `packages/mcp-server/src/composition/` ve `packages/mcp-server/src/index-worker-entry.ts` içindeki **açık bileşim köküne** hapsedilir.
- **Vertical Slices (`packages/mcp-server/src/tools/*`):** MCP araç işleyicileri alan bazlı 8 dikey dilim (`contracts`, `discover`, `export`, `history`, `preflight`, `status`, `verify`, `wiki` + `shared`) olarak ayrılmıştır; tüm araç işleyicileri yalnızca uygulama düzeyindeki servis arayüzlerini ve portları tüketir, hiçbir dil adaptörünü doğrudan import etmez (ESLint ve `.causoryn/architecture.rules.yaml` tarafından tüm bileşim-dışı modüllerde mekanik olarak doğrulanır).

### 4. `@causoryn/workspace` I/O Konsolidasyonu

Tüm dosya sistemi güvenliği ve salt-okunur workspace I/O primitifleri (UNC/aygıt yolu ön denetimi, symlink/junction kaçış koruması, `O_RDONLY` tanıtıcı tabanlı sınırlı okuma `readBoundedTextFile`, disk yazım doğrulaması ve `OutputAccessPolicy` atomik yayın akışı) ile işletim sistemi yardımcıları Ring 2 içindeki `@causoryn/workspace` paketinin tek-kaynak alt yollarında konsolide edilmiştir:

- `@causoryn/workspace/exec` — Mutlak çalıştırılabilir çözümleme (`ExecutableResolver`).
- `@causoryn/workspace/security` — Windows DACL/SDDL güvenlik denetimi.
- `@causoryn/workspace/git` — Salt-okunur Git okuyucusu (`git-read.ts`, `git-repository-layout.ts`, `createGitReader`).
- `@causoryn/workspace/io` — Sınırlı dosya okuma, kaynak revizyon çözümleme ve `WikiArtifactWriter` dışa aktarımı.

Ring 0 tamamen I/O'suz kalır. Ring 1 saf çekirdek paketleri `node:fs` veya `node:child_process` import etmez; G/Ç gerektiğinde ya Ring 0 portları üzerinden enjekte edilen gerçeklemeleri kullanır ya da §1a'daki iki dosyada (`graph/src/export.ts`, `contracts/src/discover.ts`) `@causoryn/workspace` paket kökünü doğrudan import eder.

### 5. `packages/causoryn` CLI `esbuild` Paketlemesi (`"dependencies": {}`)

Yayımlanan `causoryn` npm paketi (`packages/causoryn/package.json`) **`"dependencies": {}`** sözleşmesini korur. `packages/mcp-server/scripts/build-bundle.mjs` ve `packages/causoryn/scripts/build-package.mjs`, CLI girişini (`packages/causoryn/src/index.ts` → `dist/index.js`), MCP sunucusunu (`src/cli-stdio.ts` / `src/stdio.ts` → `dist/mcp-server.mjs`) ve indeks worker'ını (`src/index-worker-entry.ts` → `dist/index-worker.mjs`) `esbuild` ile deterministik ESM bundle'lar olarak üretir. Tüm iç `@causoryn/*` workspace halkaları paketlenmiş artefaktlara derlenir; yalnızca native `.node` eklentisi olan `better-sqlite3` external bırakılarak paket içinde vendor edilir ve `native/*` worker'lar ile `skills/*` varlıkları sahnelenir.

### 6. 500 Satırlık Üretim Dosyası Sınırı (Testler Muaf — Sıfır İstisna)

- **Kural:** `packages/*/src/**/*.ts`, `adapters/*/src/**/*.ts` ve `native/{roslyn-worker,python-worker,go-worker,rust-worker}` altındaki her üretim kaynak dosyası boş satırlar ve yorum satırları hariç **en fazla 500 kod satırı** içerebilir.
- **Muafiyet:** Yalnızca test dosyaları (`packages/*/test/**`, `adapters/*/test/**`, `tests/**`, `**/*.test.ts`, `**/*.spec.ts`, `*_test.go`) bu sınırdan muaftır.
- **Mekanik zorunluluk ve kalıcı sıfır-istisna kilidi:** TypeScript üretim dosyaları `eslint.config.js` içindeki tek `max-lines` (`max: 500, skipBlankLines: true, skipComments: true`) kuralıyla **0 allowlist girişi ve 0 `"max-lines": "off"` geçersiz kılmasıyla** denetlenir; yerel worker kaynak dosyaları ise sıfır-bağımlılıklı `scripts/check-file-size.mjs` (`npm run check:file-size`) betiğiyle **37 üretim dosyasının tamamında `WAVE_3_ALLOWLIST = []` (0 muafiyet)** ile denetlenir. Her iki sıfır-istisna durumu `tests/architecture-guardrails.test.ts` içinde kalıcı regresyon testleriyle kilitlidir.

### 7. Temiz İç İçe Aktarma Kesimi ve %100 Dış Sözleşme Koruması

- **İç kesim:** Workspace'ler arası derin importlar (`@causoryn/*/src/**`, `@causoryn/*/dist/**`) ESLint `no-restricted-imports` ile yasaklanır; tüm paketler arası erişimler paket giriş noktaları (`package.json` `exports`) ve halka kuralları üzerinden geçer.
- **Dış sözleşme değişmezliği:** İç halka yeniden düzenlemeleri hiçbir harici yüzeyi kıramaz:
  - MCP araç adları, `core`/`wiki`/`history`/`full` profilleri, Zod girdi şemaları, 10 alanlı `structuredContent` envelope'u (`schemaVersion: "2.0"`) ve 15 maddelik hata kataloğu %100 korunur.
  - CLI bayrakları (`causoryn mcp|setup|doctor`, `--tool-profile`, `--output-schema`, `--allow-cwd`, `--auto-data-dir`, `--data-dir`) ve `CAUSORYN_CONFIG` şeması korunur.
  - SQLite şeması (`user_version = 6`), streaming SHA-256 snapshot kimlikleri (`computeStreamingSnapshotId`) ve deterministic export baytları korunur.

### 8. 5 Dalgalı Geçiş Planı (Wave 0 – Wave 4 — Tamamlandı)

| Dalga | Odak | Durum | Tamamlanan Teslimatlar ve Kapanış Kapısı |
|---|---|---|---|
| **Wave 0** | **Mekanik Koruma Duvarları ve Politika** | **Tamamlandı** | `tsconfig.json` içinde 17 doğrudan proje referansı (`contracts`/`preflight`/`verification` eklendi); ESLint derin-import yasağı, 4 halkalı `no-restricted-imports` sınırları ve `max-lines: 500`; `scripts/check-file-size.mjs` + `.github/workflows/ci.yml` adımı; `.causoryn/architecture.rules.yaml`, `.causoryn/architecture.baseline.yaml` ve ADR-014. |
| **Wave 1** | **Domain Portları, Markalı Tipler ve Ring 1/2 Ayrıştırması** | **Tamamlandı** | `@causoryn/domain/ports` ve 4 markalı tip (`CanonicalRootPath`, `RelativePath`, `SnapshotId`, `WorkspaceId`); `@causoryn/workspace/{exec,security,git,io}` tek-kaynak konsolidasyonu; `storage-sqlite -> graph`, `indexing -> adapters/*` ve Ring 1 `node:fs`/`node:child_process` bağımlılıklarının kaldırılması; `packages/mcp-server/src/composition/` + `src/index-worker-entry.ts` bileşim kökü ve `packages/causoryn` kendi kendine yeten CLI bundle'ı; `.causoryn/architecture.baseline.yaml` istisnalarının sıfırlanması (`suppressions: []`). |
| **Wave 2** | **TS Üretim Dosyası Parçalama ve Vertical Slice Yapısı** | **Tamamlandı** | 500 kod satırını aşan tüm TS üretim dosyalarının (`domain`/`core`, `storage-sqlite`, `adapters/*`, `graph`, `indexing`, `workspace`/`causoryn` ve `mcp-server`) tek-sorumluluklu modüllere bölünmesi; `packages/mcp-server/src/tools/*` Vertical Slices (`contracts`, `discover`, `export`, `history`, `preflight`, `shared`, `status`, `verify`, `wiki`); `eslint.config.js` TS `max-lines` allowlist'inin sıfırlanması (0 muafiyet, `"max-lines": "off"` geçersiz kılması yok). |
| **Wave 3** | **Native Sidecar Worker Parçalama** | **Tamamlandı** | 4 yerel dil worker'ının (`native/go-worker` 9 dosya, `native/python-worker` `causoryn_pyworker/` ile 8 dosya, `native/roslyn-worker` 11 dosya, `native/rust-worker` `src/analyzer/` ile 9 dosya — toplam **37 üretim dosyası**) `<= 500` kod satırı sınırına bölünmesi ve `scripts/check-file-size.mjs` içindeki `WAVE_3_ALLOWLIST` listesinin `[]` (0 muafiyet) olarak sıfırlanması. |
| **Wave 4** | **Kalıcı Regresyon Kilitleri, Agent Map'ler ve Dokümantasyon Kapanışı** | **Tamamlandı** | 12 `packages/*/README.md` ve 5 `adapters/*/README.md` (toplam 17) standartlaştırılmış **Agent Map** belgeleri; `tests/architecture-guardrails.test.ts` ve `tests/repo-architecture-policy.test.ts` içinde sıfır TS `max-lines` istisnası, `WAVE_3_ALLOWLIST = []`, `suppressions: []` ve tam Ring + `no-module-cycles` kurallarının kalıcı regresyon testleriyle kilitlenmesi; ADR-014 (`Uygulandı`) ve TR/EN mimari dokümanlarının senkronize edilmesi. |

## Sonuçlar

1. **Çift katmanlı mimari denetim:** Geliştirme anında ESLint + TypeScript proje referansları, doğrulama ve CI aşamasında ise Causoryn'in kendi `.causoryn/architecture.rules.yaml` politikası ve `npm run check:file-size` kapısı aynı mimari kuralları zorlar (dogfooding). `tests/repo-architecture-policy.test.ts`, tüm `packages/*/src` ve `adapters/*/src` üretim dosyalarının import grafını TypeScript'in `preProcessFile` ayrıştırıcısıyla kurar (yalnızca-tip import'lar dahil), Causoryn'in kural motorunu (`findViolations`) bu grafa uygular ve sıfır bulgu bekler (`no-module-cycles` dahil).
2. **Sıfır istisnalı kalıcı kilit:** Wave 0–4 sonunda tüm geçici istisnalar tamamen kapatılmıştır (`eslint.config.js` 0 TS `max-lines` allowlist / 0 `"max-lines": "off"` geçersiz kılması; `scripts/check-file-size.mjs` `WAVE_3_ALLOWLIST = []` ve 37 native dosyanın tamamı `<= 500` satır; `.causoryn/architecture.baseline.yaml` `suppressions: []` ve 0 yetim baskılama). Herhangi bir istisna veya halka ihlali yeniden eklendiğinde CI ve kalıcı regresyon testleri fail-closed olarak kırılır.
3. **Sıfır dış kırılma ve ajan-dostu haritalar:** Wave 0–4 boyunca kullanıcılar, host eklentileri ve MCP istemcileri aynı CLI, profil, envelope ve deterministik graf sözleşmesini görür; tüm 17 paket/adaptör standartlaştırılmış Agent Map `README.md` belgeleriyle yerel keşfi hızlandırır.

## Gerekçe

- **Neden TypeScript-native Onion + Portlar?** Bağımlılık tersine çevrimini `packages/domain/ports` üzerinden arayüzlerle kurmak, çalışma zamanı katmanı eklemeden ve `esbuild` bundle boyutunu büyütmeden Ring 1 test edilebilirliğini artırır; sahte (in-memory) test çiftleri doğrudan port sözleşmelerini uygular.
- **Neden 500 kod satırı sınırı?** Çok bin satırlık tekil dosyalar (monolith analyzer/service modülleri) inceleme, etki analizi ve paralel ajan çalışmasını zorlaştırır; boş/yorum satırlarını hariç tutan 500 satırlık sınır, belgelenmiş yorum ve docstring kalitesinden ödün vermeden modülerliği teşvik eder.
- **Neden açık bileşim kökü ve Vertical Slices?** Gerçekte bileşim yapan `packages/mcp-server` katmanını eski soyut sınır metniyle çelişir bırakmak yerine, bileşimi `src/composition/` ve `src/index-worker-entry.ts` içinde görünür ve denetlenebilir kılmak, araç işleyicilerini ise `packages/mcp-server/src/tools/*` altında alan bazlı dikey dilimlere ayırmak mimari dürüstlük ve bakım kolaylığı ilkelerine uygundur.

## Uygulama ve Doğrulama

| Kontrol | Kanıtlanan Kalıcı Durum (Wave 0–4 Tamamlandı) | Nerede |
|---|---|---|
| TypeScript çözüm referansları | 17 workspace projesinin tamamı `tsc -b` ve `npm run typecheck` ile hatasız derlenir | `tsconfig.json`, `tsconfig.typecheck.json`, `tests/smoke.test.ts` |
| ESLint halka & sıfır-muafiyet `max-lines` kilidi | Derin import yasağı (`@causoryn/*/src/**`, `@causoryn/*/dist/**`), 4 halkalı `no-restricted-imports` sınırları (Ring 0'da tüm Node.js yerleşikleri; §1a dışında Ring 1 → Ring 2 yasağı), Ring 0/Ring 1 saf çekirdekte `no-restricted-syntax` ile dinamik `import()`/`require()` yasağı, `max-lines: 500` üzerinde **0 TS allowlist** ve **0 `"max-lines": "off"`** geçersiz kılması | `eslint.config.js`, `tests/architecture-guardrails.test.ts` |
| Native dosya boyutu kapısı (`0` muafiyet) | 4 yerel worker'daki **37 üretim dosyası**nın tamamı `<= 500` kod satırı, `WAVE_3_ALLOWLIST = []` (0 muafiyet; `*_test.go` hariç) | `scripts/check-file-size.mjs`, `.github/workflows/ci.yml`, `tests/architecture-guardrails.test.ts` |
| Deklaratif mimari guard & sıfır baseline kilidi | `no-module-cycles` + tüm Ring 0/1/2/3 `forbidden-dependency` kuralları, `packages/mcp-server/src/tools/*` dahil bileşim-dışı tam kapsama, `.causoryn/architecture.baseline.yaml` üzerinde **`suppressions: []`** ve **0 yetim baskılama**; politika repo'nun gerçek import grafında **0 bulgu** verir | `.causoryn/architecture.rules.yaml`, `.causoryn/architecture.baseline.yaml`, `tests/repo-architecture-policy.test.ts` |
| Standartlaştırılmış Agent Map'ler | 12 `packages/*/README.md` ve 5 `adapters/*/README.md` (17 paket/adaptör) halka, giriş noktaları, modül haritası, bağımlılık kuralları ve test komutunu belgeler | `packages/*/README.md`, `adapters/*/README.md` |
| Gizlilik, açık ağaç ve doküman paritesi | Politika, baseline, Agent Map ve TR/EN mimari belgelerinde kişisel yol, e-posta veya gizli dizin sızıntısı yoktur | `npm run secret-scan`, `node scripts/export-public-tree.mjs --verify-temp --ref HEAD`, `tests/release-docs.test.ts` |

## İlgili Dokümantasyon

- [No-LLM Mimari Politikası](ADR-002-no-llm.md)
- [Causoryn Mimari Özeti](../architecture.md)
- [Uygulama Durumu](../implementation-status.md)
- [Güvenlik Denetimi](../security-pass.md)
