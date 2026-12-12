# Karar Kaydı: Java, Kotlin ve PHP için Yerleşik Tree-sitter WebAssembly Çözümleyicisi

> **Dil / Language:** **Türkçe** | [English](../en/adr/ADR-015-tree-sitter-wasm-languages.md) · [Dokümantasyon Merkezi](../README.md) · [Dil Analizörleri](../language-analyzers.md)
>
> **Durum:** **Kabul edildi; 0.6.0'da uygulandı ve yayımlandı (`CHANGELOG.md` `[0.6.0]`); canlı doğrulama bekliyor** — yalnızca otomatik CI kapsar. Canlı dört-host koşusu, Apple Silicon koşusu ve Linux/macOS süre ölçümleri `NOT RUN` durumundadır; bu kayıt onları yapılmış saymaz.
> **Tarih:** 2026-12-06.

## Bağlam

Causoryn, TypeScript/JavaScript'i süreç içinde, C#, Python, Go ve Rust'ı ise kendi araç zincirlerini (Roslyn, `python`, `go`, `cargo`) çalıştıran sidecar'larla çözümler. Java, Kotlin ve PHP için aynı yolu izlemek, kullanıcının makinesinde bir JDK, Kotlin derleyicisi ya da PHP kurulu olmasını gerektirirdi; ayrıca analiz edilen deponun derleme araçlarını çalıştırmak, [No-LLM ve salt-okunur ilke](ADR-002-no-llm.md) çerçevesinde zaten kapalı olan bir yüzeyi yeniden açardı.

Üç dil için de resmî tree-sitter grammar'ları vardır ve WebAssembly olarak derlenmiş halde yayımlanır. Bunları `web-tree-sitter` çalışma zamanı ile çalıştırmak, kullanıcıdan hiçbir araç zinciri istemeden, tamamen yerel ve deterministik bir sözdizimsel analiz sağlar.

## Karar

Java, Kotlin ve PHP, tree-sitter grammar'ları ile **yerleşik** olarak çözümlenir. Karar şu parçalardan oluşur:

