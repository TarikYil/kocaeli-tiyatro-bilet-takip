# GitHub Actions checker

Bu klasör bilgisayar ve Chrome kapalıyken çalışan tek-seferlik kontrol kodunu içerir.

`index.js` her çağrıldığında Biletinial sayfasını bir kez kontrol eder, gerekiyorsa Telegram bildirimi gönderir ve spam önleme durumunu `state.json` içinde saklar.

Gerekli ortam değişkenleri

- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_CHAT_ID`

İsteğe bağlı (Settings → Secrets and variables → Actions → Variables)

- `MIN_TICKETS` varsayılan `2`. Sitede "Son N Bilet" yazıyorsa N bu değerden küçükse bildirim gelmez.
- `REPEAT_REMINDER_MINUTES` varsayılan `0` (kapalı).
- `RENOTIFY_COOLDOWN_MINUTES` varsayılan `0`. Bir seans tükenip yeniden açıldığında her seferinde bildirim gelir. Çok sık bildirim gelirse buraya dakika cinsinden bir bekleme süresi yazılabilir.
- `HEALTH_ALERT_AFTER_FAILURES` varsayılan `6`. Bu kadar ardışık çalıştırmada site okunamazsa Telegram'a uyarı gönderilir.

Nasıl karar verir

- Mekan sayfasındaki tüm oyunlar bulunur, her oyunun sayfasındaki seans satırları (`data-seance-id`) tek tek okunur.
- Bir seans yalnızca satırdaki `data-status="onsale"` ve aktif "BİLETİNİ AL" butonu birlikte varsa "satışta" sayılır. "Yakında", "Tükendi" ya da pasif buton asla bildirim üretmez.
- Bir oyun sayfası geçici olarak okunamazsa o oyunun önceki durumu korunur; tahmine dayalı bildirim gönderilmez.
- Bildirilen seans tükenirse eski Telegram mesajı "❌ ARTIK MÜSAİT DEĞİL" olarak düzenlenir.
- Telegram geçici hata verirse (429/5xx/zaman aşımı) yeniden denenir; yine olmazsa bir sonraki çalıştırmada tekrar denenir.

Yerelde denemek için (Telegram'a gerçekten mesaj gitmez):

```
DRY_RUN=1 STATE_FILE=/tmp/state.json node checker/index.js
```

Bu kodu normalde elle çalıştırmak gerekmez. `.github/workflows/main.yml` otomatik olarak çağırır.
