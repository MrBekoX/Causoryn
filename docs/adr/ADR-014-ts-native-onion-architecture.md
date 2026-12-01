# Karar Kaydı: TS-Native Onion Mimarisi ve Açık Bileşim Kökü

> **Dil / Language:** **Türkçe** · [Dokümantasyon Merkezi](../README.md) · [Mimari Özeti](../architecture.md)
>
> **Durum:** Kabul edildi — Wave 0 mekanik koruma duvarları aktif; Causoryn 0.5.0 (pre-1.0) üzerinde 5 dalgalı geçiş planı yürütülür.
> **Tarihler:** 2026-12-01'de kaydedildi.

## Bağlam

Causoryn monorepo'su 18 npm workspace paketi (`packages/*`, `adapters/*`, `integrations/zcode/causoryn`) ve 4 yerel (`native/*`) dil worker'ı üzerinde büyümüştür. Mevcut katmanlı düzen işlevsel olsa da statik sınır denetimlerinde üç yapısal sürtünme noktası belirginleşmiştir:

1. **Çekirdek–altyapı sızıntıları:** `packages/storage-sqlite`, graf depo sözleşmesi ve yardımcı işlevler için doğrudan `@causoryn/graph` paketini import etmektedir; `packages/indexing` ise dil portları yerine doğrudan 5 `adapters/*` paketine bağımlıdır.
2. **Örtük bileşim ve eski mutlak ifade:** [Mimari Özeti](../architecture.md) içindeki eski Sınır #3 (`packages/mcp-server` yalnızca uygulama düzeyindeki servis arayüzlerini tüketir) mutlak bir ifade taşır; oysa gerçekte `packages/mcp-server`, `SqliteGraphRepository`, `IndexService` ve workspace politikalarını birbirine bağlayan dağıtım ve bileşim katmanıdır.
3. **Büyük üretim dosyaları ve eksik çözüm referansları:** TypeScript çekirdeğindeki ve `native/*` worker'larındaki bazı üretim dosyaları 500 satır eşiğinin üzerine çıkmıştır; kök `tsconfig.json` ise `contracts`, `preflight` ve `verification` paketlerini doğrudan proje referansı olarak listelememektedir.

Bu karar, Causoryn'in sıfır-LLM ve determinizm ilkelerini ([No-LLM karar kaydı](ADR-002-no-llm.md)) koruyarak monorepo bağımlılık yönünü **TS-Native Onion (4 Halkalı Soğan) Mimarisi** ile mekanik olarak zorunlu kılar ve dış sözleşmeleri hiç bozmadan iç sınırları 5 dalgada temizler.

## Karar

Causoryn tüm iç bağımlılık yönlerini **yalnızca içe doğru (inward-only)** olacak şekilde dört eşmerkezli halkaya ayırır: **Ring 0 → Ring 1 → Ring 2 → Ring 3**. Hiçbir iç halka kendisinden dışarıdaki bir halkaya veya kendi dışındaki eş düzey bir adaptöre doğrudan bağımlı olamaz.

### 1. Dört Halkalı TS-Native Onion Yapısı

| Halka | Rol | Paketler / Dizinler | İzinli Bağımlılık Yönü |
|---|---|---|---|
| **Ring 0 — Domain & Portlar** | Saf alan modeli, kimlikler, şemalar, kaçış yardımcıları ve saf port arayüzleri | `packages/domain` (`@causoryn/domain`, `@causoryn/domain/ports`) | Yalnızca kendi modülleri + `zod` (sıfır `node:*`, sıfır `@causoryn/*`) |
| **Ring 1 — Saf Çekirdek (Pure Core)** | Graf sorguları, guard, etki/akış analizi, kontrat keşfi, preflight, doğrulama, wiki projeksiyonu, indeksleme orkestrasyonu | `packages/{graph,contracts,preflight,verification,wiki,indexing}` | Yalnızca **Ring 0** ve izinli Ring 1 çekirdek arayüzleri; `mcp-server`, `storage-sqlite`, `adapters/*` ve `causoryn` yasak |
| **Ring 2 — Altyapı & Adaptörler** | SQLite kalıcılığı, workspace/output erişim kapıları, sidecar IPC çekirdeği, 5 dil adaptörü ve yerel worker'lar | `packages/{storage-sqlite,workspace,sidecar-ipc}`, `adapters/*`, `native/*` | Yalnızca **Ring 0** portları/tipleri (ve sidecar adaptörleri için `@causoryn/sidecar-ipc`) |
| **Ring 3 — Teslimat & Bileşim (Delivery)** | MCP `stdio` sunucusu, açık bileşim kökü, worker giriş noktası, CLI ve host eklentileri | `packages/{mcp-server,causoryn}` | **Ring 0, Ring 1, Ring 2** (`packages/mcp-server` içinde `adapters/*` doğrudan import edilmez; yalnızca bileşim ve indeksleme arayüzleri üzerinden bağlanır) |

