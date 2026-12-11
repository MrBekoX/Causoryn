# Causoryn'i ZCode'a (GLM) Bağlama (CLI Config + Plugin Pazaryeri)

> **Dil / Language:** **Türkçe** | [English](../en/hosts/zcode.md) · [Dokümantasyon Merkezi](../README.md) · [Uyumluluk Matrisi](../compatibility-matrix.md)

> **Durum:** Causoryn 0.6.0'ı yansıtır (11 araçlı varsayılan `core` araç profili; tüm hostlar için workspace başına tek ortak `graph.sqlite`). Etkileşimli ZCode masaüstü GUI kurulumu **`NOT RUN`** durumundadır (bkz. doğrulama bölümü). 0.6.0 için canlı host koşusu yoktur: canlı dört-host koşusu `NOT RUN` durumundadır ve 0.6.0'ı yalnızca otomatik CI kapsar.

> **Bu sayfa için kontrol edilen kaynaklar:** `packages/causoryn/src/{setup.ts,doctor.ts,cli.ts,runtime-stage.ts}`, `scripts/build-zcode-plugin.mjs`, `.github/workflows/release.yml`, kök `marketplace.json`, `.claude-plugin/marketplace.json`, `packages/causoryn/.zcode-plugin/plugin.json`, `packages/causoryn/scripts/plugin-mcp-launcher.mjs`, `integrations/zcode/.claude-plugin/marketplace.json`, `integrations/zcode/causoryn/{.zcode-plugin/plugin.json,README.md}`, `packages/mcp-server/src/{runtime-cli.ts,cli-stdio.ts,stdio.ts}`.

Causoryn, kod istihbaratı için yerel ve deterministik bir MCP sunucusudur. Hiçbir LLM veya ağ API çağrısı yapmaz. ZCode (GLM) üzerinde **iki kurulum yüzeyi** sunar:

1. **CLI kurulumu (önerilen):** `npx causoryn@0.6.0 setup --client zcode --yes`, `~/.zcode/cli/config.json` (`mcp.servers.causoryn`) ve `~/.zcode/skills/` dosyalarını yapılandırır.
2. **ZCode plugin pazaryeri:** release varlığı `causoryn-zcode-marketplace.json`; release zip'i `causoryn-zcode-plugin-<sürüm>.zip` dosyasını (npm paketinin dosyaları, SHA-256 ile sabitlenmiş) paketlenmiş `.zcode-plugin/plugin.json` ile kurar; sürüm, `plugin-mcp-launcher.mjs --expected-version` ile sabitlenir. Release varlıkları 0.4.0 ile başlar (bölüm 2). Depo pazaryeri ZCode'da **kurulmaz** (npm kaynağı listeler).

## Doğrulama durumu — masaüstü GUI (`NOT RUN`) ve otomatik şema/CLI testleri

