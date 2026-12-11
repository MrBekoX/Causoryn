# Antigravity Host Entegrasyonu — `plugin.json` + `mcp_config.json`

> **Dil / Language:** **Türkçe** | [English](../en/hosts/antigravity.md) · [Dokümantasyon Merkezi](../README.md) · [Uyumluluk Matrisi](../compatibility-matrix.md)

> **Durum:** Causoryn 0.6.0'ı yansıtır (11 araçlı varsayılan `core` araç profili; tüm hostlar için workspace başına tek ortak `graph.sqlite`). `agy` 1.5.16 ile `agy plugin validate --strict` koşuldu ve host'un sunucu başlatma davranışı bir taklit eklentiyle ölçüldü (2026-11-30, Windows); Causoryn'i başlatan canlı Antigravity oturumları Windows'ta `agy` 1.5.16, 1.5.20 ve 1.5.24 ile koşuldu (bölüm 3); macOS'ta `agy` ve depo kökü plugin'inin canlı kurulumu **`NOT RUN`**. 0.6.0 için canlı host koşusu yoktur: canlı dört-host koşusu `NOT RUN` durumundadır ve 0.6.0'ı yalnızca otomatik CI kapsar.

> **Bu sayfa için kontrol edilen kaynaklar:** `packages/causoryn/src/{setup.ts,doctor.ts}`, kök `plugin.json` / `mcp_config.json` / `mcp.json` / `server.json`, `packages/causoryn/{plugin.json,mcp_config.json}`, `packages/causoryn/scripts/{causoryn-plugin,causoryn-plugin.cmd}`, `scripts/{causoryn-antigravity,causoryn-antigravity.cmd}`, `integrations/antigravity/causoryn/{plugin.json,mcp_config.json,README.md}`, `integrations/antigravity/causoryn/test/antigravity-plugin.test.ts`, `tests/{host-manifest-launch-safety,antigravity-root-launcher}.test.ts`, `packages/mcp-server/src/{stdio.ts,cli-stdio.ts,runtime-cli.ts,config.ts}`, `packages/mcp-server/scripts/build-bundle.mjs`. Yükleyici davranışı, Antigravity'nin yerleşik eklenti dokümantasyonundan (`agy-customizations/docs/plugins.md`, `plugin/SKILL.md`) ve `agy` 1.5.16 üzerindeki ölçümlerden (bölüm 3) alınmıştır.

Causoryn, kod istihbaratı için yerel ve deterministik bir MCP sunucusudur. Hiçbir LLM veya ağ API çağrısı yapmaz. Antigravity, kullanıcının seçtiği modeli kullanır; Causoryn hiçbir zaman model seçmez veya modeli geçersiz kılmaz.

## 1. Son kullanıcı için hızlı kurulum (`npx causoryn@0.6.0 setup`)

```bash
# Planlanan değişiklikleri hiçbir şey yazmadan önizle
npx causoryn@0.6.0 setup --client antigravity --dry-run

# Sunucuyu ~/.gemini/config/mcp_config.json içine kaydet ve 5 skill'i ~/.gemini/config/skills/ altına kur
npx causoryn@0.6.0 setup --client antigravity --yes

# Salt okunur sağlık ve hizalama kontrolü
npx causoryn@0.6.0 doctor --client antigravity

# Temiz kaldırma (mcpServers.causoryn + 5 Causoryn skill'i)
npx causoryn@0.6.0 setup --client antigravity --uninstall --yes
```

### `setup --client antigravity` neleri yazar

`setup`, birincil `~/.gemini/config/mcp_config.json` dosyasındaki `mcpServers` nesnesine `causoryn` anahtarını ekler ya da mevcut bir kaydın yalnızca `command` ve `args` alanlarını günceller (diğer anahtarları korunur); ikincil `~/.gemini/antigravity/mcp_config.json` dosyasına ise **yalnızca bu dosya zaten varsa** aynı işlemi uygular. Diğer anahtarlar korunur. Girdide `type` alanı yoktur:

```json
{
  "mcpServers": {
    "causoryn": {
      "command": "/path/to/node",
      "args": [
        "/home/you/.causoryn/runtime/scripts/causoryn.mjs",
        "mcp",
        "--allow-cwd",
        "--auto-data-dir",
        "--client",
        "antigravity"
      ]
    }
  }
}
```