### 2. `@causoryn/domain/ports` ve 4 Markalı Tip (Branded Types)

- **`@causoryn/domain/ports`:** Ring 1 ile Ring 2 arasındaki bağımlılık tersine çevrimi (Dependency Inversion) `packages/domain` içindeki saf TypeScript port arayüzleriyle kurulur. `GraphRepository`, `SymbolSearchStore`, saat (`Clock`), dil analizörü ve workspace erişim portları bu alt yoldan dışa aktarılır. Böylece `packages/storage-sqlite` ve `adapters/*` Ring 0'a bağımlı kalır; `packages/indexing` ise somut adaptör paketleri yerine Ring 0 portlarını tüketir.
- **4 Markalı Tip (Branded Types):** Yol ve kimlik karışmalarını çalışma zamanı maliyeti olmadan derleme zamanında önlemek için `packages/domain` dört markalı tip tanımlar:
  - `CanonicalRootPath` — `WorkspaceAccessPolicy` / gerçek yol çözümlemesinden geçmiş kanonik workspace kök yolu.
  - `RelativePath` — `/` ayraçlı, normalize edilmiş workspace-göreli POSIX yolu.
  - `SnapshotId` — `snapshot:<sha256>` biçimindeki deterministik snapshot kimliği.
  - `WorkspaceId` — Yetkilendirilmiş workspace kaydının opak kimliği.

### 3. Açık Bileşim Kökü (Explicit Composition Root) ve Sınır #3'ün Güncellenmesi

Bu karar, [Mimari Özeti](../architecture.md) içindeki eski Bağımlılık Kuralı #3'ün mutlak ifadesini günceller ve yerine geçer:

- **Eski ifade:** "`packages/mcp-server` yalnızca uygulama düzeyindeki servis arayüzlerini tüketir."
- **Yeni sınır (Explicit Composition Root):** Somut Ring 2 gerçeklemelerini (`SqliteGraphRepository`, `SqliteWikiStore`, `WorkspaceAccessPolicy`, `OutputAccessPolicy`, dil adaptörü kayıtları) Ring 1 servislerine (`IndexService`, `IndexJobManager`, `verifyChange`) bağlama sorumluluğu `packages/mcp-server/src/composition/` ve `packages/mcp-server/src/index-worker-entry.ts` içindeki **açık bileşim köküne** hapsedilir.
- **Korunan ilke:** MCP araç işleyicileri (tool handlers) yine yalnızca uygulama düzeyindeki servis arayüzlerini ve portları tüketir; derleyici/AST iç ayrıntıları veya ham SQLite/sidecar ayrıntıları asla araç işleyicilerine sızmaz.

### 4. `@causoryn/workspace` I/O Konsolidasyonu

Tüm dosya sistemi güvenliği ve salt-okunur workspace I/O primitifleri (UNC/aygıt yolu ön denetimi, symlink/junction kaçış koruması, `O_RDONLY` tanıtıcı tabanlı sınırlı okuma `readBoundedTextFile`, disk yazım doğrulaması ve `OutputAccessPolicy` atomik yayın akışı) Ring 2 içindeki `@causoryn/workspace` paketinde konsolide edilir. Ring 0 tamamen I/O'suz kalır; Ring 1 paketleri dosya sistemine doğrudan erişmek yerine `@causoryn/workspace` sınırından veya enjekte edilen portlardan geçer.

### 5. `packages/causoryn` CLI `esbuild` Paketlemesi (`"dependencies": {}`)

Yayımlanan `causoryn` npm paketi (`packages/causoryn/package.json`) **`"dependencies": {}`** sözleşmesini korur. `packages/mcp-server/scripts/build-bundle.mjs` ve `packages/causoryn/scripts/build-package.mjs`, `src/cli-stdio.ts` / `src/stdio.ts` (`dist/mcp-server.mjs`) ve `src/index-worker-entry.ts` (`dist/index-worker.mjs`) girişlerini `esbuild` ile deterministik ESM bundle'lar olarak üretir. Tüm iç `@causoryn/*` workspace halkaları tek paketlenmiş artefakta derlenir; yalnızca native `.node` eklentisi olan `better-sqlite3` external bırakılarak paket içinde vendor edilir ve `native/*` worker'lar ile `skills/*` varlıkları sahnelenir.

