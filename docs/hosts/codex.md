# Causoryn'i Codex CLI'a bağlama (`stdio` MCP)

> **Dil / Language:** **Türkçe** | [English](../en/hosts/codex.md) · [Dokümantasyon Merkezi](../README.md) · [Uyumluluk Matrisi](../compatibility-matrix.md)

> **Durum:** Causoryn 0.6.0'ı yansıtır (11 araçlı varsayılan `core` araç profili; tüm host'lar için workspace başına tek, paylaşılan `graph.sqlite`). Bayrakların tam başvurusu için [CLI ve Konfigürasyon](../cli-and-configuration.md), araç kataloğu için [MCP Araç Sözleşmeleri](../tool-contracts.md) sayfasına bakın. 0.6.0 için canlı host koşusu yoktur: canlı dört-host koşusu `NOT RUN` durumundadır ve 0.6.0'ı yalnızca otomatik CI kapsar.

> **Bu sayfa için denetlenen kaynaklar:** `packages/causoryn/src/{setup.ts,toml-patch.ts,doctor.ts,cli.ts}`, `packages/causoryn/.codex-plugin/{plugin.json,mcp.json}`, `packages/causoryn/scripts/{causoryn-plugin,causoryn-plugin.cmd,plugin-mcp-launcher.mjs}`, `.agents/plugins/marketplace.json`, `packages/mcp-server/src/{stdio.ts,cli-stdio.ts,runtime-cli.ts,config.ts}`, `packages/mcp-server/scripts/build-bundle.mjs`.

Causoryn, kod zekâsı (code intelligence) için yerel ve deterministik bir MCP sunucusudur. Hiçbir LLM veya ağ API çağrısı yapmaz. Claude Code'un aksine `codex mcp add` komutunun **proje ya da local scope'u yoktur**: kayıtlar kullanıcı genelindeki `~/.codex/config.toml` (veya `$CODEX_HOME/config.toml`) dosyasına gider. Geçici smoke koşuları için `causoryn-smoke` gibi ayrı bir ad kullanın ve ardından `codex mcp remove` ile temizleyin.

## Doğrulama kaydı