1. **Tek paket, üç dil adapter'ı.** `adapters/jvm-php` paketi `java`, `kotlin` ve `php` için üç ayrı `TreeSitterAdapterPort` uygular; üçü tek bir ortak çalıştırıcıyı ve tek bir yanıt eşleyicisini paylaşır. Analizör kimlikleri ve sürümleri dil başınadır (`java-worker`, `kotlin-worker`, `php-worker`, hepsi `0.1.0`); bu yüzden bir Kotlin grammar güncellemesi yalnızca Kotlin snapshot'larını geçersiz kılar. Çalışma alanı sayıları tek kez değişir: 19 workspace paketi, 18 `tsconfig` referansı, 5 `native/*` dizini.
2. **Sabitlenmiş çalışma zamanı ve grammar'lar.** `web-tree-sitter` `0.27.2`; `tree-sitter-java` `0.23.5` (sha256 `4fdeac4c…`), `tree-sitter-kotlin` `1.1.0` (sha256 `7009d694…`), `tree-sitter-php` `0.25.2` (sha256 `48127939…`). Kaynak adresi, etiket, commit, ABI sürümü, lisans ve tam sha256 değerleri `native/tree-sitter-worker/grammars.lock.json` dosyasındadır; sürümler tam sabittir (aralık yoktur) ve yayımlanan `causoryn` paketi `"dependencies": {}` olarak kalır, çünkü çalışma zamanı worker bundle'ının içine gömülür.
3. **Dil başına ayrı Node alt süreci.** Çözümleme `packages/sidecar-ipc` üzerinden, `process.execPath` ile başlatılan bir alt süreçte yapılır (NDJSON protokol v1; sözleşme `native/tree-sitter-worker/PROTOCOL.md`). Süreç `--permission` ve yalnızca worker dizinini kapsayan tek bir `--allow-fs-read` ile başlar; ortam izin listelidir, `shell: false` kullanılır, kaynak metni ve analiz edilen dosya yolları yalnızca `stdin` üzerinden gider (komut satırında yalnızca worker dizini ve bundle yolu bulunur). Dile özgü V8 bayrakları: Java ve PHP için `--max-semi-space-size=8`, Kotlin için `--liftoff-only --max-semi-space-size=4`.
4. **Worker kaynağı.** Worker TypeScript kodu `adapters/jvm-php/src/worker/**` altında yaşar ve yalnızca `node:*`, `web-tree-sitter` ve kendi dosyalarını içe aktarır; hiçbir `@causoryn/*` paketini import etmez, böylece ana süreç ile worker arasındaki güven sınırı yalnızca JSON protokolüdür. esbuild bunu `dist/tree-sitter-worker.mjs` olarak paketler; `dist/tree-sitter/` altına `web-tree-sitter.wasm` ve üç grammar dosyası konur; hepsi `bundle-manifest.json` içinde sha256 ile listelenir (36 girdi 41 olur).
5. **Yükleme öncesi bütünlük denetimi.** Worker, her `.wasm` dosyasını gömülü kilit dosyasındaki sha256 ve bayt sayısıyla karşılaştırır; uyuşmazlıkta `GRAMMAR_INTEGRITY_FAILED` döner ve o dil için worker kullanılamaz sayılır. Worker ya da bir grammar dosyası eksik, bozuk veya değiştirilmişse indeksleme çökmez: dosyalar L0 `File` düğümü olarak kalır, açık bir uyarı yazılır ve koşu `partial` olur.
6. **Bellek aşımı kurtarması.** Bir wasm bellek hatası modülü kullanılamaz bırakır ve aynı süreçte ikinci bir `Parser.init` de başarısız olur (ölçülmüştür). Worker ilk aborttan sonra ayrıştırmayı bırakır, `partial` ve `abortedPath` döndürür; adapter tüm isteği **yeni** bir süreçte, o dosya atlanarak yeniden gönderir (en çok 3 yeniden deneme). Atlanan dosya yalnızca `File` düğümü ve `FILE_SKIPPED` tanısı alır.
7. **Zaman korumaları.** İstek süresi `max(30 s, 20 s + bayt / 64 KiB/s)`; istek son tarihi `max(T/2, T - max(5 s, T'nin %20'si))`; dosya başına ayrıştırma süre bütçesi `5.000 ms + bayt / 64` (aşılırsa `PARSE_TIME_EXCEEDED`; son tarihe takılan dosyalar `REQUEST_DEADLINE_EXCEEDED`); ilerleme çağrısı (tick) bütçesi `10.000 + bayt / 16`. Çıktı, hiçbir zaman koruması devreye girmedikçe aynı girdi için bayt düzeyinde aynıdır; devreye girdiğinde etkilenen dosyalar bunu tanı kaydıyla bildirir; ana süreç worker'ı istek süresinde öldürürse dilin tamamı "worker kullanılamıyor" uyarısıyla ve dosya başına tanı kaydı olmadan `L0`'a düşer.
8. **Parmak izi.** `fp4` şeması kalır. `java-worker@<sürüm>|javastate=<durum>|javaopts=<hash>` biçimindeki dil blokları (Kotlin ve PHP için aynı biçim) yalnızca o dilde dosya varsa yazılır; böylece mevcut çalışma alanlarının parmak izi bit bit değişmez. Türetilmiş katman belirteci `modules1` yerine `modules2` olur, çünkü Package katmanı artık `pom.xml`, `build.gradle(.kts)`, `settings.gradle(.kts)` ve `composer.json` dosyalarını da okur.
9. **Derinlik ve dürüstlük.** Üç dil de yalnızca sözdizimsel `L2` düzeyindedir: sözcüksel/sınıf kapsamı ve bildirilen türler kullanılır, ifade türü çıkarımı ve aşırı yükleme çözümü yoktur. Desteklenmeyen yapılar her yanıtta `unsupportedConstructs` ile bildirilir ve kenar uydurulmaz (ayrıntı: [Dil Analizörleri](../language-analyzers.md) bölüm 3.3). `*.gradle.kts` bir Kotlin kaynağı değil derleme betiğidir (manifest).
10. **Doctor.** `causoryn doctor`, Java, Kotlin ve PHP'yi araç zinciri gerektirmeyen **yerleşik** diller olarak raporlar; eksik ya da değişmiş bir grammar dosyası, makine yolu içermeden dosya adıyla işaretlenir.

## Değerlendirilen Alternatifler

**Birim sınırı (tek paket mi, dil başına paket mi):**