### 6. 500 Satırlık Üretim Dosyası Sınırı (Testler Muaf)

- **Kural:** `packages/*/src/**/*.ts`, `adapters/*/src/**/*.ts` ve `native/{roslyn-worker,python-worker,go-worker,rust-worker}` altındaki her üretim kaynak dosyası boş satırlar ve yorum satırları hariç **en fazla 500 kod satırı** içerebilir.
- **Muafiyet:** Test dosyaları (`packages/*/test/**`, `adapters/*/test/**`, `tests/**`, `*_test.go`) bu sınırdan muaftır.
- **Mekanik zorunluluk:** TypeScript üretim dosyaları `eslint.config.js` içindeki `max-lines` (`max: 500, skipBlankLines: true, skipComments: true`) kuralıyla; native worker kaynak dosyaları ise sıfır-bağımlılıklı `scripts/check-file-size.mjs` (`npm run check:file-size`) betiğiyle denetlenir. Mevcut büyük dosyalar Wave 2 ve Wave 3 boyunca küçültülmek üzere açık ve daralan ratchet allowlist'lerinde tutulur.

### 7. Temiz İç İçe Aktarma Kesimi ve %100 Dış Sözleşme Koruması

- **İç kesim:** Workspace'ler arası derin importlar (`@causoryn/*/src/**`, `@causoryn/*/dist/**`) ESLint `no-restricted-imports` ile yasaklanır; tüm paketler arası erişimler paket giriş noktaları (`package.json` `exports`) ve halka kuralları üzerinden geçer.
- **Dış sözleşme değişmezliği:** İç halka yeniden düzenlemeleri hiçbir harici yüzeyi kıramaz:
  - MCP araç adları, `core`/`wiki`/`history`/`full` profilleri, Zod girdi şemaları, 10 alanlı `structuredContent` envelope'u (`schemaVersion: "2.0"`) ve 15 maddelik hata kataloğu %100 korunur.
  - CLI bayrakları (`causoryn mcp|setup|doctor`, `--tool-profile`, `--output-schema`, `--allow-cwd`, `--auto-data-dir`, `--data-dir`) ve `CAUSORYN_CONFIG` şeması korunur.
  - SQLite şeması (`user_version = 6`), streaming SHA-256 snapshot kimlikleri (`computeStreamingSnapshotId`) ve deterministic export baytları korunur.

### 8. 5 Dalgalı Geçiş Planı (Wave 0 – Wave 4)

| Dalga | Odak | Başlıca Teslimatlar ve Çıkış Kapısı |
|---|---|---|
| **Wave 0** | **Mekanik Koruma Duvarları ve Politika** | `tsconfig.json` içinde eksik `contracts`/`preflight`/`verification` proje referanslarının tamamlanması; ESLint derin-import yasağı, halka `no-restricted-imports` sınırları ve `max-lines: 500` ratchet allowlist'i; `scripts/check-file-size.mjs` + CI adımı; `.causoryn/architecture.rules.yaml` ve Wave-1 sızıntıları için tarihli `.causoryn/architecture.baseline.yaml`; ADR-014. |
| **Wave 1** | **Domain Portları, Markalı Tipler ve Ring 1/2 Ayrıştırması** | `@causoryn/domain/ports` ve 4 markalı tipin (`CanonicalRootPath`, `RelativePath`, `SnapshotId`, `WorkspaceId`) eklenmesi; `storage-sqlite -> graph` ve `indexing -> adapters/*` bağımlılıklarının kaldırılması; `packages/mcp-server/src/composition/` + `src/index-worker-entry.ts` bileşim kökünün kurulması; `.causoryn/architecture.baseline.yaml` istisnalarının ve ESLint Wave-1 ratchet yorumlarının silinmesi. |
| **Wave 2** | **TS Üretim Dosyası Parçalama ve Workspace I/O Konsolidasyonu** | 500 kod satırını aşan TS dosyalarının tek-sorumluluklu modüllere bölünmesi, `@causoryn/workspace` I/O konsolidasyonunun tamamlanması ve ESLint `max-lines` ratchet allowlist'inin eritilmesi. |
| **Wave 3** | **Native Sidecar Worker Parçalama** | `native/{roslyn-worker,python-worker,go-worker,rust-worker}` içindeki 500 kod satırını aşan kaynak dosyaların modüler parçalara ayrılması ve `scripts/check-file-size.mjs` allowlist'inin sıfırlanması. |
| **Wave 4** | **Son Ratchet Temizliği ve Tam Sıkılık** | Kalan tüm TS/native allowlist ve baseline istisnalarının kaldırılması, tam repo genelinde sıfır istisnalı Onion kuralı ve `<= 500` satır kapısının doğrulanması. |