Canlı Codex CLI koşuları (`2026-11-30` ve `2026-12-01` satırları yayımlanmadan önce 0.4.0 ve 0.5.0'ın yerel build'leriyle, ilk `2026-12-04` satırı yayımlanmış 0.5.2 paketiyle, ikincisi 0.5.3 dal paketiyle, `2026-12-06` satırları yayımdan önce entegrasyon dalı ve SDK v2 dalı build'leriyle; önceki satırlar **0.3.0 öncesi** derlemelerle):

| Tarih | Codex CLI | Ne çalıştırıldı | Sonuç |
|---|---|---|---|
| `2026-11-08` | `codex-cli 0.163.0` | `codex mcp --help`, `codex mcp add --help`, `codex mcp list --help`, `codex mcp remove --help`; `causoryn@0.1.0` üzerinde elle `stdout` kontrolü | Sözdizimi doğrulandı; `stdout` 2 satır saf JSON-RPC taşıdı (`initialize` ve o sürümün 29 araçlık kataloğuyla `tools/list`) |
| `2026-11-10` | `codex-cli 0.163.0` | `codex mcp add causoryn-smoke` → `codex mcp list` (görünüyor) → `codex mcp remove` → `codex mcp list` (yok), monorepo bundle | Yaşam döngüsü doğrulandı; `config.toml` sonrasında yedekten geri yüklendi (bkz. bölüm 5.5'teki yeniden serileştirme notu) |
| `2026-11-19` | `codex-cli 0.169.0` | `codex plugin marketplace add` (kök `.agents/plugins/marketplace.json`), `codex mcp add` / `codex mcp list`, paketli `causoryn setup` | Pazaryeri kabul edildi; kayıt listelendi |
| `2026-11-30` | `codex-cli 0.172.0` | Sonraki sürümün yerel build'inden plugin, kullanıcının Codex profiline kuruldu (`codex plugin marketplace add` → `codex plugin add`), ardından örnek bir projede `codex exec` | Codex, plugin kökü başlatıcısı üzerinden `causoryn_find_symbols` ve `causoryn_get_symbol_context` çağırdı; proje araç çağrısının sandbox durumundan bağlandı ve cevap doğru dosyaları gösterdi. Eski bir Seçenek A `[mcp_servers.causoryn]` tablosu, kaldırılana kadar plugin sunucusunu gölgeledi (bölüm 7). Sonra plugin kaldırıldı |
| `2026-12-01` | `codex-cli 0.172.0` | yayımlanmadan önce 0.5.0'ın yerel build'inden plugin kullanıcının Codex profiline kuruldu (`codex plugin marketplace add` → `codex plugin add`), ardından örnek bir projede `codex exec` | Codex plugin kökü başlatıcısı üzerinden `causoryn_find_symbols`, `causoryn_get_symbol_context` ve `causoryn_map_system` çağırdı ve doğru dosyalarla cevap verdi; veri dizini Windows ACL denetiminden geçti. Sonra plugin ve marketplace kaldırıldı; `config.toml` bayt bayt aynı |
| `2026-12-04` | `codex-cli 0.173.0` | yayımlanmış `causoryn@0.5.2` paketi kullanıcının profilinde; örnek bir projede model oturumu | Codex `causoryn_find_symbols`, `causoryn_get_symbol_context` ve `causoryn_map_system` çağırdı ve doğru cevap verdi. Geri yükleme: `config.toml` bayt bayt aynı |
| `2026-12-04` | günlükte kayıtlı değil | 0.5.3 dal paketi (yayımdan önce), C# örnekli proje; kullanıcının profilinde model oturumu | Codex `TaxCalculator.Apply` ve Roslyn doğrulamalı çağıranını buldu ve `Generated.cs` tanısını raporladı. Geri yükleme: `config.toml` yedekle bayt bayt aynı |
| `2026-12-06` | `codex-cli 0.173.0` | entegrasyon dalı build'i `4906b68` (yayımdan önce; tarball sha256 `707d79fffcbf218cafba4e540fab4f77e2c259bd1797ab6cb2f80ef205fd240b`, bundle pin `2ba34308…`); plugin yerel marketplace'ten kullanıcının Codex profiline kuruldu; Express + OpenAPI örnek projesinde model oturumu: `causoryn_status`, `causoryn_find_symbols`, `causoryn_preflight_change`, bir düzenleme (`Order.total` `number` iken `string`) ve `checks: ["contracts"]` ile `preflightId` kullanan `causoryn_verify_change` | Plugin sunucusu 11 araç listeledi. `targetFiles: ["src/app.ts"]` ile preflight 2 `contractChecks` verdi (ikisi `produces` / `verified`); `getOrder` sembolüyle 0 verdi (belgelenmiş `app` alıcı sınırı: çapa dosyaya bağlanır). Verify `blocking_findings` verdi: contracts denetimi `evaluated`, 2 `response-property-type-changed` `breaking_candidate` drift kaydı |
| `2026-12-06` | `codex-cli 0.173.0` | SDK v2 dal build'i `b75527a` (yayımdan önce; tarball sha256 `77e052cfbb74afd7c64f28b97d941f47e149dde903614cf5859045db22b9e779`, bundle `aa371ac5…`); plugin yerel marketplace'ten kullanıcının Codex profiline kuruldu; aynı Express + OpenAPI örnek proje koşusu üç ortamda: varsayılan, `CODEX_MCP_PROTOCOL_VERSION=2026-07-28` ve `CODEX_MCP_PROTOCOL_VERSION=2025-11-25` | Dönem `RUST_LOG` ile ölçüldü: varsayılan olarak 2026-07-28; `CODEX_MCP_PROTOCOL_VERSION=2026-07-28` ile de 2026-07-28; `CODEX_MCP_PROTOCOL_VERSION=2025-11-25` ile YİNE 2026-07-28 (değişkenin etkisi olmadı). Workspace üç koşuda da `_meta["codex/sandbox-state"]` üzerinden bağlandı. Üç koşu da geçti: 11 araç; `targetFiles: ["src/app.ts"]` ile 2 `contractChecks` (`produces` / `verified`) ve 2 `response-property-type-changed` `breaking_candidate` kaydıyla `blocking_findings` |

> **Ölçüldü:** ikinci `2026-12-06` satırı protokol dönemini üç ortamda ölçer; ayrıntı [bölüm 8](#8-protokol-dönemi). Codex'in macOS ve Linux'ta canlı koşusu `NOT RUN` kalır.

Bu sayfada kullanılan 0.3.0 kod yollarının otomatik kapsamı: `tests/causoryn-setup.test.ts`, `tests/causoryn-doctor.test.ts`, `packages/causoryn/test/setup-and-doctor.test.ts` (izole geçici `$HOME`, TOML yaması), `tests/open-source-distribution.test.ts` (paketlenmiş `.tgz` handshake'i ve manifest paritesi) ve `tests/mcp-tool-surface-budget.test.ts` (core `tools/list` boyutu).

## Kurulum yolunu seçin

| Yol | Kimin için | Ne çalışır |
|---|---|---|
| **A. `npx causoryn@0.6.0 setup`** (önerilen) | Son kullanıcılar | Paketli giriş noktası `scripts/causoryn.mjs mcp --allow-cwd --auto-data-dir --client codex`; mutlak Node binary'siyle `config.toml` içine kaydedilir |
| **B. Codex plugin pazaryeri** | Plugin'leri tercih eden son kullanıcılar | `.codex-plugin/mcp.json` içinden plugin kökü başlatıcısı `./scripts/causoryn-plugin` (Windows'ta `scripts/causoryn-plugin.cmd`), kurulu plugin içinde başlatılır; proje, Codex'in araç çağrısındaki sandbox durumundan gelir |
| **C. Elle kayıt** (`codex mcp add` veya `config.toml`) | Kaynak checkout üzerinde çalışan katkıcılar | Monorepo bundle `packages/mcp-server/dist/mcp-server.mjs` (yalnızca `CAUSORYN_CONFIG` ile yapılandırılır) |

---

## 1. Seçenek A — Tek komutla kurulum

```bash
# Hiçbir şey yazmadan planlanan değişiklikleri önizleyin
npx causoryn@0.6.0 setup --client codex --dry-run

# $CODEX_HOME/config.toml içindeki [mcp_servers.causoryn] tablosunu yamalayın ve 5 skill'i ~/.agents/skills/ altına kurun
npx causoryn@0.6.0 setup --client codex --yes

# Salt okunur sağlık ve hizalama kontrolü
npx causoryn@0.6.0 doctor --client codex

# Temiz kaldırma ([mcp_servers.causoryn] ve alt tabloları + 5 Causoryn skill'i)
npx causoryn@0.6.0 setup --client codex --uninstall --yes
```

### `setup --client codex` neyi yazar

`setup` tam olarak şu tabloyu yazar (`packages/causoryn/src/toml-patch.ts` içindeki `renderCausorynSections`):

```toml
[mcp_servers.causoryn]
command = "/path/to/node"
args = ["/home/you/.causoryn/runtime/scripts/causoryn.mjs", "mcp", "--allow-cwd", "--auto-data-dir", "--client", "codex"]
startup_timeout_sec = 30
```

- **Hedef dosya:** `CODEX_HOME` tanımlıysa `$CODEX_HOME/config.toml`, değilse `~/.codex/config.toml` (`resolveEffectiveCodexHomeDir`). `doctor` aynı dosyayı okur. Bu dizin ya da dosya mevcutsa Codex algılanmış sayılır.
- **Cerrahi TOML yaması:** `codex mcp add`'in aksine `setup` dosyayı yeniden serileştirmez. Yorumlar, üst düzey anahtarlar, komşu `[mcp_servers.<other>]` tabloları ve `[mcp_servers.causoryn.tools.*]` onay alt tabloları olduğu gibi korunur (yalnızca tablolar arasındaki ardışık boş satırlar normalleştirilir) ve dosyanın satır sonu biçimi (`\n` veya `\r\n`) korunur. `[mcp_servers.causoryn]` içinde setup yalnızca `command`, `args` (`--tool-profile` ve `--output-schema` argümanlarınız korunarak) ve `startup_timeout_sec` alanlarını günceller; diğer her anahtar ve `[mcp_servers.causoryn.env]` tablosu değerini ve konumunu korur, güncel bir tablo yeniden yazılmaz.
- **`startup_timeout_sec = 30`**, soğuk Node.js + SQLite açılışına yeterli pay bırakır. Sizin ayarladığınız `30` veya daha yüksek bir değer olduğu gibi korunur; daha düşük veya kullanılamaz bir değer `30`'a yükseltilir ve setup çıktısı bunu belirtir.
- **Mutlak Node binary'si:** `command`, `setup`'ı çalıştıran Node.js'in `process.execPath` değeridir (Node.js ≥ 24 gerekir).
- **Kalıcı runtime:** `setup` bir `_npx` önbelleğinden ya da işletim sisteminin temp dizininden çalıştırıldığında paketi önce `~/.causoryn/runtime` altına kopyalar ve `args[0]`'ı oraya yönlendirir; böylece kayıt `npx` önbelleği temizlendiğinde de çalışmaya devam eder.
- **Skill'ler:** beş kanonik skill — `causoryn`, `map-system`, `preflight-change`, `verify-change` ve `architecture-blueprint` — `~/.agents/skills/<name>/SKILL.md` altına yazılır (`CODEX_HOME` altına değil, ev dizininize). Atlamak için `--no-skill` verin. `architecture-blueprint`, Codex'in MCP kanıtlarından isteğe bağlı `annotations` taslağı hazırlamasına rehberlik eder; annotation'sız export için doğrudan `causoryn_export_documentation` çağırın ([mimari export sözleşmesi](../tool-contracts.md)). Skill'ler host modeli için yönlendirme metnidir: bir skill'in andığı araç ancak etkin araç profili onu kaydediyorsa çağrılabilir. Setup'ın Causoryn'in kurduğunu kanıtlayamadığı mevcut bir `SKILL.md` (aynı adlı kendi skill'iniz ya da düzenlediğiniz bir Causoryn skill'i) korunur ve `skipped skill …` olarak raporlanır; kurulum kaydı `~/.causoryn/installed-skills.json` dosyasıdır ([CLI ve Konfigürasyon](../cli-and-configuration.md)).

### `setup` nasıl davranır (tüm host'lar)

- **Algılama:** `--client` veya `--all` olmadan yalnızca algılanan host'lar yapılandırılır; hiçbiri algılanmazsa hiçbir şey yazılmaz ve `setup` `stderr`'e yönlendirme yazarak `1` ile çıkar.
- **Onay:** `--yes` olmadan (ve `--dry-run` olmadan) etkileşimli bir terminal planı gösterir ve `Continue? [y/N]` diye sorar; etkileşimsiz bir kabuk "confirmation required" hatasıyla durur ve hiçbir şey yazmaz.
- **Yedekler:** mevcut bir `config.toml` ilk kez değiştirilmeden önce orijinali `config.toml.causoryn.backup` dosyasına kopyalanır. Bu dosyanın üzerine asla yazılmaz; sonraki değişiklikler ek `config.toml.causoryn.<timestamp>-<nonce>.backup` kopyaları oluşturur.
- **Atomik, idempotent yazımlar:** geçici dosya + rename; mevcut dosya kipi korunur (yeni dosyalar `0600`); aynı ikinci koşu `noop` raporlar.
- **Fail-closed ayrıştırma:** bozuk TOML (kapanmamış string, dizi veya tablolar, `=` içermeyen bir satır, boş bir tablo başlığı ya da iki `[mcp_servers.causoryn]` tablosu gibi tekrarlanan bir tablo başlığı), hiçbir şey yazılmadan koşuyu `cli/malformed-toml` ile durdurur. Sembolik link hedefleri reddedilir.
- **Çıkış kodları:** `setup` başarıda `0`, hiçbir host algılanmadığında ve hiçbiri adlandırılmadığında `1`, herhangi bir hatada `2` ile çıkar.
- **Kaldırma:** `[mcp_servers.causoryn]` tablosunu ve tüm `[mcp_servers.causoryn.*]` alt tablolarını, sahipliği kanıtlanan Causoryn skill'lerini (düzenlenmiş veya yabancı bir `SKILL.md` korunur ve raporlanır) ve — başka hiçbir host config'i ona hâlâ başvurmuyorsa — `~/.causoryn/runtime` dizinini kaldırır.

### `doctor` denetimleri

`causoryn doctor` salt okunurdur. Node.js ≥ 24'ü, paket kökü ile `~/.causoryn/runtime` içindeki runtime dosyalarını, `dotnet` / `python` / `go` / `cargo` araç zincirlerini (eksik olan `l0-l1-fallback` olarak raporlanır: o dil dosya düzeyinde analize geri düşer) ve her host'u denetler. Codex için TOML yapısını doğrular, `[mcp_servers.causoryn]` tablosunu okur, `command` bir Node binary'si olduğunda giriş betiğinin mevcut olduğunu ve beş skill'i denetler. Host durumu `OK`, `WARN`, `NOT-CONFIGURED` veya `ERROR` olur; genel sonuç `HEALTHY`, `DEGRADED`, `NOT CONFIGURED` veya `UNHEALTHY` olur ve `doctor` yalnızca `HEALTHY` için `0` ile (aksi halde `1` ile) çıkar. macOS ve Linux'ta tavsiye niteliğindeki `[npx Launch]` bölümü (`--json` içinde `npxLaunch`), Causoryn girdisi sunucuyu `npx`, `npm exec` veya `npm x` ile başlatan seçili host'ları listeler: npm böyle bir komutu, projenin `node_modules/.bin` dizini ile başlayan bir `PATH` üzerinde aradığı çıplak bir `sh` ile başlatır; bu yüzden kötü niyetli bir deponun `node_modules/.bin/sh` dosyası Causoryn başlamadan önce çalışır. Genel sonucu veya çıkış kodunu değiştirmez ve Windows'ta atlanır.

## 2. Seçenek B — Yerel Codex plugin pazaryeri

Kök `.agents/plugins/marketplace.json`, Codex plugin pazaryeri şemasını izler:

- `source: { "source": "npm", "package": "causoryn", "version": "0.6.0" }`
- `policy.installation: "AVAILABLE"` ve `policy.authentication: "ON_INSTALL"`. Causoryn hiçbir kimlik bilgisine veya API anahtarına ihtiyaç duymaz; `"ON_INSTALL"`, kurulum anında onay için pazaryeri politika şemasını karşılar.

Kurulu paketin `.codex-plugin/plugin.json` dosyası skill'leri taşır (`"skills": "./skills"`) ve `mcpServers` alanını `./.codex-plugin/mcp.json` dosyasına yönlendirir:

```json
{
  "mcpServers": {
    "causoryn": {
      "command": "./scripts/causoryn-plugin",
      "cwd": ".",
      "args": [
        "--expected-version",
        "0.6.0",
        "--auto-data-dir",
        "--client",
        "codex",
        "--bind-codex-sandbox-cwd"
      ],
      "env": {
        "NoDefaultCurrentDirectoryInExePath": "1"
      },
      "env_vars": [
        "CODEX_HOME"
      ],
      "startup_timeout_sec": 30
    }
  }
}
```

**Başlatıcı plugin kökündedir.** Codex plugin MCP yapılandırmasında değişken genişletmez ve `node` gibi çıplak bir komutu kendi çalışma dizininden `PATH` üzerinden çözer; bu yüzden boş veya göreli bir `PATH` girdisi, bir deponun (ya da Codex'in başlatıldığı dizinin) içerdiği bir `node`'u seçebilirdi. Bu manifest çıplak bir komut adı içermez. Codex `"cwd": "."` değerini kurulu plugin'e göre, ayırıcı içeren bir komutu da o `cwd`'ye göre çözer; `PATH`'e hiç bakmaz. macOS ve Linux'ta, paketin çalıştırılabilir bitiyle taşıdığı küçük bir `sh` betiği olan `scripts/causoryn-plugin` çalışır; Windows'ta `PATHEXT` yandaki `scripts/causoryn-plugin.cmd` dosyasını seçer ve Codex onu `cmd.exe /d /c` ile çalıştırır. Her iki başlatıcı da önce plugin köküne (kendi dizininin üst dizinine) geçer; böylece bir host başka bir çalışma dizini verse bile `node` plugin kökünden aranır: boş, `.` veya başka göreli bir `PATH` girdisi ve `cmd.exe`'nin geçerli dizin araması kurulu plugin'in içinde çözülür. Ardından manifest argümanlarını değiştirmeden `node scripts/plugin-mcp-launcher.mjs` çalıştırır ve `stdout`'a hiçbir şey yazmaz. `scripts/plugin-mcp-launcher.mjs` paket sürümünü (`--expected-version`) denetler ve sunucu bundle'ını yükler; hiçbir npm süreci çalışmaz ve hiçbir proje dosyası yüklenmez.

**Proje, araç çağrısındaki sandbox durumundan gelir.** Sunucu plugin kökünde `--allow-cwd` olmadan çalışır; bu yüzden çalışma dizini hiçbir zaman workspace olmaz. `--bind-codex-sandbox-cwd` ile `codex/sandbox-state` yeteneğini bildirir ve Codex oturumun sandbox çalışma dizinini her araç çağrısının `_meta` alanında gönderir (`"codex/sandbox-state": {"sandboxCwd": …}`). Sunucu bu dizini workspace olarak bağlar ve ilk araç çağrısı indekslemeyi başlatır.

Codex süreci temizlenmiş bir ortamla başlatır; bu ortamda yalnızca kendi varsayılan değişkenleri, `CODEX_HOME` (`env_vars`) ve en son uygulanan manifest `env` haritası bulunur. Bu harita `NoDefaultCurrentDirectoryInExePath` değişkenini ayarlar; böylece `cmd.exe` ve sunucunun alt süreçleri bir komutu geçerli dizinde aramaz.

**Artık risk:** bir depoyu gösteren mutlak bir `PATH` girdisi `node`'u yine oradan sağlar; bu, her program için olduğu gibi kullanıcının kendi `PATH` yapılandırmasıdır. `PATH` üzerinde `node` bulunmazsa başlatıcı sunucu başlamadan çıkar ve Codex yalnızca kapanan bir bağlantı gösterir; Seçenek A bunun yerine mutlak Node binary'sini kaydeder. Sürücüye göreli bir `PATH` girdisi (`C:bin`, `C:.`) o sürücünün geçerli dizinine göre çözülür: Codex ortamı temizler, bu yüzden Codex'in başlatıldığı kabuğun sürücü başına geçerli dizinleri (`=C:`) başlatıcıya ulaşmaz; 0.4.0'dan itibaren `.cmd` ayrıca `node`'u aramadan önce kökünde olmayan her sürücüyü köküne alır, böylece böyle bir girdi o sürücünün kök dizinine göre çözülür. Windows'ta `causoryn doctor --client codex` tam nitelikli olmayan her `PATH` girdisini (boş girdiler dahil) listeler.

**Windows başlatıcısının reddettiği kurulum yolları.** Codex `scripts/causoryn-plugin.cmd` dosyasını `cmd.exe /e:ON /v:OFF /d /c ""<path>" <args>"` olarak çalıştırır; bu yüzden `cmd.exe` kurulum yolunu iki kez okur: bu komut satırında ve dosyanın içinde. Yoldaki boşluklar, `( ) & ^ ; , =` ve ASCII dışı harfler çalışır (`packages/causoryn/test/plugin-root-launcher.test.ts`). Üç durum güvenli biçimde başarısız olur: yoldan hiçbir şey çalışmaz, `stdout`'a hiçbir şey yazılmaz ve Codex yalnızca kapanan bir bağlantı gösterir.

- Yol `%NAME%` içerir ve `NAME` tanımlı bir ortam değişkenidir: `cmd.exe` onu komut satırında genişletir, dosya bulunamaz (ölçüldü; tanımsız bir ad olduğu gibi kalır ve çalışır).
- Yol, gecikmeli genişletme açıkken tanımlı bir `!NAME!` içerir: `cmd.exe` onu komut satırında genişletir, dosya bulunamaz (`/v:ON` ile ölçüldü; Codex `!` işaretini olduğu gibi bırakan `/v:OFF` geçirir, bu yüzden yalnızca dosyanın Antigravity'ninki gibi başka yollarla başlatılması etkilenir). 0.4.0'dan itibaren başlatıcı kendi yolunu okumadan önce gecikmeli genişletmeyi kapatır; böylece başka her `!` gecikmeli genişletme açıkken de çalışır (0.3.2'de plugin kökü bu durumda bulunamaz).
- Plugin kökü bir UNC yoludur (`\\server\share\…`): `cmd.exe` UNC yolunu geçerli dizin olarak kabul etmez; başlatıcının plugin köküne geçişi başarısız olur ve `2` ile çıkar (`cmd.exe` davranışından çıkarılmıştır, ölçülmedi; test bir ağ bağlantısı açardı).

Codex plugin'i `CODEX_HOME` altına (`plugins\cache\…`) kurar; bu yol bu biçimlerden birine sahipse `CODEX_HOME`'u bunları içermeyen yerel bir yola taşıyın ya da Seçenek A'yı kullanın.

## 3. Codex'te araç profilleri

Sunucu `core` profiliyle başlar: 11 araç (`causoryn_status`, `causoryn_map_system`, `causoryn_find_symbols`, `causoryn_get_symbol_context`, `causoryn_trace`, `causoryn_get_agent_context`, `causoryn_preflight_change`, `causoryn_verify_change`, `causoryn_contracts`, `causoryn_get_evidence`, `causoryn_export_documentation`). `outputSchema` varsayılan olarak çıkarıldığı için core `tools/list` yanıtı 15.000 karakterin altında kalır (`--output-schema full` onu geri ekler; yanıtlar her iki durumda da kendi şemalarına göre doğrulanır).

| Profil | Ekledikleri |
|---|---|
| `wiki` | 8 `causoryn_wiki_*` aracı (not ve alias yazan `causoryn_wiki_annotate` dahil) |
| `history` | `causoryn_compare_architecture`, `causoryn_architecture_timeline` |
| `insights` | `causoryn_insights` (ölü kod, bağımlılık kullanımı, rename ve silme önizlemeleri) ve `causoryn_git_insights` (churn, değişim bağlaşımı, CODEOWNERS sahipliği); profil 11 core araç artı bu 2 araçtır (13 araç) |
| `full` | 29 legacy aracın tamamı artı `causoryn_status`, `causoryn_trace`, `causoryn_contracts` ve 2 insights aracı (34 araç); yerini yeni araçlara bırakan legacy araçlar bir deprecation notu taşır |

Profiller virgülle birleştirilir (`wiki,history`). Öncelik sırası `--tool-profile` > `CAUSORYN_TOOL_PROFILE` > `CAUSORYN_CONFIG.toolProfile` > `core` şeklindedir; verilen her değer doğrulanır ve bilinmeyen bir profil adı sunucuyu başlangıçta durdurur. Codex'te:

```toml
# Ya bayrağı paketli giriş noktasının args dizisine ekleyin ...
[mcp_servers.causoryn]
command = "/path/to/node"
args = ["/home/you/.causoryn/runtime/scripts/causoryn.mjs", "mcp", "--allow-cwd", "--auto-data-dir", "--client", "codex", "--tool-profile", "wiki,history"]
startup_timeout_sec = 30

# ... ya da ortam değişkenini tanımlayın (monorepo bundle için tek seçenek budur)
[mcp_servers.causoryn.env]
CAUSORYN_TOOL_PROFILE = "full"
```

- `codex mcp add` ile `--env CAUSORYN_TOOL_PROFILE=full` verin.
- `npx causoryn@latest setup --client codex --tool-profile wiki,history --yes` bayrağı sizin yerinize yazar. `causoryn setup`'ı yeniden çalıştırmak `[mcp_servers.causoryn.env]` tablosunu, `--tool-profile` ve `--output-schema` argümanlarını ve tablonun diğer anahtarlarını, ayrıca 30 veya daha yüksek bir `startup_timeout_sec` değerini korur; profili değiştirmek için `setup --tool-profile <list>` verin.
- Pazaryeri plugin'inde manifest kurulu plugin'in içinde bulunur ve düzenlenmemelidir. Codex'in `CAUSORYN_TOOL_PROFILE` değerini kendi ortamından plugin sunucularına aktarıp aktarmadığı doğrulanmamıştır; varsayılan dışında bir profile ihtiyacınız varsa Seçenek A veya C'yi kullanın.

## 4. Veri dizini ve ilk çalıştırma

- `--auto-data-dir` (veya `--data-dir <abs>`) ile indeks `<base>/workspaces/<slug>-<hash12>/graph.sqlite` konumunda, export çıktısı ise `<base>/workspaces/<slug>-<hash12>/exports/` altında tutulur. Taban dizin önceliği her host için aynıdır: `--data-dir` > `~/.causoryn` (`ZCODE_PLUGIN_DATA` yalnızca `~/.causoryn` oluşturulamadığında veya yazılamadığında yedek).
- **Tüm host'lar için workspace başına tek veritabanı.** Codex, Claude Code, Antigravity ve ZCode aynı taban dizini kullandıklarında aynı `graph.sqlite` dosyasını açar. `--client codex` yalnızca bir tanılama etiketidir (`build_leases.host_label` olarak kaydedilir). `build_leases` tek-yazar kirası (single-writer lease), iki sürecin aynı anda snapshot yayımlamasını engeller.
- 0.3.0 öncesi sürümler host başına `graph-<client>.sqlite` dosyaları kullanıyordu. `graph.sqlite` henüz yoksa 0.3.0'ın ilk açılışı en yeni geçerli olanı bir kez ona kopyalar; eski dosyalar yerinde kalır ve `causoryn doctor` bunları listeler, böylece silebilirsiniz. `fp3` analizör parmak izi yine de 0.3.0'ın ilk açılışında bir kez yeniden indekslemeye yol açar.
- Dizinler `0700` kipiyle oluşturulur ve her yetkili proje kökünün kesinlikle dışında bulunmalıdır. Analiz edilen kaynak ağacına hiçbir şey yazılmaz.
- İndeksleme bir `worker_threads` worker'ında çalışır. Paketli giriş noktasıyla (Seçenek A ve B), ilk indeks yayımlanmadan önce yapılan bir araç çağrısı en fazla `CAUSORYN_INDEX_WAIT_MS` kadar bekler (varsayılan `15000`; `0` = bekleme) ve ardından `data.status: "indexing"`, `jobId`, `progress` ve `retryAfterMs` ile birlikte `status: "partial"` döndürür. `causoryn_status` hemen yanıt verir.
- Seçenek A: `--allow-cwd`, Codex'in sunucuyu başlattığı dizini bir güvenlik denetiminden sonra bağlar; bu denetim `$HOME`, dosya sistemi köklerini, sistem dizinlerini, `~/.codex` ile özel bir `CODEX_HOME` dizinini, plugin kurulum dizinlerini ve Causoryn veri dizinini reddeder. Başlangıç dizini reddedildiğinde sunucu MCP `roots/list` üzerinden güvenli bir kök gelmesini bekler; o zamana kadar workspace araçları `WORKSPACE_NOT_AUTHORIZED` döndürür. Codex'i projenin içinde başlatın ya da `args` dizisine `"--root", "/path/to/your-project"` ekleyin.
- Seçenek B: plugin sunucusu kurulu plugin içinde başlar ve projeyi her araç çağrısının `codex/sandbox-state` meta verisinden alır (bölüm 2); ilk araç çağrısı indekslemeyi başlatır.

---

## 5. Seçenek C — Kaynak checkout'tan elle kayıt

### 5.1 Bundle'ı derleyin

```bash
npm run build:bundle --workspace packages/mcp-server
```

Betik yalnızca `packages/mcp-server/package.json` içinde tanımlıdır (depo kökünde `--workspace` olmadan çalıştırmak `Missing script` hatasıyla başarısız olur). Deterministik çıktı 41 girdili bir `bundle-manifest.json` ile tanımlanır:

```text
packages/mcp-server/dist/
├── bundle-manifest.json         ← sıralı SHA-256 manifesti (41 girdi)
├── mcp-server.mjs               ← stdio giriş noktası (src/stdio.ts'ten derlenir)
├── index-worker.mjs             ← indeksleme worker_threads giriş noktası
├── tree-sitter-worker.mjs       ← Java/Kotlin/PHP worker bundle'ı
├── tree-sitter/                 ← web-tree-sitter.wasm + üç gramer .wasm (SHA-256 ile sabit)
├── mcp-server.mjs.LEGAL.txt     ← esbuild'in ürettiği üçüncü taraf lisans bildirimleri
└── node_modules/better-sqlite3/ ← native modül (LICENSE, package.json, lib/, prebuilds/)
```

`dist/` dizininin tamamını bir arada tutun: native `.node` prebuild'leri `mcp-server.mjs` içine gömülemez.

Bu bundle **hiçbir komut satırı bayrağı okumaz**. Yapılandırması yalnızca `CAUSORYN_CONFIG` (katı JSON şeması; `packages/mcp-server/src/config.ts` içindeki `parseCausorynServerConfig`) ve `CAUSORYN_TOOL_PROFILE` üzerinden gelir. `CAUSORYN_CONFIG` olmadan `allowRoots: []` ile fail-closed başlar; bu durumda workspace araçları `WORKSPACE_NOT_AUTHORIZED` döndürür. `storage.dataDbPath` olmadan graph bellekte tutulur ve her açılışta yeniden oluşturulur.

### 5.2 Yöntem A — `codex mcp add` (elle düzenlemeye göre önerilir)

```bash
codex mcp add causoryn \
  --env CAUSORYN_CONFIG='{"allowRoots":["/path/to/your-project"]}' \
  -- node /path/to/causoryn/packages/mcp-server/dist/mcp-server.mjs
```

Sözdizimi (`codex mcp add --help`): `codex mcp add [OPTIONS] <NAME> (--url <URL> | -- <COMMAND>...)`. `--` sonrasındaki her şey sunucunun başlatma komutudur.

### 5.3 Yöntem B — `config.toml` tablosu (elle düzenleme)

```toml
[mcp_servers.causoryn]
command = "node"
args = ["/path/to/causoryn/packages/mcp-server/dist/mcp-server.mjs"]
startup_timeout_sec = 30

[mcp_servers.causoryn.env]
CAUSORYN_CONFIG = '{"allowRoots":["/path/to/your-project"]}'
```

- `args` içinde **mutlak** bir yol kullanın; Codex, MCP sunucularını geçerli dizininizden bağımsız olarak başlatır.
- İndeksi kalıcı tutmak için `CAUSORYN_CONFIG` değerini `"storage":{"dataDbPath":"/path/to/causoryn-data/graph.sqlite"}` ile (ve `"wiki":{"dataDbPath":…}` için aynı yolla) genişletin; üst dizin mevcut olmalı ve her yetkili kökün dışında bulunmalıdır.

### 5.4 Doğrulama

```bash
codex mcp list            # insan tarafından okunabilir çıktı
codex mcp list --json     # makine tarafından okunabilir çıktı
codex mcp get causoryn    # tek girdi
```

Beklenen: `causoryn`, `node /path/to/causoryn/packages/mcp-server/dist/mcp-server.mjs` komutuyla listelenir.

**Dürüst sınırlar (`0.163.0` canlı kanıtı, `2026-11-10`; `0.169.0`'da değişmedi):**

- `codex mcp list` **canlı health-check yapmaz**: sunucuyu başlatmadan `config.toml` dosyasını okur; bu yüzden Claude Code'daki gibi bir `Connected` / `Failed` yoklaması yoktur. Gerçek başlatma ve handshake canlı bir Codex oturumunda gerçekleşir (ve ayrıca otomatik `stdio` spawn testleri ile Claude Code canlı koşularıyla kapsanır).
- `codex mcp add` betik yolunu doğrulamaz: geçersiz bir yolu (`node Z:/definitely/not/here.mjs`) kaydetmek başarılı olur ve `list` çıktısında `enabled` olarak görünür; yalnızca oturum açılışında başarısız olur.
- Bilinmeyen bir ad kesin hatadır: `codex mcp get no-such-server-xyz` → `Error: No MCP server named 'no-such-server-xyz' found.` (çıkış `1`).

### 5.5 Temizlik ve smoke disiplini

```bash
codex mcp remove causoryn
```

Kalıcı olmayan testler için ayrı bir adla kaydedin ve ardından kaldırıldığını doğrulayın:

```bash
codex mcp add causoryn-smoke -- node /path/to/causoryn/packages/mcp-server/dist/mcp-server.mjs
codex mcp list
codex mcp remove causoryn-smoke
codex mcp list   # causoryn-smoke artık yok
```

**TOML yeniden serileştirme uyarısı (`0.163.0` canlı bulgusu, `2026-11-10`):** `codex mcp add` ve `codex mcp remove`, `~/.codex/config.toml` dosyasını ayrıştırıp baştan **yeniden serileştirir**. `causoryn` bloğu temiz biçimde eklenir ve kaldırılır; ancak komşu `[mcp_servers.*]` tablolarının biçimi değişebilir (örneğin `env` içindeki anahtar sırası ya da `startup_timeout_sec = 120` değerinin `120.0` olarak yeniden yazılması). `codex mcp` bayt düzeyinde değişmezlik garanti etmez. Elle yapılan smoke testlerinden önce dosyanın yedeğini alın ve sonrasında hash'leri karşılaştırın:

```bash
cp ~/.codex/config.toml /tmp/config.toml.bak
sha256sum ~/.codex/config.toml   # öncesi
# ... add → list → remove → list ...
sha256sum ~/.codex/config.toml   # sonrası; biçim kaydıysa yedeği geri yükleyin
```

`causoryn setup` yalnızca kendi tablosunu yamaladığı için bu sorunu yaşamaz (bölüm 1).

## 6. `stdout` hijyeni

Her Causoryn giriş noktası `stdout`'a **yalnızca MCP JSON-RPC 2.0 çerçeveleri** yazar; tüm tanılama çıktıları `[causoryn]` (veya `[causoryn-launcher]`) önekiyle `stderr`'e gider; böylece log satırları Codex'in JSON-RPC hattına asla karışmaz. Plugin kökü başlatıcıları hiçbir şey yazmaz. Plugin başlatıcısı başlamayı reddettiğinde (24'ten eski Node.js, sürüm uyuşmazlığı, eksik sunucu bundle'ı, reddedilen `CAUSORYN_ASSET_ROOT`, …) nedeni `stderr`'e yazar, Codex'in `initialize` isteği dahil ona kadar gelen her JSON-RPC isteğini `-32000` kodlu `Causoryn could not start: <reason>` JSON-RPC hatasıyla yanıtlar ve ardından `2` koduyla çıkar.

## 7. Sorun giderme

| Belirti | Neden ve çözüm |
|---|---|
| `setup`, `cli/malformed-toml` ile duruyor | `config.toml` dosyasında bir sözdizimi sorunu ya da tekrarlanan bir tablo başlığı var. Düzeltin veya `config.toml.causoryn.backup` yedeğini geri yükleyin; hiçbir şey yazılmadı. |
| Codex bir başlangıç zaman aşımı bildiriyor | Soğuk açılış yapılandırılmış zaman aşımını aştı. Girdide `startup_timeout_sec = 30` (veya daha yüksek) değerini koruyun. |
| `doctor` giriş betiği için `ERROR` gösteriyor | `~/.causoryn/runtime` ya da orijinal kurulum kaldırılmış. `npx causoryn@0.6.0 setup --client codex --yes` komutunu yeniden çalıştırın. |
| `setup`, `skipped skill <name>: … was not created by Causoryn` (veya `… was changed after Causoryn installed it`) raporluyor | Causoryn skill adına sahip, setup'ın kendisinin kurduğunu kanıtlayamadığı bir `SKILL.md` var: kendi skill'iniz ya da düzenlediğiniz bir Causoryn skill'i. Dosya korundu. Olduğu gibi bırakın ya da başka yere taşıyıp Causoryn'in sürümünü kurmak için setup'ı yeniden çalıştırın. |
| `setup`, `Refusing to use <dir>: it is writable by other users` veya `… it is owned by another user` ile duruyor | POSIX'te mevcut bir `~/.causoryn`, sahnelenen runtime'ı ve skill kurulum kaydını tuttuğu için size ait olmalı ve grup veya diğerleri tarafından yazılabilir olmamalıdır. `chmod go-w ~/.causoryn` çalıştırın ya da dizini silin veya kullanıcınıza verin, ardından setup'ı yeniden çalıştırın; hiçbir şey değiştirilmedi. |
| `setup`, `<file> changed while setup was running, so it was left as it is` ile duruyor | Setup'ın değiştirmeyi veya kaldırmayı planladığı bir skill dosyası koşum sırasında değişti (örneğin onay istemi açıkken) ve olduğu gibi bırakıldı. Setup'ı yeniden çalıştırın. |
| Sunucu açılışta "Unsupported Node.js version" ile çıkıyor | Node.js < 24. Node.js 24+ kurun ve `setup`'ı yeniden çalıştırın. |
| Ek `args` kayboldu | `setup`'ı yeniden çalıştırmak argüman listesini yeniden üretir ve yalnızca `--tool-profile` ile `--output-schema` argümanlarınızı (ayrıca `[mcp_servers.causoryn.env]` tablosunu ve tablonun diğer anahtarlarını) korur. Diğer argümanları yeniden uygulayın veya profil için `setup --tool-profile <list>` kullanın. |
| Workspace araçları `WORKSPACE_NOT_AUTHORIZED` döndürüyor | Başlangıç dizini `--allow-cwd` tarafından reddedildi ve kullanılabilir bir kök bildirilmedi ya da çıplak bundle'da `allowRoots` yok. Bkz. bölüm 4 veya 5.1. |
| Codex `MCP client for causoryn failed to start: … -32000: Causoryn could not start: <reason>` gösteriyor | Plugin başlatıcısı başlamayı reddetti ve nedeni belirtir. `version mismatch`: kurulu paket manifestin sabitlediği sürüm değil; plugin'i yeniden kurun. `Unsupported Node.js version`: Node.js 24+ kurun. `MCP server bundle not found` veya `the MCP server bundle could not be loaded`: kurulum eksik; plugin'i yeniden kurun. `CAUSORYN_ASSET_ROOT rejected`: bu değişkeni kaldırın. Ya da Seçenek A'yı (`npx causoryn@0.6.0 setup --client codex --yes`) kullanın. |
| Codex plugin sunucusu yalnızca `connection closed: initialize response` ile duruyor | Başlatıcı Node.js'i başlatamadı: `node`, `PATH` üzerinde yok (plugin başlatıcısı onu kurulu plugin'den arar). `PATH` üzerine Node.js 24+ kurun ya da mutlak Node binary'sini kaydeden Seçenek A'yı kullanın. |
| Wiki veya history araçları `tools/list` içinde yok | Varsayılan `core` profili etkin. Bkz. bölüm 3. |
| Plugin kurulu ama Codex hâlâ eski `causoryn` komutunu başlatıyor | Seçenek A'nın (`causoryn setup --client codex`) yazdığı `[mcp_servers.causoryn]` tablosu aynı sunucu adını taşır ve plugin sunucusunu gölgeler (Codex 0.172.0'da ölçüldü; `codex mcp list` yalnızca tabloyu gösterir). İkisinden birini tutun: plugin'i kullanmak için tabloyu kaldırın (ya da `npx causoryn@0.6.0 setup --client codex --uninstall --yes` çalıştırın). |

## 8. Protokol dönemi

Causoryn, tek bir stdio sürecinden her iki MCP protokol dönemine de yanıt verir (2025 dönemi `initialize`, 2026-07-28 `server/discover`). Codex 0.173.0 ile ölçüldü (Windows x64, 2026-12-06, `RUST_LOG` ile): Codex varsayılan olarak 2026-07-28 dönemini kullanır. `CODEX_MCP_PROTOCOL_VERSION=2026-07-28` ile de 2026-07-28 kullanıldı. `CODEX_MCP_PROTOCOL_VERSION=2025-11-25` verildiğinde Codex yine 2026-07-28 kullandı: değişkenin bu sürümde etkisi olmadı ve 2025 dönemine geri dönüş gözlenmedi.

Workspace bağlama döneme bağlı değildir: Codex sandbox durumunu isteğin `_meta["codex/sandbox-state"]` alanında gönderir ve Causoryn workspace'i istemciye soru sormadan buradan bağlar (iki dönemde testlerle sabitlenmiştir). Ölçümde üç koşunun üçünde de workspace bu yoldan bağlandı.

**Doğrulama durumu.** Windows x64'te Codex 0.173.0 ile ölçüldü (build `b75527a`): üç koşu da geçti. NOT RUN: başka Codex sürümleri, macOS ve Linux, Apple Silicon.

## İlgili sayfalar

- [5 Dakikada Başlangıç (İngilizce)](../en/tutorial-5-minutes.md) · [CLI ve Konfigürasyon](../cli-and-configuration.md) · [MCP Araç Sözleşmeleri](../tool-contracts.md)
- [Uyumluluk Matrisi](../compatibility-matrix.md) · [English version](../en/hosts/codex.md)
- Diğer host kılavuzları: [Claude Code](claude-code.md) · [ZCode](zcode.md) · [Antigravity](antigravity.md)