| Seçenek | Sonuç |
|---|---|
| `adapters/jvm-php`, ortak çalıştırıcı üzerinde üç dil adapter'ı | **Seçildi.** Tek çalıştırıcı, tek eşleyici, tek yedek yol, tek worker bundle; sayılan belgeler ve koruma testleri bir kez değişir. |
| `adapters/java`, `adapters/kotlin`, `adapters/php` | Reddedildi: aynı çalıştırıcı ve eşleyicinin üç kopyası, üç yeni paket; üç dil aynı motoru paylaştığı için düzen yanıltıcı olurdu. |
| Tek adapter, tüm diller için tek analizör kimliği | Reddedildi: üç grammar için tek sürüm olurdu (bir PHP düzeltmesi Java kullanıcılarını yeniden indekslerdi) ve parmak izi hangi dilin değiştiğini söyleyemezdi. |

**İzolasyon:**

| Seçenek | Sonuç |
|---|---|
| MCP süreci içinde, indeks worker thread'inde çalıştırmak | Reddedildi: bir wasm aborti modülü tüm sunucu için kullanılamaz bırakır; Kotlin MCP sürecine yaklaşık 580 MiB ekler. |
| Dil başına `worker_threads` | Reddedildi: aynı V8 yalıtımı ve bellek hesabı, `--liftoff-only` thread başına verilemez, takılmada işletim sistemi düzeyinde sonlandırma yok (yalnızca `terminate()`). |
| Dil başına alt süreç (`packages/sidecar-ipc`) | **Seçildi.** Mevcut altyapı (izin listeli ortam, `shell:false`, zaman aşımı ve süreç ağacı sonlandırma, tek satırlık NDJSON), dil başına V8 bayrağı, `--permission`, sınırlı wasm belleği ve abort sonrası taze süreç. Bedel: dil başına istek başına yaklaşık 70-90 ms Node başlangıcı. |

**Çözümleme yaklaşımı (gerekçe düzeyinde, aynı ölçüm turunda karşılaştırılmadı):**

- *Dilin kendi araç zinciri (JDK/JavaParser, Kotlin derleyicisi, PHP):* mevcut Roslyn/Python/Go/Rust sidecar'larının izlediği yol; Java, Kotlin ve PHP için kullanıcıdan bir çalışma zamanı kurulumu isterdi. Reddedildi çünkü yerleşik, araç zincirsiz bir deneyim hedeflenir.
- *Düzenli ifade veya satır tabanlı sezgiler:* yapı bilgisi (iç içe tipler, yorum ve dizge içeriği) olmadan yanlış olgu üretir; yorum veya dizge içindeki `@Test` ya da rota bildirimlerini ayıramaz. Reddedildi.

## Sonuçlar