## Sonuçlar

1. **Çift katmanlı mimari denetim:** Geliştirme anında ESLint + TypeScript proje referansları, doğrulama ve CI aşamasında ise Causoryn'in kendi `architecture.rules.yaml` politikası ve `check:file-size` kapısı aynı mimari kuralları zorlar (kendi kendini köpek mamasıyla test etme / dogfooding).
2. **Küçülen istisna yüzeyi:** Wave-1 borçları (`.causoryn/architecture.baseline.yaml`) ve büyük dosya listeleri yalnızca açık sahip, tarih ve gerekçe ile geçici olarak yaşar; küçülen dosyalar listeden çıkarılmadıkça `check-file-size.mjs` veya baseline denetimi eski girişi yakalar.
3. **Sıfır dış kırılma:** Wave 0–4 boyunca kullanıcılar, host eklentileri ve MCP istemcileri aynı CLI, profil, envelope ve deterministik graf sözleşmesini görür.

## Gerekçe

- **Neden TypeScript-native Onion + Portlar?** Bağımlılık tersine çevrimini `packages/domain/ports` üzerinden arayüzlerle kurmak, çalışma zamanı katmanı eklemeden ve `esbuild` bundle boyutunu büyütmeden Ring 1 test edilebilirliğini artırır; sahte (in-memory) test çiftleri doğrudan port sözleşmelerini uygular.
- **Neden 500 kod satırı sınırı?** Çok bin satırlık tekil dosyalar (monolith analyzer/service modülleri) inceleme, etki analizi ve paralel ajan çalışmasını zorlaştırır; boş/yorum satırlarını hariç tutan 500 satırlık sınır, belgelenmiş yorum ve docstring kalitesinden ödün vermeden modülerliği teşvik eder.
- **Neden açık bileşim kökü?** Gerçekte bileşim yapan `packages/mcp-server` katmanını eski soyut sınır metniyle çelişir bırakmak yerine, bileşimi `src/composition/` ve `src/index-worker-entry.ts` içinde görünür ve denetlenebilir kılmak mimari dürüstlük ilkesine uygundur.

## Uygulama ve Doğrulama

| Kontrol | Neyi kanıtlar | Nerede |
|---|---|---|
| TypeScript çözüm referansları | 17 workspace projesinin tamamı `tsc -b` ve `npm run typecheck` ile derlenir | `tsconfig.json`, `tsconfig.typecheck.json` |
| ESLint halka & boyut kuralları | Derin import yasağı (`@causoryn/*/src/**`, `@causoryn/*/dist/**`), halka `no-restricted-imports` sınırları ve `max-lines: 500` ratchet'i | `eslint.config.js`, `tests/architecture-guardrails.test.ts` |
| Native dosya boyutu kapısı | `native/{roslyn,python,go,rust}-worker` üretim dosyaları `<= 500` kod satırı (Wave-3 ratchet allowlist'i ile; `*_test.go` hariç) | `scripts/check-file-size.mjs`, `.github/workflows/ci.yml` |
| Deklaratif mimari guard politikası | `no-module-cycles` + halka `forbidden-dependency` kuralları ve Wave-1 tarihli baseline istisnaları Causoryn guard motoruyla doğrulanır | `.causoryn/architecture.rules.yaml`, `.causoryn/architecture.baseline.yaml`, `tests/repo-architecture-policy.test.ts` |
| Gizlilik ve açık ağaç kapısı | Politika, baseline ve ADR belgelerinde kişisel yol, e-posta veya gizli dizin sızıntısı yoktur | `npm run secret-scan`, `node scripts/export-public-tree.mjs --verify-temp --ref HEAD` |

## İlgili Dokümantasyon

- [No-LLM Mimari Politikası](ADR-002-no-llm.md)
- [Causoryn Mimari Özeti](../architecture.md)
- [Uygulama Durumu](../implementation-status.md)
- [Güvenlik Denetimi](../security-pass.md)