- **Algılama:** Antigravity yalnızca `~/.gemini/antigravity` veya `~/.gemini/config/mcp_config.json` mevcutsa algılanmış sayılır. Tek başına bir `~/.gemini` dizini (örneğin Gemini CLI'dan kalan) Antigravity olarak değerlendirilmez (`detectInstalledClients`; `tests/causoryn-setup.test.ts` kapsamında).
- **Mutlak Node binary'si:** `command`, `setup` komutunu çalıştıran Node.js'in `process.execPath` değeridir (Node.js ≥ 24 gerekir).
- **Kalıcı runtime:** `setup` bir `_npx` önbelleğinden veya işletim sisteminin geçici dizininden çalıştığında, paketi önce `~/.causoryn/runtime` altına kopyalar ve `args[0]` değerini oraya yönlendirir; böylece kayıt, `npx` önbelleği temizlendikten sonra da geçerli kalır.
- **Skill'ler:** `causoryn`, `map-system`, `preflight-change`, `verify-change` ve `architecture-blueprint`, `~/.gemini/config/skills/<name>/SKILL.md` altına yazılır (`--no-skill` bunları atlar). `architecture-blueprint`, seçili Antigravity modelinin MCP kanıtlarından isteğe bağlı `annotations` taslağı hazırlamasına rehberlik eder; sunucu, aynı snapshot ve export girdilerinden tekrarlanabilir çıktı üretir. Anotasyonsuz export için doğrudan `causoryn_export_documentation` çağırın ([mimari export sözleşmesi](../tool-contracts.md)). Skill'ler host modeli için rehber metinlerdir: bir skill'in andığı araç ancak etkin araç profili o aracı kaydediyorsa çağrılabilir. Setup'ın Causoryn'in kurduğunu kanıtlayamadığı mevcut bir `SKILL.md` (aynı adlı kendi skill'iniz ya da düzenlediğiniz bir Causoryn skill'i) korunur ve `skipped skill …` olarak raporlanır; kurulum kaydı `~/.causoryn/installed-skills.json` dosyasıdır ([CLI ve Konfigürasyon](../cli-and-configuration.md)).

### `setup` ve `doctor` nasıl davranır

- **Onay:** `--yes` (ve `--dry-run`) olmadan etkileşimli bir terminal planı gösterir ve `Continue? [y/N]` diye sorar; etkileşimsiz bir kabuk ise "confirmation required" hatasıyla durur ve hiçbir şey yazmaz.
- **Yedekler:** Mevcut bir config ilk kez değiştirilmeden önce özgün dosya, yanına `mcp_config.json.causoryn.backup` olarak kopyalanır. Bu dosyanın üzerine hiçbir zaman yazılmaz; sonraki değişiklikler ek `mcp_config.json.causoryn.<timestamp>-<nonce>.backup` kopyaları oluşturur.
- **Atomik, idempotent, fail-closed:** geçici dosya + rename, mevcut dosya modu korunarak (yeni dosyalar `0600`); aynı ikinci koşum `noop` raporlar; geçersiz JSON veya nesne olmayan bir `mcpServers`, koşumu `cli/malformed-json` ile durdurur; sembolik bağlantı hedefleri reddedilir. `setup` başarıda `0`, hiçbir host algılanmadığında ve hiçbiri adlandırılmadığında `1`, hatada `2` ile çıkar.
- **Kaldırma:** `mcpServers.causoryn` girdisini her iki dosyadan siler (boş bir `mcpServers` nesnesi kalır), sahipliği kanıtlanan Causoryn skill'lerini (düzenlenmiş veya yabancı bir `SKILL.md` korunur ve raporlanır) kaldırır ve başka hiçbir host config'i hâlâ referans vermiyorsa `~/.causoryn/runtime` dizinini de siler.
- **`doctor`** (salt okunur) Antigravity hostunu `OK`, `WARN`, `NOT-CONFIGURED` veya `ERROR` olarak raporlar. MCP girdisi birincil dosyada aranır; ikincil dosya varsa yalnızca geçerli JSON olup olmadığı ve kullanılabilir bir `causoryn.command` içerip içermediği denetlenir. Ayrıca Node.js ≥ 24, runtime dosyaları ve `dotnet` / `python` / `go` / `cargo` araç zincirleri kontrol edilir (eksik olanlar `l0-l1-fallback` olarak raporlanır; bu, o dil için dosya düzeyinde analiz anlamına gelir). Genel sonuç `HEALTHY`, `DEGRADED`, `NOT CONFIGURED` veya `UNHEALTHY` olur; çıkış kodu yalnızca `HEALTHY` için `0`'dır. macOS ve Linux'ta tavsiye niteliğindeki `[npx Launch]` bölümü (`--json` içinde `npxLaunch`), Causoryn girdisi (Antigravity'de iki konfigürasyon dosyasından herhangi birinin girdisi) sunucuyu `npx`, `npm exec` veya `npm x` ile başlatan seçili host'ları listeler: npm böyle bir komutu, projenin `node_modules/.bin` dizini ile başlayan bir `PATH` üzerinde aradığı çıplak bir `sh` ile başlatır; bu yüzden kötü niyetli bir deponun `node_modules/.bin/sh` dosyası Causoryn başlamadan önce çalışır. Genel sonucu veya çıkış kodunu değiştirmez ve Windows'ta atlanır.

## 2. Depo kökünden veya npm paket dizininden kurulum

Son kullanıcılar Antigravity'nin eklenti yükleyicisini depo köküne (`https://github.com/MrBekoX/Causoryn`) veya kurulu bir `causoryn` npm paket dizinine de yönlendirebilir. İki `mcp_config.json` de sunucuyu eklenti köküne göre adlandırılmış bir başlatıcıyla başlatır; biçimleri `tests/host-manifest-launch-safety.test.ts` ve `tests/open-source-distribution.test.ts` ile sabitlenir. Bu eklentilerin bir Antigravity oturumunda başlatılması henüz **çalıştırılmadı** (bölüm 3).

| Konum | `plugin.json` | `mcp_config.json` sunucu başlatma |
|---|---|---|
| Depo kökü | `name`, `displayName`, `version` `0.6.0`, `description`, `author`, `homepage`, `repository`, `suggestedPrompts` | `"command": "scripts/causoryn-antigravity"`, `"cwd": "${PLUGIN_ROOT}"`, sabit argümanlar `causoryn@0.6.0 mcp --allow-cwd --auto-data-dir --client antigravity`; başlatıcı `npx -y --ignore-scripts --prefix <PLUGIN_DATA> causoryn@0.6.0 mcp --allow-cwd --auto-data-dir --client antigravity` çalıştırır |
| `packages/causoryn` (yayımlanan npm paketi) | Aynı alanlar | `"command": "scripts/causoryn-plugin"`, `"cwd": "${PLUGIN_ROOT}"`, sabit argümanlar `--expected-version 0.6.0 --allow-cwd --auto-data-dir --client antigravity`; başlatıcı `node scripts/plugin-mcp-launcher.mjs` çalıştırır |

**Neden başlatıcı (agy 1.5.16'da ölçüldü, bölüm 3):** Antigravity, ayırıcı içermeyen bir `command`'ı (`node`, `npx`) kendi süreç dizininden `PATH` üzerinden arar. O dizinde ya da göreli bir `PATH` girdisinin (`bin`, `.`) gösterdiği yerde bir `node.exe`/`node.cmd` bulunduğunda Go'nun `os/exec` araması reddedilir (`ErrDot`) ve sunucu hiç başlamaz: yerleştirilen dosya çalışmadı, ama bir depo eklentiyi kullanılamaz hâle getirebiliyordu. Ayırıcı içeren göreli bir `command` ise eklenti köküne eklenir ve her senaryoda gerçek `node` ile, eklenti kökünde başladı; Windows'ta uzantısız `bin/launch`, `PATHEXT` ile yanındaki `.cmd`'ye çözüldü. Antigravity `${PLUGIN_ROOT}`'u `command` içinde genişletmez (yalnızca `args`, `env` ve `cwd` içinde) ve sunucunun ortamına `PLUGIN_ROOT` ile `PLUGIN_DATA`'yı (ileri eğik çizgili, `C:/path/…`) koyar. Bu yüzden iki manifest de eklenti köküne göre bir başlatıcı adlandırır: Windows'ta `PATHEXT` yanındaki `.cmd`'yi seçer; Windows onu CreateProcess'e verilen her batch dosyası gibi `%SystemRoot%\system32\cmd.exe /c "<yol>" <argümanlar>` olarak başlatır (bu şekilde başlatılan bir `.cmd` tam olarak bu `%cmdcmdline%`'ı kaydetti): `/d` yoktur, bu yüzden kullanıcının `cmd.exe` AutoRun'u önce çalışır; `/v:OFF` yoktur, bu yüzden gecikmeli genişletme kayıt defterine uyar. POSIX'te `sh` betiği doğrudan çalışır (git modu `100755`; `agy plugin install`, WSL üzerinde agy 1.5.20 ile modu `755` olarak korudu).

- **`scripts/causoryn-plugin` (npm paketi):** Codex eklentisinin de kullandığı başlatıcıdır. `node`'u aramadan önce eklenti köküne geçer, böylece boş, `.` veya başka göreli bir `PATH` girdisi kurulu eklentinin içinde çözülür; ardından `scripts/plugin-mcp-launcher.mjs`'i başlatır. Bu başlatıcı kurulu `package.json` dosyasının tam olarak `--expected-version` sürümündeki `causoryn` olduğunu (ve tanımlıysa `CAUSORYN_EXPECTED_VERSION` ile uyuştuğunu) denetler ve iç içe bir `npx` süreci açmadan `dist/mcp-server.mjs` modülünü doğrudan import eder. `.cmd`, kendi yolunu okumadan önce gecikmeli genişletmeyi kapatır; böylece kayıt defteri gecikmeli genişletmeyi açtığında kurulum yolundaki bir `!` korunur (0.4.0'dan itibaren; 0.3.2 dosyası orada güvenli biçimde başarısız olur). `packages/causoryn/test/plugin-root-launcher.test.ts` onu CreateProcess'in yaptığı gibi, `/d` olmadan `cmd.exe /c "<yol>" <argümanlar>` ile, gecikmeli genişletme kapalı ve açık başlatır (yalnızca Codex bloğu Codex'in `/e:ON /v:OFF /d` biçimini korur).
- **`scripts/causoryn-antigravity` (depo kökü):** önce eklenti köküne geçer, sonra `npx`'i arar. npm'in prefix'i Antigravity'nin dışa aktardığı `PLUGIN_DATA`'dır; böylece analiz edilen projenin `.npmrc` dosyası, `node_modules` ve `node_modules/.bin` dizini sunucunun çözümlenmesine katılmaz (`--ignore-scripts`: yayımlanan `causoryn` paketinin bağımlılığı ve kurulum betiği yoktur, SQLite native eklentisi `dist/` içinde önceden derlenmiş gelir). Başlatıcı kendi yardımcı değişkenlerini `npx` başlamadan önce kaldırır. `PLUGIN_DATA` tanımsız, boş, göreli veya bir ağ yolu (`//host`) ise başlatıcı `stderr`'e `[causoryn-antigravity] refusing to start: …` yazar ve `2` ile çıkar. Windows `.cmd`'si değeri gecikmeli genişletmeyle okur (değer satır ayrıştırıldıktan sonra yerleştirilir) ve sürücü harfi, `:` ve bir ayırıcıyla başlamayan (göreli, sürücüye göreli, köke göreli, UNC veya aygıt yolu) ya da çift tırnak, satır sonu (LF), satır başı (CR) veya sonda ters eğik çizgi içeren bir değeri reddeder; değer yalnızca tırnak içinde komut satırına konur, hiçbir zaman `%*` üzerinden geçmez. Bu denetimin iki kenar durumu: cmd.exe sürücü harfini büyük/küçük harf ayırt etmeden karşılaştırır, bu yüzden U+212A KELVIN SIGN'ı da harf olarak kabul eder; Node bunu eklenti kökü içinde göreli bir yol olarak okur (zararsız: prefix bu durumda eklentinin içindedir). Yaklaşık 8.000 veya daha fazla karakterlik bir değer cmd.exe'nin satır uzunluğunu aşar ve başlatıcı `npx`'ten önce durur (`The input line is too long.` ile çıkış `255` ya da çıkış `2` ile ret; ölçüldü: güvenli biçimde başarısız olur). `tests/antigravity-root-launcher.test.ts` iki başlatıcıyı gerçek ağ yerine mutlak bir `PATH` girdisindeki bir `npx` taklidiyle koşar: depoya ve `bin/` dizinine yerleştirilmiş `npx`/`node`, `.`, `bin` ve boş `PATH` girdileri, eklenti kökünden ve depodan başlatma, gecikmeli genişletme açık ve kapalı, özel karakterli ve düşmanca `PLUGIN_DATA` değerleri.
- **Yalnızca sabit argümanlar:** Windows başlatıcıları `.cmd` dosyalarıdır ve `cmd.exe` `%*`'i yeniden ayrıştırır; bu yüzden hiçbir manifest bunlardan host'un yerleştirdiği bir değer (bir yol) geçirmez. Her iki başlatıcının baytları `tests/host-manifest-launch-safety.test.ts` içinde sha256 ile sabitlenir.
- **Sürücüye göreli `PATH` girdileri:** `C:bin` veya `C:.` gibi bir girdi o sürücünün geçerli dizinine göre çözülür; Antigravity bunu başlatıldığı kabuktan devralır (gizli `=C:` değişkenleri), `cd /d` ise yalnızca eklenti kökünün sürücüsünde onu değiştirir. Bu yüzden iki `.cmd` başlatıcı da `node`/`npx`'i aramadan önce kökünde olmayan her sürücünün geçerli dizinini o sürücünün köküne alır (eklenti kökü ve depo farklı sürücülerdeyken ve devralınan `=C:` depoyu gösterirken test edildi). 0.3.2 başlatıcılarında bu yoktur: orada, kullanıcının `PATH`'i deponun sürücüsü için sürücüye göreli bir girdi taşıdığında ve Antigravity o sürücüdeki geçerli dizini depo olan bir kabuktan başlatıldığında, eklenti kökünden farklı bir sürücüdeki depo `node`/`npx` sağlayabiliyordu. Kalıntı: böyle bir girdi artık o sürücünün kök dizinine göre çözülür, bir depo bunu sağlayamaz; `causoryn doctor`, tam nitelikli olmayan her `PATH` girdisini (boş girdiler dahil) listeler.
- **`cmd.exe /c` başlatmasının açık bıraktıkları (kalıntılar):** (a) cmd.exe başlatıcıdan önce kullanıcının Command Processor `AutoRun`'unu (`HKLM`/`HKCU\Software\Microsoft\Command Processor`) çalıştırır; `stdout`'a yazan bir AutoRun (örneğin `>nul` olmadan `chcp 65001`) ilk JSON-RPC satırından önce yazdırır ve Causoryn dahil bir `.cmd` dosyasından başlatılan her MCP sunucusunun protokolünü bozar. `causoryn doctor --client antigravity`, Windows'ta bir AutoRun tanımlıyken uyarır. (b) cmd.exe tırnaklı kurulum yolunu kendi `/c` satırında ayrıştırır: `&`, `^` veya tanımlı bir `%NAME%` ya da kayıt defterinde gecikmeli genişletme açıkken tanımlı bir `!NAME!` içeren kurulum yolu bulunamaz ve hiçbir şey başlamaz (güvenli biçimde başarısız; ölçüldü: boşluklar, `( )`, tanımsız bir `!x!` ve gecikmeli genişletme kapalıyken `!` normal başlar).
- **Workspace:** sunucunun çalışma dizini eklenti köküdür; `--allow-cwd` onu eklenti kurulum dizini olarak reddeder ve workspace MCP `roots/list` üzerinden bağlanır. agy, kendi süreç dizini oturum dizininden farklıysa `[<agy süreç dizini>, <oturum dizini>]` gönderir; `--client antigravity` ile Causoryn yalnızca son kökü (oturum dizinini) dikkate alır ve bu kök güvensizse (örneğin `$HOME`) agy'nin kendi süreç dizinine düşmek yerine bağsız kalır; diğer tüm istemciler ilk güvenli kökü bağlar. Depo kökü eklentisi npm'den `causoryn@0.6.0` çalıştırır; aynı kurallar onda da geçerlidir.
- **Görünür başlangıç reddi:** `plugin-mcp-launcher.mjs` veya sunucu başlamayı reddederse (Node.js sürümü, sürüm sabiti, paket, sunucu bundle'ı, CLI argümanları, `CAUSORYN_CONFIG`), gerekçe `stderr`'e yazılır ve host'un `initialize` dahil her JSON-RPC isteği `-32000` `Causoryn could not start: <gerekçe>` hatasıyla yanıtlanır; böylece host yalnızca kapanan bir bağlantı yerine gerekçeyi alır (Antigravity'nin bunu nasıl gösterdiği ölçülmedi; sunucu tarafı retler 0.4.0'dan itibaren geçerlidir). `[causoryn-antigravity]` reddi (eksik veya geçersiz `PLUGIN_DATA`) yalnızca `stderr` satırı ve çıkış `2`'dir; o noktada henüz Node çalışmaz.

İki kök manifest daha diğer MCP istemcilerine hizmet eder: `mcp.json` (`type: "stdio"`, `cwd: ${PLUGIN_ROOT}` ve `npx -y --ignore-scripts --prefix ${PLUGIN_DATA} causoryn@0.6.0 mcp --allow-cwd --auto-data-dir` içeren taşınabilir `mcpServers.causoryn`) ve `server.json` (MCP Registry girdisi `io.github.mrbekox/causoryn`, npm paketi `causoryn`, `stdio` taşıması, runtime argümanları `--ignore-scripts --prefix=~/`, paket argümanları `mcp --allow-cwd --auto-data-dir`, ortam değişkeni `NoDefaultCurrentDirectoryInExePath=1`). Registry biçiminde çalışma dizini veya eklenti kökü alanı yoktur; bu yüzden bir registry istemcisi `npx`'i proje dizininde çalıştırabilir. `--prefix=~/` (npm'in kendisi genişletir) npm'in ana dizini proje olarak kullanmasını sağlar; böylece projenin `.npmrc` dosyası ve commit edilmiş bir `node_modules/causoryn` artık npm'in neyi çalıştıracağına karar vermez; sunucu yine istemcinin çalışma dizininde başlar, bu yüzden `--allow-cwd` workspace'i bağlamaya devam eder. `NoDefaultCurrentDirectoryInExePath=1`, Windows'ta `cmd.exe`'nin `causoryn` veya `node` için proje dizininde aramasını engeller. npm `<cwd>/node_modules/.bin` dizinini hâlâ `PATH`'e koyar; bu yüzden paketin bin'i shebang'siz bir başlatıcıdır (`scripts/causoryn.cmd`, hem POSIX `sh` hem `cmd.exe` okur) ve CLI'yi `PATH`'te bulunan bir `node` yerine npm'in çalıştırdığı mutlak Node ile (`npm_node_execpath`) başlatır; Node'a hiçbir seçenek geçirmez (worker thread'ler seçenekleri devralır). Windows'ta argümanları `cmd.exe`'ye bir daha ayrıştırtmaz: onları ayrıştırmadan, UTF-8 olarak `%LOCALAPPDATA%\causoryn\argv` altındaki iki dosyaya yazar (oraya varsayılan olarak yalnızca kullanıcı, SYSTEM ve yöneticiler yazabilir; bu dosyalara yazabilen biri argümanları seçer) ve Node argümanları oradan alır; böylece CLI'ye eskisi gibi birebir ulaşırlar; yalnızca `FOR` değişkeni başvurusu (`%~`, `%#`, `%]`) içeren bir argüman reddedilir (çıkış `2`). Belgelenmiş artık sınırlar: POSIX'te registry girdisi kötü niyetli bir depoya karşı koruma sağlamaz, çünkü npm komutu o `PATH`'te bulunan çıplak bir `sh` ile başlatır ve deponun `node_modules/.bin/sh` dosyası önce çalışır (Causoryn bunu sonradan bildirir: npm exec sunucuyu ilk `sh`'i sistem kabuğu olmayan ya da ondan önce bir `node_modules/.bin/sh` listeleyen bir `PATH` ile başlattığında sunucu bir `stderr` satırı yazar ve bir `causoryn_status` uyarısı ekler; `causoryn doctor` da `[npx Launch]` altında uyarır); istemci `npx`'i kendisi çözer; PowerShell veya Git Bash'ten çalıştırılan global bir kurulum `cmd.exe /c` üzerinden geçer ve `cmd.exe` boşluk içermeyen bir argümandaki `&`, `|`, `<`, `>`, `^` ve `%AD%` üzerinde işlem yapar; kurulu bin'i kabuk olmadan başlatan bir istemci `Exec format error` alabilir (shebang yok; örneğin macOS'ta). `causoryn setup` mutlak Node ikilisini ve runtime yolunu kaydederek bunların hepsinden kaçınır.

---

## 3. Doğrulama durumu — `agy` 1.5.16 ölçümleri ve `NOT RUN` kalan adımlar

**`agy` CLI doğrulama hostunda kurulu: `agy` 1.5.16 (Windows).** Başlatma ölçümleri oturum açmış bir hesapla, model çağrısı yapmadan, birkaç sunuculu bir taklit (stub) eklentiyle yapıldı; her sunucu hangi `node` ile, hangi dizinde ve hangi MCP kökleriyle başladığını kaydetti. Bu ölçümler taklit eklentiyle yapıldı; Causoryn eklentisinin kendi canlı Antigravity oturumları aşağıdaki tabloda ve doğrulama sınırının 4. maddesinde kayıtlıdır.

| Ölçüm (agy 1.5.16, Windows) | Sonuç |
|---|---|
| Çıplak `"command": "node"` (`cwd` olsun olmasın); agy'nin süreç dizininde ya da göreli bir `PATH` girdisinin (`bin`, `.`) gösterdiği yerde `node.exe`/`node.cmd` var (6 senaryo) | Sunucu **hiç başlamadı** (Go `os/exec` `ErrDot`); yerleştirilen dosya çalışmadı |
| Ayırıcılı göreli `command`: `bin/launch.cmd`, `bin\launch.cmd` ve uzantısız `bin/launch` | Eklenti köküne eklendi; 6 senaryonun hepsinde ve temiz koşularda gerçek `node` ile, `cwd` = eklenti kökü olarak başladı (uzantısız biçim `PATHEXT` ile `.cmd`'ye çözüldü) |
| `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` | `args`, `env` ve `cwd` içinde genişletilir, `command` içinde genişletilmez; sunucunun ortamında `PLUGIN_ROOT` ve `PLUGIN_DATA` (ileri eğik çizgi, `C:/path/…`) |
| Eklenti sunucularına gönderilen MCP kökleri | İki dizin farklıysa `[<agy süreç dizini>, <oturum dizini>]`, örneğin `["file:///…/hostcwd","file:///…/repo"]`; aynıysa tek kök |
| Deponun kendi `.agents/mcp_config.json` ve `.agents/plugins/<x>` dosyaları | Başlatılmadı |
| `agy plugin install <dizin>` (Linux, WSL, agy 1.5.20) | Mod `755` korundu (`444` → `644`); POSIX başlatıcısı çalıştırılabilir kalır |

`agy plugin validate --strict` (oturum açmadan; yalıtılmış `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA` ve `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, böylece agy Windows Credential Manager'daki belirteci okumaz):

| Dizin | Sonuç |
|---|---|
| `packages/causoryn` (`build-package` sonrası sahnelenmiş paket) | `✔ Validation passed` — `skills 5 · agents 0 · rules 0 · hooks 0 · mcpServers 1 · sidecars 0` |
| `integrations/antigravity/causoryn` (`mcp.json` kaldırıldıktan sonra) | `✔ Validation passed` — `skills 0 · agents 0 · rules 0 · hooks 0 · mcpServers 1 · sidecars 0` |
| Depo kökü | Başarısız (çıkış `1`): `⚠ mcp.json: never loaded: mcp.json is read only for Agent Plugins plugins (plugin.json "$schema": …). Move the servers to mcp_config.json` → `Error: validation failed in strict mode: 1 warning`. Kök `mcp.json` diğer MCP istemcilerine hizmet ettiği için yerinde kalır; Antigravity sunucuyu `mcp_config.json`'dan başlatır |

Üçünde de bilgi notu olarak `plugin.json: no logo` görülür (strict doğrulamayı düşürmez).

Canlı Antigravity oturumları (Windows, kullanıcının hesabı, model çağrısıyla; her koşudan sonra yapılandırma geri yüklendi):

| Tarih | `agy` | Paket | Ne çalıştırıldı | Sonuç |
|---|---|---|---|---|
| `2026-11-30` | `1.5.16` | sonraki sürümün yerel build'i (paket dizini) | `agy plugin install`; örnek bir projede `agy -p` (tek koşuluk `--settings` izni) | `causoryn_causoryn` sunucusu `scripts/causoryn-plugin` üzerinden başladı, oturum kökü bağlandı; `causoryn_status`, `causoryn_find_symbols` ve `causoryn_get_symbol_context` çağrıldı. Sonra `agy plugin uninstall`; kullanıcı yapılandırması hash ile değişmedi |
| `2026-12-01` | `1.5.20` | 0.5.0'ın yerel build'i | örnek bir projede `agy -p` | `causoryn_find_symbols`, `causoryn_get_symbol_context` ve `causoryn_map_system` doğru cevap verdi; gereken izin `mcp(causoryn_causoryn/*)` |
| `2026-12-04` | `1.5.20` | yayımlanmış `causoryn@0.5.2` | örnek bir projede `agy -p` | Aynı üç araç çağrıldı, cevap doğruydu. İlk `agy plugin install` "Access is denied" verdi, ikinci deneme geçti. `mcp_config.json` yedekle bayt bayt aynı geri yüklendi |
| `2026-12-04` | günlükte kayıtlı değil | 0.5.3 dal paketi (yayımdan önce), C# örnekli proje | `agy -p`; izin listesine `get_agent_context` ve `get_evidence` eklenerek | `TaxCalculator.Apply` ve Roslyn doğrulamalı çağıranı bulundu, `Generated.cs` tanısı raporlandı; `mcp_config.json` yedekle bayt bayt aynı geri yüklendi |
| `2026-12-06` | `1.5.24` | entegrasyon dalı build'i `4906b68` (yayımdan önce; tarball sha256 `707d79fffcbf218cafba4e540fab4f77e2c259bd1797ab6cb2f80ef205fd240b`, bundle pin `2ba34308…`) | plugin yerel marketplace'ten kuruldu (ilk `agy plugin install` bir kez "rename … Access is denied" verdi, yeniden deneme çalıştı); Express + OpenAPI örnek projesinde `agy -p` ile `causoryn_status`, `causoryn_find_symbols`, `causoryn_preflight_change`, bir düzenleme (`Order.total` `number` iken `string`) ve `checks: ["contracts"]` ile `preflightId` kullanan `causoryn_verify_change` | Sunucu 11 araç listeledi. `targetFiles: ["src/app.ts"]` ile preflight 2 `contractChecks` verdi (ikisi `produces` / `verified`); `getOrder` sembolüyle 0 verdi (belgelenmiş `app` alıcı sınırı: çapa dosyaya bağlanır). Verify `blocking_findings` verdi: contracts denetimi `evaluated`, 2 `response-property-type-changed` `breaking_candidate` drift kaydı |
| `2026-12-06` | `1.5.25` | SDK v2 dal build'i `b75527a` (yayımdan önce; tarball sha256 `77e052cfbb74afd7c64f28b97d941f47e149dde903614cf5859045db22b9e779`, bundle `aa371ac5…`) | plugin yerel marketplace'ten kuruldu; Express + OpenAPI örnek projesinde `agy -p` ile aynı çağrı dizisi (`causoryn_status`, `causoryn_find_symbols`, `causoryn_preflight_change`, bir düzenleme ve `causoryn_verify_change`) | `agy` 1.5.25 `server/discover` (2026-07-28) gönderir. İlk `tools/call` `input_required` ve `inputRequests` içinde `roots` aldı; `agy` `inputResponses` içinde `roots` ile yeniden denedi ve workspace bağlandı. Tam koşu geçti ve önceki `2026-12-06` satırıyla aynı sonuçları verdi (11 araç; 2 `contractChecks`; 2 `breaking_candidate` ile `blocking_findings`). `agy` ayrıca 2026-07-28 bağlantısında 2025 dönemine ait `notifications/roots/list_changed` gönderir (ölçümde `server/discover`'dan yaklaşık 6,6 sn sonra); bkz. bölüm 11 |

Uygulanan kural: çalıştırılmayan adımlar açıkça raporlanır. (Projenin iç teknik şartnamesindeki raporlama kuralına atıfla: TŞ §22 kuralı uygulanır — §22 "agy CLI yoksa çalıştırılmadı diye açıkça raporla".)

**Doğrulama sınırı:**

1. **Doğrudan `stdio` protokol doğrulaması (otomatik, 0.3.0 kodu):** `npm run build:bundle --workspace packages/mcp-server`, `integrations/antigravity/causoryn/scripts/mcp-server.mjs` dosyasını (`index-worker.mjs` ve vendored `better-sqlite3` ile birlikte) sahneledikten sonra `integrations/antigravity/causoryn/test/antigravity-plugin.test.ts`, eklenti dizininde `mcp_config.json` içindeki birebir `command`, `args` ve `env` ile gerçek bir alt süreç başlatır ve şunları denetler: `initialize` → `serverInfo.name` `causoryn` ve güncel `SERVER_VERSION`; `tools/list` → tam olarak 11 `core` aracı; `causoryn_status` → `data.authorized: false` ile `status: "ok"`; `causoryn_map_system` → `WORKSPACE_NOT_AUTHORIZED`; `stdout` üzerinde tam olarak dört JSON-RPC 2.0 satırı; `stderr` üzerinde hazır mesajı; çıkış kodu `0`. Bundle sahnelenmemişse test atlanır.
2. **Paketlenmiş `setup` / `doctor` / `--uninstall`:** izole bir geçici `$HOME` içinde doğrulandı (`packages/causoryn/test/setup-and-doctor.test.ts`, `tests/causoryn-setup.test.ts`, `tests/causoryn-doctor.test.ts`). Doğrulama hostunun gerçek `~/.gemini` profili değiştirilmedi.
3. **Manifest biçimleri ve başlatıcılar (otomatik):** `tests/host-manifest-launch-safety.test.ts` iki Antigravity manifestini sabit biçimlerine bağlar; uçtan uca testleri komutu Antigravity gibi çözer (eklenti köküne ekleme, `PATHEXT`), sahnelenmiş paketi başlatır ve `[agy başlangıç dizini, oturum dizini]` köklerinden oturum dizinini bağlar (depo kökü testi gerçek ağ yerine bir `npx` taklidi kullanır). `packages/causoryn/test/plugin-root-launcher.test.ts` ve `tests/antigravity-root-launcher.test.ts` başlatıcıları yerleştirilmiş `node`/`npx` matrisine karşı koşar.
4. **Canlı Antigravity oturumları:** yukarıdaki tabloda kayıtlıdır (Windows, `agy` 1.5.16, 1.5.20, 1.5.24 ve 1.5.25; `causoryn_preflight_change` ve `causoryn_verify_change` çağrıları 2026-12-06 satırlarında). `NOT RUN` kalanlar: macOS'ta `agy`, depo kökü plugin'inin canlı kurulumu ve `agy plugin list` için kayıt.

## 4. Monorepo fikstürü için ön koşullar

1. **`agy` CLI** — `agy plugin validate --strict` oturum açmadan çalışır (bölüm 3); `install` / `list` ve canlı bir oturum, oturum açmış bir hesap gerektirir. Yerleşik Antigravity eklenti yükleyicisi `plugin.json` + `mcp_config.json` dosyalarını doğrudan eklenti dizininden okur.
2. **Node.js ≥ 24** (kök `package.json` → `engines.node`).
3. **Derlenmiş ve sahnelenmiş bundle:** `npm run build:bundle --workspace packages/mcp-server`. Script yalnızca `packages/mcp-server/package.json` içinde tanımlıdır; kökte `--workspace` olmadan koşulursa `Missing script` hatasıyla başarısız olur. Komut, `packages/mcp-server/dist/` altına `bundle-manifest.json` (41 SHA-256 girdisi), `mcp-server.mjs`, `index-worker.mjs`, `tree-sitter-worker.mjs`, `tree-sitter/`, `mcp-server.mjs.LEGAL.txt` ve `node_modules/better-sqlite3/` (LICENSE, `package.json`, `lib/`, `prebuilds/`) yazar; ardından aynı dosyaları `integrations/antigravity/causoryn/scripts/` altına kopyalar (gitignored). Artefakt **tek başına bir dosya değildir**: `better-sqlite3`, `.node` binary'leri esbuild tarafından gömülemeyen native bir eklentidir; bu yüzden `mcp-server.mjs`, yanındaki `node_modules/better-sqlite3/` diziniyle birlikte taşınmalıdır.

## 5. Monorepo fikstür düzeni (`integrations/antigravity/causoryn/`)

| Bileşen | Durum |
|---|---|
| `plugin.json` | Mevcut (`$schema` çıkarıldı; yalnızca yerleşik yükleyicinin kabul ettiği anahtarlar) |
| `mcp_config.json` | Mevcut (yerleşik yükleyicinin okuduğu tek MCP tanımı; `"${PLUGIN_ROOT}/scripts/mcp-server.mjs"`) |
| `mcp.json` | Yok: `agy plugin validate --strict`, Agent Plugins `$schema`'sı olmayan bir eklentideki `mcp.json` için `mcp.json: never loaded` uyarısı verir ve strict doğrulama başarısız olur |
| `README.md` | Mevcut (kurulum, güvenlik modeli ve doğrulama durumu) |
| `scripts/mcp-server.mjs` (+ `index-worker.mjs`, `node_modules/better-sqlite3/`, `bundle-manifest.json`) | `npm run build:bundle --workspace packages/mcp-server` ile deterministik olarak sahnelenir (gitignored) |
| `skills/` | Fikstürün parçası değildir. Beş kanonik skill, depodaki `skills/` dizininde ve `packages/causoryn` paketinde yayımlanır. |
| `agents/`, `rules/`, `hooks.json` | Dahil değil (isteğe bağlı, başlanmadı) |

**Manifest ve yol çözümlemesi:**

- Yerleşik Antigravity eklenti yükleyicisi (`agy-customizations/docs/plugins.md`, `plugin/SKILL.md:200-266`), eklenti kökündeki **`mcp_config.json`** dosyasını okur ve `${PLUGIN_ROOT}` token'ını eklenti dizinine genişletir (`mcp-app-development/SKILL.md`); bu yüzden giriş `"${PLUGIN_ROOT}/scripts/mcp-server.mjs"` olur. Token'sız çıplak göreli bir yol (`scripts/mcp-server.mjs`), `node` tarafından host'un çalışma dizinine (analiz edilen bir depo olabilir) göre çözülürdü; fikstür testi bu biçimi reddeder.
- MCP sunucu adları Antigravity eklentileri arasında tek bir ad alanını paylaşır (`plugin/SKILL.md:304-306`); bu yüzden manifest genel bir ad yerine eklentiye özgü **`causoryn`** anahtarını kullanır.
- Bu geliştirme fikstürü sahnelenmiş bundle'ı çıplak `node` ile başlatır. agy'nin süreç dizininde ya da göreli bir `PATH` girdisinin gösterdiği yerde yerleştirilmiş bir `node` bulunursa Antigravity bu sunucuyu başlatmaz (bölüm 3; dosyayı çalıştırmaz). Yayımlanan eklentiler bu yüzden eklenti kökü başlatıcılarını kullanır (bölüm 2).

### `plugin.json` (fikstürün birebir içeriği)

```json
{
  "name": "causoryn",
  "displayName": "Causoryn",
  "version": "0.6.0",
  "description": "Local, evidence-backed codebase and change intelligence via MCP.",
  "suggestedPrompts": [
    "Map this workspace and show evidence for critical dependencies",
    "Run a change preflight for the selected endpoint",
    "Verify my working-tree changes against architecture contracts"
  ]
}
```

| Alan | Değer | Amaç |
|---|---|---|
| `name` | `causoryn` | Global olarak benzersiz eklenti anahtarı |
| `displayName` | `Causoryn` | Yükleyici arayüzündeki başlık |
| `version` | `0.6.0` | `packages/mcp-server/src/version.ts` (`SERVER_VERSION`) ile senkron tutulur |
| `description` | `Local, evidence-backed codebase and change intelligence via MCP.` | Yükleyici kartı metni |
| `suggestedPrompts` | Üç başlangıç prompt'u | Yükleyici kartı / ayrıntı görünümü |

**`$schema` neden çıkarıldı:** yerleşik yükleyici (`plugin/SKILL.md:228-266`) üst düzey anahtar olarak yalnızca `name`, `description`, `logo`, `suggestedPrompts`, `displayName`, `version`, `author`, `homepage`, `repository` ve `disabled` alanlarını kabul eder ve bilinmeyen alanları (`$schema` ve `mcpServers` dahil) sessizce atar. Fikstür testi bu izin listesini zorunlu kılar ve `plugin.json` içinde `$schema` veya `mcpServers` bulunmasını reddeder.

### `mcp_config.json` (birincil — yerleşik yükleyici)

```json
{
  "mcpServers": {
    "causoryn": {
      "command": "node",
      "args": [
        "${PLUGIN_ROOT}/scripts/mcp-server.mjs"
      ],
      "cwd": "${PLUGIN_ROOT}",
      "env": {
        "CAUSORYN_CONFIG": "{\"allowRoots\":[]}"
      }
    }
  }
}
```

| Alan | Değer | Kural |
|---|---|---|
| `mcpServers.causoryn` | Sunucu anahtarı `causoryn` | Paylaşılan sunucu ad alanında çakışmaları önler |
| `command` | `node` | Yerel `stdio` süreci; LLM veya harici API çağrısı yok |
| `args[0]` | `"${PLUGIN_ROOT}/scripts/mcp-server.mjs"` | Sahnelenmiş, derlenmiş esbuild çıktısı; ham `.ts` giriş noktaları, çıplak göreli veya mutlak yollar ve üst dizin kaçışları fikstür testi tarafından reddedilir |
| `cwd` | `"${PLUGIN_ROOT}"` | Sunucu analiz edilen bir projede değil, eklenti dizininde başlar; fikstür testi proje dizini olan bir `cwd` değerini reddeder |
| `env.CAUSORYN_CONFIG` | `{"allowRoots":[]}` | **Default deny**; `parseCausorynServerConfig` ile doğrulanır (katı nesne, mutlak `allowRoots`); bir kök yetkilendirilene kadar workspace araçları `WORKSPACE_NOT_AUTHORIZED` döner |

### Çıplak `stdio.ts` ve paketlenmiş `cli-stdio.ts`

- **Çıplak monorepo giriş noktası (`packages/mcp-server/src/stdio.ts`, bu fikstürün kullandığı):** `process.argv` okumaz. Konfigürasyonu yalnızca `CAUSORYN_CONFIG` ve `CAUSORYN_TOOL_PROFILE` ortam değişkenlerinden gelir; fikstür manifestinin `--data-dir` geçirmemesinin nedeni budur, veri yolları `CAUSORYN_CONFIG` içinde beyan edilir. `storage.dataDbPath` olmadan graph bellekte tutulur.
- **Paketlenmiş giriş noktası (`packages/causoryn/dist/mcp-server.mjs`, `packages/mcp-server/src/cli-stdio.ts` kaynağından derlenir):** `--allow-cwd`, `--root`, `--auto-data-dir`, `--data-dir`, `--client`, `--tool-profile` ve `--output-schema` bayraklarını, ayrıca dinamik MCP `roots/list` workspace bağlamasını destekler. `npx causoryn@0.6.0 setup --client antigravity --yes` bu giriş noktasını kaydeder.

**Hostlar arası kural:** `mcp.json` dosyasını hostlar arasında asla birebir kopyalamayın. Claude Code ([claude-code.md](claude-code.md)), Codex ([codex.md](codex.md)) ve ZCode ([zcode.md](zcode.md)) her biri kendi konfigürasyon biçimini ve değişken token'larını kullanır.

## 6. Kurulum adımları — `validate`, kurulum, oturum ve kaldırma canlı koşuldu; `list` ve fikstür kurulumu `NOT RUN`

```bash
# 0) Bundle'ı derle ve fikstürün scripts/ dizinine sahnele (deterministik;
#    kök package.json'da build:bundle script'i olmadığından --workspace zorunludur)
npm run build:bundle --workspace packages/mcp-server

# 1) Manifest doğrulama — agy 1.5.16 ile oturum açmadan koşuldu (bölüm 3): ✔ Validation passed
agy plugin validate --strict ./integrations/antigravity/causoryn

# 2) Kurulum — oturum açmış bir hesap gerektirir; paket dizini için canlı koşuldu (bölüm 3); bu fikstür dizini için kayıt yok: NOT RUN
agy plugin install ./integrations/antigravity/causoryn

# 3) Listeleme — kayıt yok: NOT RUN
agy plugin list

# 4) Araç keşfi — agy üzerinden `agy -p` ile canlı koşuldu (bölüm 3). Doğrudan stdio spawn testi
#    ayrıca 11 core aracını doğruladı (packages/mcp-server/src/version.ts içindeki CORE_TOOL_NAMES).
```

1. adım bölüm 3'teki çıktıyla koşuldu. 2. ve 4. adım paket dizini için canlı koşuldu ve bölüm 3'teki tabloda kayıtlıdır; bu sayfadaki fikstür dizini örneği ve 3. adım (`agy plugin list`) için çalıştırıldığına dair kayıt yoktur: bu doküman hazırlanırken çalıştırılmış değildir (`NOT RUN`). Sonuçlar [Uyumluluk Matrisi](../compatibility-matrix.md)'ndedir.

**Temizlik protokolü:** canlı bir smoke koşusunda kullanıcının gerçek yapılandırmasına kalıcı değişiklik bırakılmaz: kurulum izole bir test kapsamında yapılır ve **smoke sonunda plugin kaldırılır**. `agy` için kaldırma alt komutu `agy plugin uninstall`'dır ve 2026-11-30 canlı koşusunda doğrulandı (bölüm 3); diğer hostlardaki karşılıkları `claude mcp remove` ve `codex mcp remove` komutlarıdır.

## 7. Konfigürasyon: `CAUSORYN_CONFIG` (çıplak giriş noktası)

Çıplak `stdio.ts` giriş noktası için tek konfigürasyon kaynağı `CAUSORYN_CONFIG`'dir (`parseCausorynServerConfig` ile doğrulanan JSON):

```bash
# Bir workspace kökünü yetkilendir (salt okunur analiz; default deny'dan çıkar)
CAUSORYN_CONFIG='{"allowRoots":["/path/to/your-project"]}'

# Graph'ı ve Living Wiki'yi workspace'in DIŞINDAKİ bir veri kökünde kalıcı tut
CAUSORYN_CONFIG='{"allowRoots":["/path/to/your-project"],"storage":{"dataDbPath":"/path/to/causoryn-data/graph.sqlite"},"wiki":{"dataDbPath":"/path/to/causoryn-data/graph.sqlite"}}'
```

- `${PLUGIN_ROOT}`, salt okunur eklenti kurulum köküdür. Hiçbir zaman analiz edilen bir workspace kökü değildir; `allowRoots` içinde her zaman açık, mutlak proje yolları beyan edin.
- Yazma işlemleri yalnızca workspace dışında beyan edilmiş veri veya çıktı konumlarında yapılır. `wiki.dataDbPath` yoksa `causoryn_wiki_build`, `PATH_DENIED` ile fail-closed davranır; `output.allowedOutputDirs` yoksa `causoryn_export_documentation`, `EXPORT_NOT_ALLOWED` ile fail-closed davranır. Beyan edilen yollar mevcut olmalı (veritabanı dosyaları için üst dizin) ve yetkili tüm köklerin dışında bulunmalıdır.

## 8. Araç profilleri, veri dizini ve ilk çalıştırma

**Araç profilleri.** Sunucu `core` profiliyle başlar: 11 araç (`causoryn_status`, `causoryn_map_system`, `causoryn_find_symbols`, `causoryn_get_symbol_context`, `causoryn_trace`, `causoryn_get_agent_context`, `causoryn_preflight_change`, `causoryn_verify_change`, `causoryn_contracts`, `causoryn_get_evidence`, `causoryn_export_documentation`); `outputSchema` varsayılan olarak `tools/list` yanıtından çıkarılır (yanıtlar yine de doğrulanır). `wiki`, 8 `causoryn_wiki_*` aracını ekler; `history`, `causoryn_compare_architecture` ve `causoryn_architecture_timeline` araçlarını ekler; `insights`, `causoryn_insights` ve `causoryn_git_insights` araçlarını ekler (core ile 13 araç); `full` ise 34 araç kaydeder (29 legacy araç ile `causoryn_status`, `causoryn_trace`, `causoryn_contracts` ve 2 insights aracı; yerini yenisine bırakan legacy araçlar deprecation notu taşır). Öncelik `--tool-profile` > `CAUSORYN_TOOL_PROFILE` > `CAUSORYN_CONFIG.toolProfile` > `core` şeklindedir; verilen her değer doğrulanır ve bilinmeyen bir ad sunucuyu başlangıçta durdurur.

- **`setup` tarafından yazılan girdi:** `npx causoryn@latest setup --client antigravity --tool-profile wiki,history --yes` çalıştırın ya da elle `args` dizisine `"--tool-profile", "wiki,history"` ekleyin veya `"env": { "CAUSORYN_TOOL_PROFILE": "full" }` ekleyin. `setup` yeniden çalıştırıldığında girdinin `env` nesnesi, `--tool-profile` ve `--output-schema` argümanları ve eklediğiniz diğer anahtarlar korunur; profili değiştirmek için `setup --tool-profile <list>` verin.
- **Fikstür (çıplak giriş noktası):** CLI bayrağı almaz; `env` içinde `CAUSORYN_CONFIG`'in yanına `"CAUSORYN_TOOL_PROFILE": "full"` ekleyin ya da `CAUSORYN_CONFIG` JSON'u içinde `"toolProfile": "full"` ayarlayın.

**Veri dizini.** `--auto-data-dir` ile paketlenmiş giriş noktası indeksi `<base>/workspaces/<slug>-<hash12>/graph.sqlite` altında tutar (export'lar `.../exports/` altında); taban dizin önceliği her host için `--data-dir` > `~/.causoryn` şeklindedir (`ZCODE_PLUGIN_DATA` yalnızca `~/.causoryn` kullanılamadığında yedek). Tüm hostlar workspace başına bu tek veritabanını paylaşır; `--client antigravity` yalnızca tanılama etiketidir (`build_leases.host_label`) ve `build_leases` tek yazıcı kilidi (lease), iki sürecin aynı anda snapshot yayımlamasını engeller. 0.3.0 öncesi sürümlerden kalan host başına `graph-<client>.sqlite` dosyaları eksik bir `graph.sqlite`'a bir kez kopyalanır (en yeni geçerli olan) ve yerinde bırakılır; `causoryn doctor` bunları listeler. Dizinler `0700` olarak oluşturulur ve yetkili tüm köklerin kesinlikle dışında olmalıdır.

**İlk çalıştırma.** İndeksleme bir `worker_threads` worker'ında çalışır. Paketlenmiş giriş noktasında, ilk indeks yayımlanmadan önce yapılan bir araç çağrısı en fazla `CAUSORYN_INDEX_WAIT_MS` (varsayılan `15000`) kadar bekler, ardından `data.status: "indexing"` ve `retryAfterMs` ile `status: "partial"` döner. `--allow-cwd` güvensiz başlangıç dizinlerini (`$HOME`, dosya sistemi kökleri, sistem dizinleri, `~/.gemini`, eklenti kurulum dizinleri, veri dizini) reddeder ve ardından MCP `roots/list` ile bildirilen bir workspace'e bağlanır: `--client antigravity` ile yalnızca Antigravity'nin listenin sonunda bildirdiği oturum dizini; bu dizin güvensizse sunucu bağsız kalır (0.4.0'dan itibaren). Diğer istemciler ilk güvenli kökü bağlar.

### Sorun giderme

| Belirti | Neden ve çözüm |
|---|---|
| `setup` desteklenen bir host algılanmadığını söylüyor | Ne `~/.gemini/antigravity` ne de `~/.gemini/config/mcp_config.json` mevcut (tek başına `~/.gemini` sayılmaz). `--client antigravity` değerini açıkça geçin. |
| `setup`, `cli/malformed-json` ile duruyor | `mcp_config.json` dosyalarından biri geçerli JSON değil veya `mcpServers` bir nesne değil. Dosyayı düzeltin veya `.causoryn.backup` yedeğini geri yükleyin; hiçbir şey yazılmadı. |
| `doctor`, giriş script'i için `ERROR` gösteriyor | `~/.causoryn/runtime` veya özgün kurulum silinmiş. `npx causoryn@0.6.0 setup --client antigravity --yes` komutunu yeniden çalıştırın. |
| `setup`, `skipped skill <name>: … was not created by Causoryn` (veya `… was changed after Causoryn installed it`) raporluyor | Causoryn skill adına sahip, setup'ın kendisinin kurduğunu kanıtlayamadığı bir `SKILL.md` var: kendi skill'iniz ya da düzenlediğiniz bir Causoryn skill'i. Dosya korundu. Olduğu gibi bırakın ya da başka yere taşıyıp Causoryn'in sürümünü kurmak için setup'ı yeniden çalıştırın. |
| `setup`, `Refusing to use <dir>: it is writable by other users` veya `… it is owned by another user` ile duruyor | POSIX'te mevcut bir `~/.causoryn`, sahnelenen runtime'ı ve skill kurulum kaydını tuttuğu için size ait olmalı ve grup veya diğerleri tarafından yazılabilir olmamalıdır. `chmod go-w ~/.causoryn` çalıştırın ya da dizini silin veya kullanıcınıza verin, ardından setup'ı yeniden çalıştırın; hiçbir şey değiştirilmedi. |
| `setup`, `<file> changed while setup was running, so it was left as it is` ile duruyor | Setup'ın değiştirmeyi veya kaldırmayı planladığı bir skill dosyası koşum sırasında değişti (örneğin onay istemi açıkken) ve olduğu gibi bırakıldı. Setup'ı yeniden çalıştırın. |
| `[causoryn-launcher]` sürüm uyuşmazlığı (çıkış `2`) | Paket dizini `--expected-version` ile eşleşmiyor. Eşleşen paket sürümünü yeniden kurun. |
| Host'un `initialize` isteği `-32000` `Causoryn could not start: <gerekçe>` ile yanıtlanıyor | Başlatıcı veya sunucu başlamayı reddetti (Node.js sürümü, sürüm sabiti, paket, bundle, CLI argümanları, `CAUSORYN_CONFIG`); gerekçe hangi denetimin reddettiğini söyler, ayrıntı `stderr`'dedir. |
| `[causoryn-antigravity] refusing to start: PLUGIN_DATA …` (çıkış `2`) | Depo kökü başlatıcısı `PLUGIN_DATA`'yı eksik, göreli, ağ yolu ya da tırnaklanamaz buldu. Antigravity bu değişkeni ayarlar; başlatıcıyı elle çalıştırıyorsanız mutlak bir yerel dizin verin. |
| Eklentinin sunucusu hiç başlamıyor (eski bir kurulum, `"command": "node"` veya `"npx"`) | Antigravity çıplak bir komutu kendi süreç dizininden arar ve orada ya da göreli bir `PATH` girdisinin gösterdiği yerde yerleştirilmiş bir `node`/`npx` bulunca reddeder. Eklentiyi bu sürümün manifestleriyle (eklenti kökü başlatıcısı) yeniden kurun. |
| Workspace araçları `WORKSPACE_NOT_AUTHORIZED` döndürüyor | `--allow-cwd` başlangıç dizinini reddetti ve `roots/list` üzerinden güvenli bir kök gelmedi ya da fikstürde hâlâ `allowRoots: []` var. Proje klasörünü açın veya kökü beyan edin (bölüm 7). |
| Wiki veya history araçları `tools/list` içinde yok | Varsayılan `core` profili. Yukarıdaki araç profili notlarına bakın. |
| `agy -p` "a tool required the "mcp" permission that headless mode cannot prompt for, so it was auto-denied" ile biter | Başsız print modu bir MCP araç çağrısından önce soru soramaz. Plugin sunucusuna `settings.json` içindeki `permissions.allow` ile izin verin ya da yalnızca bir koşu için `--settings '{"permissions":{"allow":["mcp(causoryn_causoryn/*)"]}}'` kullanın (paketli plugin'in sunucusu `<plugin>_<sunucu>` biçiminde, yani `causoryn_causoryn` adını taşır). agy 1.5.20 her aracı `mcp(causoryn_causoryn/<araç>)` olarak denetler; bu yüzden kuralda `/*` gerekir (agy 1.5.16'da yalnızca `mcp(causoryn_causoryn)` yetiyordu) ve `agy mcp list` artık plugin sunucularını listelemez. |

## 9. Uyumluluk satırı — Antigravity

| Entegrasyon | Model kullanımı | MCP kurulumu | Uyumluluk testleri | Doğrulama hostundaki durum |
|---|---|---|---|---|
| Antigravity | Kullanıcının seçtiği Antigravity modeli (Causoryn hiçbir zaman model seçmez veya geçersiz kılmaz) | `npx causoryn@0.6.0 setup --client antigravity --yes` veya eklenti: `plugin.json` + `mcp_config.json` (yerleşik yükleyici; eklenti kökü başlatıcısı `scripts/causoryn-plugin` / `scripts/causoryn-antigravity`) | Doğrudan `stdio` spawn (11 core aracı), izole `setup`/`doctor`, başlatıcı matrisleri; `agy plugin validate --strict` (agy 1.5.16) koşuldu: paket ve fikstür geçti, depo kökü kök `mcp.json` yüzünden başarısız | **Partial** — canlı oturumlar koşuldu (`agy` 1.5.16 ve 1.5.20, Windows); macOS'ta `agy` ve depo kökü plugin'inin canlı kurulumu **`NOT RUN`** (host başlatma davranışı ayrıca bir taklit eklentiyle ölçüldü) |

Hostlar arası parite, MCP tool şeması ve sözleşme düzeyinde tanımlanır; host UI/permission özdeşliği iddia edilmez ve Causoryn bir host modelini araç çağırmaya zorlayamaz.

## 10. Açık kalemler (canlı Antigravity ayağı açık kalır ve Done olarak işaretlenmez)

1. **Canlı Antigravity oturumu — paket dizini Windows'ta yapıldı (2026-11-30, agy 1.5.16, sonraki sürümün yerel build'i, kullanıcının hesabı):** paket dizininden `agy plugin install`, `causoryn_causoryn` sunucusu `scripts/causoryn-plugin` üzerinden başladı, örnek bir projede `agy -p` `causoryn_status`, `causoryn_find_symbols` ve `causoryn_get_symbol_context` çağırdı (tek koşuluk `--settings` izni) ve oturum kökü bağlandı; ardından `agy plugin uninstall`, kullanıcı yapılandırması hash ile değişmedi. Sonraki canlı oturumlar (bölüm 3, tablo): `agy` 1.5.20 ile 0.5.0 yerel build'i (2026-12-01) ve yayımlanmış 0.5.2 (2026-12-04) `causoryn_find_symbols`, `causoryn_get_symbol_context` ve `causoryn_map_system` çağırdı; 0.5.3 dal paketi (2026-12-04) C# örnekli projede doğru cevap verdi. `agy` 1.5.24 ile 2026-12-06'da entegrasyon dalı build'i `causoryn_status`, `causoryn_find_symbols`, `causoryn_preflight_change` ve `causoryn_verify_change` çağrılarıyla koşuldu (tablo). Hâlâ `NOT RUN`: depo kökü plugin'inin canlı kurulumu ve yerleştirilmiş `node`/`npx` senaryolarının Causoryn'in kendisiyle tekrarı (stub plugin ile ölçüldü).
2. **macOS ölçülmedi:** Antigravity'nin macOS'taki komut çözümlemesi, kök sırası ve kurulumdaki mod koruması ölçülmedi (Windows: agy 1.5.16; Linux mod koruması: WSL üzerinde agy 1.5.20).
3. **Depo kökünün strict doğrulaması:** kök `mcp.json` diğer MCP istemcileri için yerinde kalır; `agy plugin validate --strict` depo kökü için bu yüzden başarısız olur. Antigravity sunucuyu `mcp_config.json`'dan başlatır (agy'nin kendi uyarısı: `mcp.json` "never loaded").
4. **Geliştirme fikstürü çıplak `node` kullanır** (bölüm 5): yerleştirilmiş bir `node` fikstürün başlamasını engelleyebilir, çalıştırılmaz.
5. **Windows `cmd.exe /c` başlatması (bölüm 2):** `stdout`'a yazan bir `cmd.exe` AutoRun'u protokolü bozar (`causoryn doctor --client antigravity` uyarır) ve `&`, `^`, tanımlı bir `%NAME%` ya da gecikmeli genişletme açıkken tanımlı bir `!NAME!` içeren kurulum yolu güvenli biçimde başarısız olur.
6. **`[causoryn-antigravity]` reddi JSON-RPC ile görünmez:** eksik veya geçersiz bir `PLUGIN_DATA` yalnızca `stderr` satırı ve çıkış `2` verir (`-32000` yanıtı yok, o noktada Node çalışmaz); Antigravity `PLUGIN_DATA`'yı her eklenti sunucusu için ayarlar (ölçüldü).
7. **İsteğe bağlı eklenti özelleştirmeleri:** `agents/`, `rules/`, `hooks.json` — başlanmadı.

## 11. Protokol dönemi

Causoryn, tek bir stdio sürecinden her iki MCP protokol dönemine de yanıt verir (2025 dönemi `initialize`, 2026-07-28 `server/discover`). `agy` 1.5.25 ile ölçüldü (Windows x64, 2026-12-06): `agy` 2026-07-28 dönemini seçer (`server/discover` gönderir) ve çağrı içi roots isteğini cevaplar: ilk `tools/call` `input_required` ve `inputRequests` içinde `roots` aldı, `agy` `inputResponses` içinde `roots` ile yeniden denedi ve workspace bağlandı. Bu sayfa dönemi seçmek için bir ayar belgelemez.

2025 dönemi bağlantıda 2. bölümdeki roots bağlaması değişmez. 2026-07-28 bağlantısında sunucu roots isteği itemez ve `roots/list_changed` yoktur; workspace bağlı değilse ve istemci `roots` yeteneğini bildirirse Causoryn bir araç çağrısı içinde sorar (`causoryn_get_capabilities` dışındaki her araç, ilk cevap uygulanana kadar) ve cevap aynı file-URI, kök güvenliği ve bağlama hattından geçer ([CLI ve Konfigürasyon](../cli-and-configuration.md#34-dinamik-mcp-rootslist-bağlama)).

`agy` ayrıca 2026-07-28 bağlantısında 2025 dönemine ait bir `notifications/roots/list_changed` bildirimi gönderir (ölçümde `server/discover`'dan yaklaşık 6,6 sn sonra). Ölçülen build'de (`b75527a`) böyle bir bildirim `subscriptions/listen`'dan önce gelirse SDK bağlantıyı 2025 dönemi sayıyordu: `subscriptions/listen` `-32601 Method not found` veriyor, roots sorulmuyor ve workspace bağlanmıyordu. `agy` bildirimi geç gönderdiği için koşu geçti; yavaş ya da yoğun bir makinede sonuç zamanlamaya bağlıydı. Şimdi `initialize` isteği görülmeden gelen ve istek zarfı taşımayan `notifications/roots/list_changed` bildirimi yok sayılır ve stderr'e bir kez yazılır; 2025 dönemi bir bağlantı (önce `initialize`) etkilenmez. Düzeltme otomatik testlerle ve ham bir stdio istemcisiyle doğrulandı.

**Doğrulama durumu.** Windows x64'te `agy` 1.5.25 ile ölçüldü (2026-12-06, build `b75527a`, düzeltmeden önce). NOT RUN: düzeltilmiş build ile canlı `agy` oturumu, `agy`'nin bildirim zamanlaması başka makinelerde, macOS'ta `agy`.

## İlgili dosyalar ve kılavuzlar

- `integrations/antigravity/causoryn/plugin.json` — fikstür eklenti manifesti (yerleşik yükleyici için `$schema`'sız)
- `integrations/antigravity/causoryn/mcp_config.json` — yerleşik yükleyici için fikstürün tek MCP config'i
- `mcp_config.json`, `scripts/causoryn-antigravity`, `scripts/causoryn-antigravity.cmd` — depo kökü Antigravity eklentisi ve başlatıcıları
- `packages/causoryn/mcp_config.json`, `packages/causoryn/scripts/causoryn-plugin`, `packages/causoryn/scripts/causoryn-plugin.cmd` — npm paketi Antigravity eklentisi ve eklenti kökü başlatıcısı
- `tests/host-manifest-launch-safety.test.ts`, `tests/antigravity-root-launcher.test.ts`, `packages/causoryn/test/plugin-root-launcher.test.ts` — başlatma biçimleri, başlatıcı baytları ve yerleştirilmiş `node`/`npx` matrisleri
- `integrations/antigravity/causoryn/README.md` — kullanıcıya dönük kurulum ve güvenlik dokümantasyonu
- `integrations/antigravity/causoryn/test/antigravity-plugin.test.ts` — manifest şeması, sahnelenmiş `stdio` spawn, negatif ve dürüstlük testleri
- `packages/mcp-server/scripts/build-bundle.mjs` — `dist/` derlemesi ve `integrations/antigravity/causoryn/scripts/` altına deterministik sahneleme
- [5 Dakikada Başlangıç (İngilizce)](../en/tutorial-5-minutes.md) · [CLI ve Konfigürasyon](../cli-and-configuration.md) · [MCP Araç Sözleşmeleri](../tool-contracts.md)
- Diğer host kılavuzları: [Claude Code](claude-code.md) · [Codex CLI](codex.md) · [ZCode](zcode.md)
- [Uyumluluk Matrisi](../compatibility-matrix.md) · [English version](../en/hosts/antigravity.md)