- **Etkileşimli ZCode masaüstü GUI kurulumu: `NOT RUN`.** Masaüstü uygulaması plugin kurulumunu yalnızca GUI'de belgeler; pazaryeri ve kurulum adımları bunun yerine ZCode 3.18.2'nin paketlediği ajan modülünün (`resources/glm/zcode.cjs`, CLI `0.17.1`) `plugins` komutlarıyla, izole bir geçici profilde ölçüldü (bkz. bölüm 2). Modülün koduna göre masaüstü plugin yöneticisi **+** alanına girilen metni aynı pazaryeri ayrıştırıcısına verir (koddan çıkarım; GUI'de ölçülmedi). Otomatik doğrulama bir geliştiricinin gerçek ZCode masaüstü profilini hiçbir zaman değiştirmez; bu nedenle GUI içi kurulum ve GUI içinde `tools/list` gözlemi çalıştırılmadı.
- **Otomatik olarak doğrulananlar (0.3.0 kodu):** kök `marketplace.json`, paketlenmiş `packages/causoryn/.zcode-plugin/plugin.json`, monorepo geliştirme fikstürü (`integrations/zcode/.claude-plugin/marketplace.json` + `integrations/zcode/causoryn/`), izole bir geçici `$HOME` içinde paketlenmiş `setup` / `doctor` / `--uninstall` yaşam döngüsü (`~/.agents/mcp.json` fallback kopyası dahil) ve paketlenmiş `.tgz` üzerinden `stdio` el sıkışması (`tools/list`, `outputSchema` olmadan ve 15.000 karakterin altında tam olarak 11 core aracını döndürür). Test paketleri: `integrations/zcode/causoryn/test/plugin-package.test.ts`, `integrations/zcode/causoryn/test/plugin-dev-marketplace.test.ts`, `packages/causoryn/test/setup-and-doctor.test.ts`, `tests/causoryn-setup.test.ts`, `tests/causoryn-doctor.test.ts`, `tests/open-source-distribution.test.ts`. Release zip'i ve marketplace üreticisi ile release iş akışı denetimleri: `tests/zcode-plugin-zip.test.ts`, `tests/ci-workflow.test.ts`.

---

## 1. Birincil kurulum — tek komutluk CLI

```bash
# Planlanan değişiklikleri hiçbir şey yazmadan önizle
npx causoryn@0.6.0 setup --client zcode --dry-run

# ~/.zcode/cli/config.json (mcp.servers.causoryn) + ~/.zcode/skills/ yapılandır
npx causoryn@0.6.0 setup --client zcode --yes

# Salt okunur sağlık ve hizalama kontrolü
npx causoryn@0.6.0 doctor --client zcode

# Temiz kaldırma (mcp.servers.causoryn + 5 Causoryn skill'i)
npx causoryn@0.6.0 setup --client zcode --uninstall --yes
```

### `setup --client zcode` ne yapar (`packages/causoryn/src/setup.ts`)

1. **Kalıcı runtime sahnelemesi.** `setup` geçici bir konumdan (bir `_npx` önbellek dizini veya işletim sisteminin geçici dizini altındaki herhangi bir yer) çalıştığında paketi (derlenmiş bundle, indeksleme worker'ı, native sidecar worker kaynakları, skill'ler, manifestler) `~/.causoryn/` altındaki geçici bir dizine kopyalar ve bir rename ile `~/.causoryn/runtime` yerine geçirir. Böylece yapılandırılan giriş noktası, `npx` önbelleği temizlendikten sonra da geçerli kalır.
2. **Atomik `~/.zcode/cli/config.json` güncellemesi.** Dosya mevcutsa özgün hali önce `~/.zcode/cli/config.json.causoryn.backup` olarak kopyalanır (bu dosyanın üzerine daha sonra hiç yazılmaz; sonraki değişiklikler `config.json.causoryn.<timestamp>-<nonce>.backup` kopyaları oluşturur). Ardından dosya bu girdiyle atomik olarak yazılır (geçici dosya + rename, mevcut mod korunur, yeni dosyalar `0600`); diğer anahtarlar korunur:

   ```json
   {
     "mcp": {
       "servers": {
         "causoryn": {
           "type": "stdio",
           "command": "/path/to/node",
           "args": [
             "/home/you/.causoryn/runtime/scripts/causoryn.mjs",
             "mcp",
             "--allow-cwd",
             "--auto-data-dir",
             "--client",
             "zcode"
           ]
         }
       }
     }
   }
   ```

   `command`, `setup` komutunu çalıştıran Node.js'in (≥ 24) mutlak `process.execPath` değeridir.
3. **`~/.agents/mcp.json` fallback'inin korunması.** ZCode, yalnızca `~/.zcode/cli/config.json` içinde `mcp.servers` bulunmadığı sürece `~/.agents/mcp.json` (`mcpServers`) dosyasına fallback yapar; dolayısıyla `mcp.servers` oluşturulması bu sunucuları gizler. `setup`, `mcp.servers` nesnesini ilk kez oluşturduğunda ve `~/.agents/mcp.json` mevcutsa, `causoryn` dışındaki her girdiyi `mcp.servers` altına kopyalar; `command` alanı olup `type` alanı olmayan girdilere `type: "stdio"` ekler. Hatalı biçimli bir `~/.agents/mcp.json`, herhangi bir şey yazılmadan önce koşumu `cli/malformed-json` ile durdurur. Dosya link izlenmeden okunur: sembolik bir bağlantı (veya ev dizininin altında yolundaki link olan bir dizin), normal dosya olmayan ya da 1 MiB'tan büyük bir dosya, herhangi bir şey yazılmadan önce koşumu `cli/io-error` ile durdurur. Yalnızca dosyanın kendi sunucu adları kopyalanır; ayrılmış `__proto__`, `constructor` ve `prototype` adları (sunucu adı olarak da bir girdinin içindeki anahtar olarak da) asla kopyalanmaz ve atlanan sunucu adları setup çıktısında listelenir.
4. **Beş kanonik skill.** `causoryn`, `map-system`, `preflight-change`, `verify-change` ve `architecture-blueprint`, `~/.zcode/skills/<name>/SKILL.md` altına yazılır (`--no-skill` bunları atlar). `architecture-blueprint`, ZCode'un MCP kanıtlarından isteğe bağlı `annotations` taslağı hazırlamasına rehberlik eder; anotasyonsuz export için doğrudan `causoryn_export_documentation` çağırın ([mimari export sözleşmesi](../tool-contracts.md)). Skill'ler host modeli için rehber metinlerdir: bir skill'in andığı araç ancak etkin araç profili o aracı kaydediyorsa çağrılabilir. Setup'ın Causoryn'in kurduğunu kanıtlayamadığı mevcut bir `SKILL.md` (aynı adlı kendi skill'iniz ya da düzenlediğiniz bir Causoryn skill'i) korunur ve `skipped skill …` olarak raporlanır; kurulum kaydı `~/.causoryn/installed-skills.json` dosyasıdır ([CLI ve Konfigürasyon](../cli-and-configuration.md)).
5. **Temiz kaldırma.** `--uninstall`, `mcp.servers.causoryn` girdisini siler, boşalan `mcp.servers` nesnesini ve ardından boşalan `mcp` nesnesini kaldırır, sahipliği kanıtlanan Causoryn skill'lerini (düzenlenmiş veya yabancı bir `SKILL.md` korunur ve raporlanır) siler ve başka hiçbir host config'i referans vermiyorsa `~/.causoryn/runtime` dizinini kaldırır. `~/.agents/mcp.json` dosyasından kopyalanan sunucular `mcp.servers` içinde kalır.

Ortak davranış: ZCode, `~/.zcode` veya `~/.zcode/cli/config.json` mevcutsa algılanmış sayılır; `--yes` (ve `--dry-run`) olmadan etkileşimli bir terminal `Continue? [y/N]` diye sorar, etkileşimsiz bir kabuk ise "confirmation required" hatasıyla durur; aynı ikinci koşum `noop` raporlar; geçersiz JSON veya nesne olmayan `mcp` / `mcp.servers` değerleri koşumu `cli/malformed-json` ile durdurur; sembolik bağlantı hedefleri reddedilir; `setup` başarıda `0`, hiçbir host algılanmadığında ve hiçbiri adlandırılmadığında `1`, hatada `2` ile çıkar.

### `doctor` kontrolleri

`causoryn doctor` salt okunurdur. ZCode için `~/.zcode/cli/config.json` dosyasını ayrıştırır, boş olmayan bir `command` içeren `mcp.servers.causoryn` girdisini arar, `command` bir Node binary'si olduğunda giriş script'inin varlığını denetler ve beş skill'i kontrol eder. Host durumu `OK`, `WARN`, `NOT-CONFIGURED` veya `ERROR` olur. `doctor` ayrıca Node.js ≥ 24, runtime dosyaları ve `dotnet` / `python` / `go` / `cargo` araç zincirlerini kontrol eder (eksik olanlar `l0-l1-fallback` olarak raporlanır: o dil için dosya düzeyinde analiz). Genel sonuç `HEALTHY`, `DEGRADED`, `NOT CONFIGURED` veya `UNHEALTHY` olur ve çıkış kodu yalnızca `HEALTHY` için `0`'dır. macOS ve Linux'ta tavsiye niteliğindeki `[npx Launch]` bölümü (`--json` içinde `npxLaunch`), Causoryn girdisi sunucuyu `npx`, `npm exec` veya `npm x` ile başlatan seçili host'ları listeler: npm böyle bir komutu, projenin `node_modules/.bin` dizini ile başlayan bir `PATH` üzerinde aradığı çıplak bir `sh` ile başlatır; bu yüzden kötü niyetli bir deponun `node_modules/.bin/sh` dosyası Causoryn başlamadan önce çalışır. Genel sonucu veya çıkış kodunu değiştirmez ve Windows'ta atlanır.

---

## 2. ZCode plugin pazaryeri (release zip'i + `.zcode-plugin/plugin.json`)

ZCode npm plugin kaynaklarını kurmaz. Deponun pazaryerleri (ZCode'un kök `marketplace.json` dosyasından önce okuduğu `.claude-plugin/marketplace.json` ve kök `marketplace.json`) Claude Code için `{ "source": "npm", "package": "causoryn", … }` listeler; ZCode bu girdiyi `Plugin source is recognized but not supported in this runtime: npm` ile reddeder. Bu nedenle 0.4.0'dan itibaren her GitHub release'i, release iş akışında aynı paketlenmiş npm tarball'undan üretilen (`scripts/build-zcode-plugin.mjs`) iki ZCode'a özel varlık taşır:

- `causoryn-zcode-plugin-<sürüm>.zip`: `causoryn-<sürüm>.tgz` dosyasının tam olarak aynı dosyaları; düz yapı (`.zcode-plugin/plugin.json` zip kökünde), sıralı girdiler, sabit zaman damgaları ve yalnızca normal dosyalar; iki kez üretmek aynı baytları verir;
- `causoryn-zcode-marketplace.json`: `causoryn` adlı, tek plugin'i `causoryn` olan bir pazaryeri; kaynağı `{ "source": "url", "type": "zip", "url": "https://github.com/MrBekoX/Causoryn/releases/download/v<sürüm>/causoryn-zcode-plugin-<sürüm>.zip", "sha256": "<zip'in SHA-256 değeri>" }`.

**sha256 denetimi.** ZCode zip'i indirir, SHA-256 değerini hesaplar ve değer manifestteki `sha256` ile aynı değilse zip'i açmayı reddeder (`Plugin zip sha256 mismatch: expected=…, actual=…`); bu durumda hiçbir şey kurulmaz. Bağlantı (link) olan zip girdilerini de reddeder. İki dosya da release'in `SHA256SUMS.txt` dosyasında listelenir ve build provenance attestation'ı kapsamındadır; release iş akışı, hiçbir şey yayımlamadan önce manifestin tam olarak o release'in zip'ini sabitlediğini denetler.

**ZCode'da kurulum:**

1. Pazaryeri dosyasını yeni ve boş bir klasöre indirin. ZCode, yerel bir pazaryeri dosyasını içeren klasörün tamamını kendi pazaryeri dizinine kopyalar; bu yüzden başka dosyalar içeren bir klasör (ör. İndirilenler) kullanmayın:

   ```bash
   mkdir causoryn-zcode && cd causoryn-zcode
   curl -fsSLO https://github.com/MrBekoX/Causoryn/releases/latest/download/causoryn-zcode-marketplace.json
   ```

   `latest`, ön sürüm olmayan en yeni release'e çözümlenir. Sabit bir sürüm için bunun yerine `https://github.com/MrBekoX/Causoryn/releases/download/v<sürüm>/causoryn-zcode-marketplace.json` dosyasını indirin. Windows'ta `curl.exe -fsSLO <URL>` veya `Invoke-WebRequest -Uri <URL> -OutFile causoryn-zcode-marketplace.json` aynı işi yapar.
2. ZCode'da **Settings → Plugin Management → Discover → +** yolunu açın ve indirilen `causoryn-zcode-marketplace.json` dosyasının tam yolunu girin (yerel bir `.json` dosyasının yolu dosya pazaryeri olarak eklenir).
3. `causoryn` pazaryerinden **causoryn**'i kurun. ZCode release zip'ini indirir, sha256 değerini denetler ve plugin'i `~/.zcode/cli/plugins/cache/causoryn/causoryn/<sürüm>/` altına kurar.

**GitHub deposunu veya bir GitHub URL'sini ZCode pazaryeri olarak eklemeyin:**

- `https://github.com/MrBekoX/Causoryn` (veya `MrBekoX/Causoryn`), tek girdisi npm kaynağı olan depo pazaryerini ekler; buradan `causoryn` kurulumu `Plugin source is recognized but not supported in this runtime: npm` ile başarısız olur.
- ZCode, yukarıdaki release indirme URL'leri dahil her `https://github.com/<sahip>/<depo>/…` adresini bir git deposu sayar: `…/causoryn-zcode-marketplace.json.git` adresini klonlamaya çalışır (`PATH` üzerinde git yoksa `System Git is required for plugin source …` ile durur). Dosyanın önce indirilip yerel yoluyla eklenmesinin nedeni budur.

Pazaryeri olmadan `npx causoryn@0.6.0 setup --client zcode --yes` (bölüm 1) ZCode'u doğrudan yapılandırır. GitHub release'inde ZCode varlıkları bulunmayan 0.3.2'nin kendisini kurmanın yolu da budur.

**ZCode 3.18.2 üzerinde ölçüldü** (paketli ajan modülü, CLI `0.17.1`, izole geçici profilde `plugins marketplace add` / `plugins install`; oturum açma ve model çağrısı yok; yerelde paketlenmiş bir 0.3.2 paketi, ZCode'un düz HTTP'ye izin verdiği `127.0.0.1` üzerinden sunuldu; gerçek ZCode profili önce ve sonra bayt bayt aynıydı):

| Durum | Sonuç |
|---|---|
| Release biçimindeki manifest URL ile eklendi, ardından `causoryn` kuruldu | `causoryn@causoryn (0.3.2)` kuruldu: plugin önbelleği tarball'un 216 dosyasının tamamını bayt bayt aynı tutar, `.zcode-plugin/plugin.json` ve `dist/mcp-server.mjs` dahil; 5 skill ve `causoryn` MCP sunucusu kaydedildi, tanılama yok |
| Manifest ve zip, her biri iki çapraz-origin `302` yönlendirmesinin arkasında | Aynı sonuç |
| Manifest bir klasöre indirildi ve yerel yoluyla eklendi | Aynı sonuç; klasördeki diğer dosyalar ZCode'un pazaryeri dizinine kopyalandı |
| Zip kaynağı, yanlış `sha256` ile v0.3.2 GitHub release varlığını gösteriyor | ZCode GitHub'ın yönlendirmesini izledi, varlığı indirdi ve reddetti: `Plugin zip sha256 mismatch` (`actual` değeri o varlığın yayımlanmış SHA-256'sı); hiçbir şey kurulmadı |
| `https://github.com/MrBekoX/Causoryn/releases/latest/download/causoryn-zcode-marketplace.json` (ve `…/download/v0.3.2/…`) | Git deposu sayıldı: `System Git is required for plugin source …causoryn-zcode-marketplace.json.git` |
| `https://github.com/MrBekoX/Causoryn` | Pazaryeri eklendi; `causoryn` kurulumu başarısız: `Plugin source is recognized but not supported in this runtime: npm` |

Gerçek release'ten kurulum (2026-12-04, ZCode CLI 0.17.1, yayımlanmış 0.5.2): plugin gerçek GitHub sürüm pazar yerinden kuruldu; kurulan 265 dosya npm paketiyle bayt bayt aynıydı ve manifest biçimli sunucu `computeInvoiceTotal`'ı buldu. Daha önce 0.4.0 yerel build'inin release zip'i (216 dosya), 0.5.0 yerel build'inin zip'i ve 0.5.3 dal paketinin yerel zip'i (242 dosya, paketle aynı) de kuruldu; 0.5.3 dal paketinde manifest biçimli sunucu C# L2 ve tanı döndürdü.

El ile stdio koşusu (2026-12-06, ZCode CLI 0.17.1, uygulama 3.18.2, entegrasyon dalı build'i `4906b68`, yayımdan önce; tarball sha256 `707d79fffcbf218cafba4e540fab4f77e2c259bd1797ab6cb2f80ef205fd240b`): tarball'dan üretilen yerel release biçimli zip kuruldu ve kurulan 276 dosya tarball ile aynıydı. Sunucu manifestin argümanlarıyla elle başlatılıp stdio ile sürüldü: `tools/list` 11 araç verdi; `causoryn_status`, `causoryn_find_symbols`, `causoryn_preflight_change` ve `causoryn_verify_change` Express + OpenAPI örnek projesinde Claude Code, Codex ve `agy` ile aynı sonuçları verdi (ayrıntı: [Claude Code](claude-code.md) sayfasındaki 2026-12-06 satırı). Bu bir ZCode model oturumu değildir. Aynı kurulum, SDK v2 dal build'i `b75527a` ile de yapıldı (tarball sha256 `77e052cfbb74afd7c64f28b97d941f47e149dde903614cf5859045db22b9e779`): release biçimli zip'ten kurulan 276 dosya tarball ile aynıydı ve kurulu sunucu elle iki dönemde de sürüldü: ham `initialize` ve ham `server/discover` + `subscriptions/listen` + `tools/list`. İkisi de geçti: 11 araç; tam akış `targetFiles: ["src/app.ts"]` için 2 `contractChecks` (`produces` / `verified`) ve 2 `response-property-type-changed` `breaking_candidate` kaydıyla `blocking_findings` verdi. Gözlemler (ürün iddiası değil): sistem Node 24.16.0 ile ZCode CLI kurmadan 0 koduyla çıkar; yaklaşık 1 MB üstü bir zip girdisinde takılır ve yayımlanmış v0.5.3 zip'i de aynısını yapar. ZCode uygulamasının kendi çalışma zamanıyla (`ELECTRON_RUN_AS_NODE=1` ile `ZCode.exe`, Node 24.21.0) kurulum çalışır. Etkileşimsiz `plugins uninstall` için `--force` gerekir.

Ölçülmeyenler: masaüstü GUI'nin **+** iletişim kutusu (`NOT RUN`), bir ZCode model oturumunda araç çağrısı (model oturumu `NOT RUN`) ve ZCode uygulamasının hangi protokol dönemini seçtiği (`NOT RUN`).

Paketlenmiş `packages/causoryn/.zcode-plugin/plugin.json`, skill'leri taşır (`"skills": "skills"`) ve sunucuyu şöyle bağlar:

```json
{
  "mcpServers": {
    "causoryn": {
      "type": "stdio",
      "command": "node",
      "args": [
        "${ZCODE_PLUGIN_ROOT}/scripts/plugin-mcp-launcher.mjs",
        "--expected-version",
        "0.6.0",
        "--project-dir",
        "${ZCODE_PROJECT_DIR}",
        "--allow-cwd",
        "--auto-data-dir",
        "--client",
        "zcode"
      ],
      "cwd": "${ZCODE_PLUGIN_ROOT}"
    }
  }
}
```

`plugin-mcp-launcher.mjs`, iç içe bir `npx` süreci başlatmadan kurulu `package.json` dosyasının tam olarak `--expected-version` sürümündeki `causoryn` olduğunu (ve tanımlıysa `CAUSORYN_EXPECTED_VERSION` ile uyuştuğunu) denetler; herhangi bir uyuşmazlıkta veya bundle eksikse `stderr` üzerine `[causoryn-launcher]` mesajı yazarak `2` ile çıkar; aksi halde `dist/mcp-server.mjs` modülünü doğrudan import eder. `node` analiz edilen projede değil, plugin kökünde başlar (`cwd: ${ZCODE_PLUGIN_ROOT}`); proje `--project-dir ${ZCODE_PROJECT_DIR}` olarak gelir. Başlatıcı bu değeri yalnızca var olan bir dizine giden tam nitelikli yerel bir yol olarak kabul eder (UNC/aygıt yolu, NUL ve genişletilmemiş `${…}` yok), bundle yüklenmeden hemen önce o dizine geçer ve bayrağı sunucuya iletmez; böylece `--allow-cwd` proje kökü güvenlik denetimini uygulamaya devam eder. Başka her değer `stderr` üzerinde bir `[causoryn-launcher] --project-dir ignored (…)` notuyla yok sayılır; sunucu bu durumda `--allow-cwd`'nin reddettiği plugin kökünde başlar ve MCP `roots/list` bekler.

### ZCode ortam değişkenleri ve güvenlik sınırları

- **`ZCODE_PLUGIN_ROOT`:** eklentinin salt okunur kurulum kökü. `deriveForbiddenPluginDirs` (`packages/mcp-server/src/runtime-cli.ts`), `ZCODE_PLUGIN_ROOT` veya `~/.zcode/plugins` dizinlerinin analiz edilen bir proje kökü olarak yetkilendirilmesine hiçbir zaman izin vermez.
- **`ZCODE_PROJECT_DIR`:** `--project-dir` olarak geçirilen etkin proje dizini (başlatıcı, sunucu başlamadan önce bu dizine geçer). `--allow-cwd`, bu dizini yetkilendirmeden önce `inspectProjectRootSafety` ile denetler. Reddedilen adaylar arasında UNC ve aygıt yolları, dosya sistemi kökleri, `$HOME` ve üst dizinleri, işletim sistemi dizinleri, hassas dizinler (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.claude`, `~/.codex`, `~/.zcode`), eklenti kurulum dizinleri ve Causoryn veri dizinleri bulunur. Dizin reddedildiğinde sunucu yetkili bir kök olmadan başlar ve istemcinin MCP `roots/list` üzerinden bildirdiği ilk güvenli `file://` köke bağlanır (`notifications/roots/list_changed` bildiriminde de); o zamana kadar workspace araçları `WORKSPACE_NOT_AUTHORIZED` döner.
- **`ZCODE_PLUGIN_DATA`:** ZCode diğer tüm host'larla aynı taban veri dizinini (`--data-dir` > `~/.causoryn`) kullanır; böylece tüm host'lar workspace başına tek bir indeksi paylaşır. `ZCODE_PLUGIN_DATA` yalnızca `~/.causoryn` oluşturulamadığında veya yazılamadığında yedek olarak kullanılır; ayarlandığında mutlak bir yol olmalıdır (UNC/aygıt yolları reddedilir) ve kullanılmasa bile doğrulanır. İndeksi `ZCODE_PLUGIN_DATA` altında bulunan mevcut ZCode kullanıcıları bir kez yeniden indeksler. Causoryn herhangi bir şey oluşturmadan önce veri dizininin yetkili tüm workspace'lerin kesinlikle dışında olduğunu doğrular; analiz edilen kaynak ağaca hiçbir zaman yazılmaz.

---

## 3. Araç profilleri, paylaşılan veri dizini ve ilk çalıştırma

**Araç profilleri.** Sunucu `core` profiliyle başlar: 11 araç (`causoryn_status`, `causoryn_map_system`, `causoryn_find_symbols`, `causoryn_get_symbol_context`, `causoryn_trace`, `causoryn_get_agent_context`, `causoryn_preflight_change`, `causoryn_verify_change`, `causoryn_contracts`, `causoryn_get_evidence`, `causoryn_export_documentation`); `outputSchema` varsayılan olarak `tools/list` yanıtından çıkarılır (`--output-schema full` ekler; yanıtlar her iki durumda da doğrulanır).

| Profil | Ekledikleri |
|---|---|
| `wiki` | 8 `causoryn_wiki_*` aracı (not ve alias yazan `causoryn_wiki_annotate` dahil) |
| `history` | `causoryn_compare_architecture`, `causoryn_architecture_timeline` |
| `insights` | `causoryn_insights` (ölü kod, bağımlılık kullanımı, rename ve silme önizlemeleri) ve `causoryn_git_insights` (churn, değişim bağlaşımı, CODEOWNERS sahipliği); profil 11 core araç artı bu 2 araçtır (13 araç) |
| `full` | 29 legacy aracın tamamı ile `causoryn_status`, `causoryn_trace`, `causoryn_contracts` ve 2 insights aracı (34 araç); yerini yenisine bırakan legacy araçlar deprecation notu taşır |

Profiller virgülle birleştirilir (`wiki,history`). Öncelik `--tool-profile` > `CAUSORYN_TOOL_PROFILE` > `CAUSORYN_CONFIG.toolProfile` > `core` şeklindedir; verilen her değer doğrulanır ve bilinmeyen bir ad sunucuyu başlangıçta durdurur.

- **`setup` tarafından yazılan girdi:** `npx causoryn@latest setup --client zcode --tool-profile wiki,history --yes` çalıştırın ya da elle `~/.zcode/cli/config.json` içindeki `mcp.servers.causoryn.args` dizisine `"--tool-profile", "wiki,history"` ekleyin. `setup` yeniden çalıştırıldığında girdinin `env` nesnesi, `--tool-profile` ve `--output-schema` argümanları ve eklediğiniz diğer anahtarlar korunur; profili değiştirmek için `setup --tool-profile <list>` verin.
- **Geliştirme fikstürü (çıplak giriş noktası, CLI bayrağı yok):** fikstür manifestinin `env` bloğuna `"CAUSORYN_TOOL_PROFILE": "full"` ekleyin.
- **Pazaryeri eklentisi:** manifest kurulu eklentinin içinde bulunur ve düzenlenmemelidir. ZCode'un `CAUSORYN_TOOL_PROFILE` değişkenini kendi ortamından eklenti sunucularına aktarıp aktarmadığı doğrulanmadı; varsayılan dışı bir profile ihtiyacınız varsa CLI kurulum yolunu kullanın.

**Paylaşılan veri dizini.** `--auto-data-dir` ile indeks `<base>/workspaces/<slug>-<hash12>/graph.sqlite` altında, export çıktısı ise `.../exports/` altında bulunur; taban dizin önceliği ZCode dahil her host için `--data-dir` > `~/.causoryn` şeklindedir (`ZCODE_PLUGIN_DATA` yalnızca `~/.causoryn` kullanılamadığında yedek). Bu yüzden tüm hostlar workspace başına tek bir veritabanını paylaşır; `--client zcode` yalnızca tanılama etiketidir (`build_leases.host_label`) ve `build_leases` tek yazıcı kilidi (lease), iki sürecin aynı anda snapshot yayımlamasını engeller. 0.3.0 öncesi sürümlerden kalan host başına `graph-<client>.sqlite` dosyaları eksik bir `graph.sqlite`'a bir kez kopyalanır (en yeni geçerli olan) ve `causoryn doctor`'ın listelemesi için yerinde bırakılır. Dizinler `0700` olarak oluşturulur.

**İlk çalıştırma.** İndeksleme bir `worker_threads` worker'ında çalışır. Paketlenmiş giriş noktasında (CLI kurulumu ve pazaryeri eklentisi), ilk indeks yayımlanmadan önce yapılan bir araç çağrısı en fazla `CAUSORYN_INDEX_WAIT_MS` (varsayılan `15000`; `0` = hiç beklenmez) kadar bekler, ardından `data.status: "indexing"`, `jobId`, `progress` ve `retryAfterMs` ile `status: "partial"` döner; `causoryn_status` ise hemen yanıt verir.

---

## 4. Monorepo geliştirme fikstürü (`integrations/zcode/`)

Kaynak checkout'tan test eden katkıcılar için `integrations/zcode/`, yerel bir geliştirme pazaryeri (`integrations/zcode/.claude-plugin/marketplace.json` içinde `causoryn-dev`, plugin kaynağı `./causoryn`) ve tek yönlendirme skill'i `skills/map-system/SKILL.md` ile gelen `integrations/zcode/causoryn/.zcode-plugin/plugin.json` eklenti fikstürünü sağlar.

```bash
# Deterministik bundle'ı derle: bundle-manifest.json (41 girdi) + mcp-server.mjs +
# index-worker.mjs + tree-sitter-worker.mjs + tree-sitter/ + mcp-server.mjs.LEGAL.txt + vendored node_modules/better-sqlite3/
npm run build:bundle --workspace packages/mcp-server
```

Fikstür manifesti derlenmiş monorepo bundle'ını başlatır ve kullanıcı konfigürasyonunu ona `CAUSORYN_CONFIG` olarak iletir (alıntı):

```json
{
  "userConfig": {
    "config_json": {
      "type": "string",
      "default": "{\"allowRoots\":[]}"
    }
  },
  "mcpServers": {
    "causoryn": {
      "type": "stdio",
      "command": "node",
      "args": [
        "${CLAUDE_PLUGIN_ROOT}/../../../packages/mcp-server/dist/mcp-server.mjs"
      ],
      "cwd": "${CLAUDE_PLUGIN_ROOT}",
      "env": {
        "CAUSORYN_CONFIG": "${user_config.config_json}"
      }
    }
  }
}
```

- Bundle, `mcp-server.mjs` ile yanındaki vendored `node_modules/better-sqlite3/` dizininden oluşur (native `.node` prebuild'leri satır içine gömülemez); bu yüzden `packages/mcp-server/dist/` dizininin tamamı bir arada kalmalıdır.
- Bu çıplak giriş noktası hiçbir CLI bayrağı okumaz. Varsayılan `{"allowRoots":[]}` fail-closed'dır: bir kök beyan edilene kadar workspace araçları `WORKSPACE_NOT_AUTHORIZED` döner; örneğin `{"allowRoots":["/path/to/your-project"],"workspaceId":"my-app"}`. `storage.dataDbPath` olmadan graph bellekte tutulur.
- Manuel masaüstü GUI adımları (`integrations/zcode` dizinini **Settings → Plugin Management → Discover → +** üzerinden ekleme ve `userConfig.config_json` ayarlama) `integrations/zcode/causoryn/README.md` içinde belgelenmiştir. Yukarıda belirtildiği gibi, etkileşimli GUI koşumu otomatik test paketlerinde `NOT RUN` durumundadır.

## 5. `stdout` / `stderr` hijyeni

`causoryn.mjs mcp`, `plugin-mcp-launcher.mjs` ve çıplak `mcp-server.mjs` genelinde `stdout` **yalnızca JSON-RPC 2.0 MCP çerçevelerini** taşır. Tüm tanılama ve başlangıç logları `[causoryn]` veya `[causoryn-launcher]` önekiyle `stderr` üzerine gider; böylece ZCode'un `stdio` taşıması temiz kalır.

## 6. Sorun giderme

| Belirti | Neden ve çözüm |
|---|---|
| `~/.agents/mcp.json` içindeki sunucular ZCode'da kullanılamıyor | ZCode, `~/.agents/mcp.json` dosyasını yalnızca `mcp.servers` yokken okur. `setup` bu girdileri yalnızca `mcp.servers` nesnesini kendisi oluşturduğunda kopyalar; `mcp.servers` zaten varsa girdileri elle içine kopyalayın. |
| `setup`, `cli/malformed-json` ile duruyor | `~/.zcode/cli/config.json` veya `~/.agents/mcp.json` geçerli JSON değil ya da `mcp` / `mcp.servers` bir nesne değil. Dosyayı düzeltin veya `.causoryn.backup` yedeğini geri yükleyin; hiçbir şey yazılmadı. |
| `doctor`, giriş script'i için `ERROR` gösteriyor | `~/.causoryn/runtime` veya özgün kurulum silinmiş. `npx causoryn@0.6.0 setup --client zcode --yes` komutunu yeniden çalıştırın. |
| `setup`, `skipped skill <name>: … was not created by Causoryn` (veya `… was changed after Causoryn installed it`) raporluyor | Causoryn skill adına sahip, setup'ın kendisinin kurduğunu kanıtlayamadığı bir `SKILL.md` var: kendi skill'iniz ya da düzenlediğiniz bir Causoryn skill'i. Dosya korundu. Olduğu gibi bırakın ya da başka yere taşıyıp Causoryn'in sürümünü kurmak için setup'ı yeniden çalıştırın. |
| `setup`, `Refusing to use <dir>: it is writable by other users` veya `… it is owned by another user` ile duruyor | POSIX'te mevcut bir `~/.causoryn`, sahnelenen runtime'ı ve skill kurulum kaydını tuttuğu için size ait olmalı ve grup veya diğerleri tarafından yazılabilir olmamalıdır. `chmod go-w ~/.causoryn` çalıştırın ya da dizini silin veya kullanıcınıza verin, ardından setup'ı yeniden çalıştırın; hiçbir şey değiştirilmedi. |
| `setup`, `<file> changed while setup was running, so it was left as it is` ile duruyor | Setup'ın değiştirmeyi veya kaldırmayı planladığı bir skill dosyası koşum sırasında değişti (örneğin onay istemi açıkken) ve olduğu gibi bırakıldı. Setup'ı yeniden çalıştırın. |
| `setup`, `Refusing to read the ZCode fallback config …` ile duruyor | `~/.agents/mcp.json` sembolik bağlantı, normal bir dosya değil veya 1 MiB'tan büyük (yolundaki link olan bir dizin `Refusing to read through a symbolic link or junction …` olarak raporlanır). Normal bir dosyayla değiştirin ya da sunucularını `~/.zcode/cli/config.json` içindeki `mcp.servers` altına elle ekleyin, ardından setup'ı yeniden çalıştırın. |
| `[causoryn-launcher]` sürüm uyuşmazlığı (çıkış `2`) | Kurulu eklenti paketi `--expected-version` ile eşleşmiyor. Eklentiyi güncelleyin veya yeniden kurun. |
| `causoryn` kurulumu `Plugin source is recognized but not supported in this runtime: npm` ile başarısız oluyor | Pazaryeri olarak GitHub deposu eklenmiş. O `causoryn` pazaryerini kaldırın ve yerine release pazaryeri dosyasını ekleyin (bölüm 2). |
| Pazaryeri eklenirken `System Git is required for plugin source …causoryn-zcode-marketplace.json.git` (veya bir git klonlama hatası) | Bir GitHub URL'si girilmiş; ZCode bunu git deposu sayar. Dosyayı indirip yerel yolunu ekleyin (bölüm 2). |
| Kurulum `Plugin zip sha256 mismatch` ile başarısız oluyor | İndirilen zip, manifestin sabitlediği zip değil (değişmiş veya bozuk indirme ya da başka bir release'in manifesti). Pazaryeri dosyasını istediğiniz release'ten yeniden indirin; `sha256` değerini asla düzenlemeyin. |
| Sunucu başlangıçta "Unsupported Node.js version" ile çıkıyor | Node.js < 24. Node.js 24+ kurun ve `setup` komutunu yeniden çalıştırın. |
| Workspace araçları `WORKSPACE_NOT_AUTHORIZED` döndürüyor | `ZCODE_PROJECT_DIR` reddedildi (ya da başlatıcı `--project-dir` değerini yok saydı; `stderr` üzerindeki `[causoryn-launcher]` satırına bakın) ve `roots/list` üzerinden güvenli bir kök gelmedi ya da fikstürde `allowRoots` yok. Proje klasörünün kendisini ZCode'da açın veya kökü beyan edin. |
| Wiki veya history araçları `tools/list` içinde yok | Varsayılan `core` profili. Bkz. bölüm 3. |

## 7. Protokol dönemi

Causoryn, tek bir stdio sürecinden her iki MCP protokol dönemine de yanıt verir (2025 dönemi `initialize`, 2026-07-28 `server/discover`). Kurulu sunucu elle iki dönemde de sürüldü (bölüm: doğrulama durumu; ham stdio, ZCode uygulamasının kendisi değil). ZCode uygulamasının hangi dönemi seçtiği doğrulanmadı ve bu sayfa dönemi seçmek için bir ayar belgelemez.

ZCode `${ZCODE_PROJECT_DIR}` değerini `--project-dir` olarak geçirir; bu, roots isteğine dayanmayan açık bir bağlamadır. Bu olmadan 2026-07-28 bağlantısında `roots` yeteneğini bildiren bir istemciye, bir araç çağrısı içinde sorulur (`causoryn_get_capabilities` dışındaki her araç, ilk cevap uygulanana kadar; [CLI ve Konfigürasyon](../cli-and-configuration.md#34-dinamik-mcp-rootslist-bağlama)).

**Doğrulama durumu.** Kurulu sunucu `b75527a` build'inde elle stdio ile iki dönemde de geçti (2026-12-06). NOT RUN: ZCode uygulamasının protokol dönemi seçimi, uygulama içi model oturumu ve zaten açık olan ZCode masaüstü GUI koşusu.

## İlgili sayfalar

- [5 Dakikada Başlangıç (İngilizce)](../en/tutorial-5-minutes.md) · [CLI ve Konfigürasyon](../cli-and-configuration.md) · [MCP Araç Sözleşmeleri](../tool-contracts.md)
- [Uyumluluk Matrisi](../compatibility-matrix.md) · [English version](../en/hosts/zcode.md)
- Diğer host kılavuzları: [Claude Code](claude-code.md) · [Codex CLI](codex.md) · [Antigravity](antigravity.md)
- Monorepo fikstür referansı: `integrations/zcode/causoryn/README.md`