- Java, Kotlin ve PHP için `Class`/`Interface`/`Function`/`Method`/`Test` düğümleri, `CONTAINS`, `IMPORTS`, `CALLS`, `INHERITS`, `IMPLEMENTS`, `TESTS` ve L3 rota kenarları (Spring/JAX-RS, Ktor için yalnızca `Endpoint`, Laravel/Symfony) üretilir; çözümleme etiketleri `verified`, `heuristic` ve `unresolved` kurallarına uyar.
- Dil sayısı 8'e çıkar; `coverage` çıktısı üç dili L2 olarak raporlar.
- Paket boyutu artar: worker'ın dosyaları 6.211.888 bayttır (`tree-sitter-worker.mjs` 1.085.974 bayt + dört `.wasm` dosyası 5.125.914 bayt) ve `causoryn@0.6.0` tarball'ı paketlenmiş 19,3 MB, açılmış 67,0 MB (354 dosya; 2026-12-11 `npm pack --dry-run` ölçümü; `causoryn@0.5.3` tabanı 17,7 MB paketlenmiş / 57,6 MB açılmış); büyümenin bir kısmı 0.5.3'ten beri sunucu bundle'larından ve worker geliştirmelerinden gelir ([Benchmark'lar](../benchmarks.md)).
- Ölçülen bellek zirveleri (1 MB üretilmiş kaynak, Windows): Java 154 MiB, Kotlin 175 MiB, PHP 128 MiB; 20 MB PHP yaklaşık 507 MiB. Linux'ta (geliştirme makinesinde çalışan bir `node:24` konteyneri) aynı girdiler Java 156-161 MiB, Kotlin 176-177 MiB ve PHP 142-149 MiB'ta zirve yapar; macOS yalnızca CI'da ölçülür. Worker yanıtı kaynak boyutunun yaklaşık 26-27 katıdır; workspace'teki her Kotlin dosyasını taşıyan tek bir istekte toplam yaklaşık 1,5 MB Kotlin kaynağı `RESPONSE_TRUNCATED` sınırına ulaşır.
- Yeni runtime bağımlılığı yalnızca `web-tree-sitter`tır; hiçbir LLM, embedding ya da model bağımlılığı eklenmez ([ADR-002](ADR-002-no-llm.md) korunur). Workspace salt okunur kalır: worker hiçbir şey yazmaz ve ağ modülü içe aktarmaz.

## Artık Riskler

Aşağıdakiler açıkça kabul edilen ve bu tasarımla kapatılmamış risklerdir:

- **İzin modeli bir emniyet kemeridir, kum havuzu (sandbox) değildir.** `--permission` yazmayı, alt süreç başlatmayı ve worker dizini dışında okumayı reddeder; ancak Node 24'te ağ erişimini kapsamaz. Ağın kapalı olması, worker'ın hiçbir ağ modülünü içe aktarmamasına ve bunu denetleyen bir teste dayanır, işletim sistemi düzeyinde bir yalıtıma değil.
- **Grammar imzaları yerelde doğrulanmadı; yalnızca sha256 ile sabitlendi.** `web-tree-sitter` `0.27.2` için npm kayıt imzası ve SLSA provenance doğrulanmıştır (`npm audit signatures`). Üç grammar dosyası GitHub sürüm varlıklarıdır ve build-provenance kanıtı API üzerinden okunmuştur; ancak bu makinede `gh attestation verify` genel bir Sigstore hatasıyla başarısız olduğundan imzaların kendisi doğrulanamamıştır. Koruma, kilit dosyasındaki sha256 ve yükleme öncesi bütünlük denetimidir; bu, dosyanın beklenen dosya olduğunu kanıtlar, beklenen dosyanın güvenilir bir üretimden geldiğini değil.
- **Motor düzeyinde bir wasm kaçışı tasarımın kapsamı dışındadır.** wasm doğrusal belleği ana süreçten yalıtılmıştır; en kötü durumlar yanlış bir ağaç, bir abort veya bir takılmadır. WebAssembly motorunun kendisindeki bir açık, bu kararın çözmeyi vaat ettiği bir sorun değildir.
- **Kotlin grammar'ı küçük bir bakımcı projesidir ve 2025-01'den beri sürüm çıkmamıştır.** Yeni Kotlin söz dizimi için grammar gecikebilir; böyle yapıların ağaçta hata düğümü olarak görünmesi ve ilgili olguların üretilmemesi beklenir (bu davranış bu sürümde ayrıca ölçülmemiştir).
- **Süre korumaları makineye bağlıdır.** Bir koruma devreye girerse çıktı bayt düzeyinde aynı olmayabilir; yalnız etkilenen dosyalar tanı kaydı taşır. Süreler koşular arasında yaklaşık %50 oynar, bellek zirveleri kararlıdır.
- **Doğrulanmamış ortamlar.** Süre ölçümleri yalnızca Windows 11 x64'te alınmıştır; Linux ve macOS süreleri ve Apple Silicon koşusu `NOT RUN`. Canlı dört-host koşusu da sürüm öncesi yapılacak ve bu kayıtta yapılmış sayılmaz.
- **Bilinen kapsam sınırları.** Laravel `Route::resource`, `apiResource`, `resources` ve `apiResources` desteklenir (`only`, `except`, `shallow`, iç içe kaynaklar ve eşlemesiz `scoped()`), ancak `Route::singleton` ve yol değiştiren `parameters`/`scoped([...])` haritaları rota üretmez; Ktor işleyicileri `ROUTES_TO` almaz; açıklama işlemcileri, yansıma ve tür çıkarımı gerektiren çağrılar çözülmez (tam liste: [Dil Analizörleri](../language-analyzers.md) bölüm 3.3).

## İlgili Dokümantasyon

- [Dil Analizörleri ve Sidecar Protokolü](../language-analyzers.md) · [Mimari Özeti](../architecture.md) · [Performans Benchmark'ları](../benchmarks.md)
- [No-LLM Karar Kaydı](ADR-002-no-llm.md) · [TS-Native Onion Mimarisi](ADR-014-ts-native-onion-architecture.md) · [Güvenlik Denetimi](../security-pass.md)
