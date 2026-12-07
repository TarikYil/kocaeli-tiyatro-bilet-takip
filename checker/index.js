import * as cheerio from 'cheerio';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VENUE_URL = 'https://biletinial.com/tr-tr/mekan/kocaeli-buyuksehir-belediyesi-sehir-tiyatrolari';
const VENUE_NAME = 'Kocaeli Büyükşehir Belediyesi Şehir Tiyatroları';
const BOT_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
const CHAT_ID = String(process.env.TELEGRAM_CHAT_ID || '').trim();
const MIN_TICKETS = Math.max(1, Number(process.env.MIN_TICKETS || 2) || 2);
const REPEAT_REMINDER_MINUTES = Math.max(0, Number(process.env.REPEAT_REMINDER_MINUTES || 0) || 0);
// İsteğe bağlı: aynı seans tükenip yeniden açıldığında tekrar bildirmeden önce beklenecek süre (dk).
// Varsayılan 0: her yeniden açılışta bildirim gider.
const RENOTIFY_COOLDOWN_MINUTES = Math.max(0, Number(process.env.RENOTIFY_COOLDOWN_MINUTES ?? 0) || 0);
// Bu kadar ardışık çalıştırma boyunca hiç seans okunamazsa Telegram'a uyarı gönder (10 dk aralıkla ~1 saat).
const HEALTH_ALERT_AFTER_FAILURES = Math.max(1, Number(process.env.HEALTH_ALERT_AFTER_FAILURES || 6) || 6);
const TEST_NOTIFICATION = /^(1|true|yes)$/i.test(String(process.env.TEST_NOTIFICATION || 'false').trim());
const DRY_RUN = /^(1|true|yes)$/i.test(String(process.env.DRY_RUN || 'false').trim());
const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATE_FILE = path.resolve(process.env.STATE_FILE || path.join(HERE, 'state.json'));
const STATE_VERSION = 2;
const TZ = 'Europe/Istanbul';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

validateConfig();

if (TEST_NOTIFICATION) {
  await runNotificationTest();
} else {
  await runCheck();
}

function validateConfig() {
  if (DRY_RUN) return;
  if (!BOT_TOKEN) throw new Error('TELEGRAM_BOT_TOKEN tanımlı değil.');
  if (!CHAT_ID) throw new Error('TELEGRAM_CHAT_ID tanımlı değil.');
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(BOT_TOKEN)) throw new Error('TELEGRAM_BOT_TOKEN biçimi geçersiz görünüyor.');
  if (!/^(-?\d+|@[A-Za-z0-9_]{4,})$/.test(CHAT_ID)) throw new Error('TELEGRAM_CHAT_ID biçimi geçersiz görünüyor (sayı ya da @kanal olmalı).');
}

async function runNotificationTest() {
  const text = [
    '🧪 TEST BİLDİRİMİ',
    'Telegram bağlantısı çalışıyor. Bu mesaj gerçek bir bilet durumu değildir.',
    `Takip edilen mekan: ${VENUE_NAME}`
  ].join('\n');
  await sendTelegram(text, [{ text: '🎭 Mekan sayfası', url: VENUE_URL }]);
  console.log('[test] Telegram test bildirimi başarıyla gönderildi.');
}

// ---------------------------------------------------------------------------
// Ana akış
// ---------------------------------------------------------------------------

async function runCheck() {
  const now = new Date();
  const state = await loadState();
  let scan;

  try {
    scan = await collectSessions(now);
  } catch (error) {
    console.error(`[check] Kontrol başarısız: ${error.message}`);
    await recordHealth(state, now, false, error.message);
    await saveState(state);
    // State kaydedildi, ama Actions'ta kırmızı görünsün.
    process.exitCode = 1;
    return;
  }

  const { sessions, failedEvents } = scan;
  const firstRunOfNewFormat = state.version !== STATE_VERSION;
  if (firstRunOfNewFormat) {
    console.log('[state] Eski state biçimi bulundu, yeni (seans ID tabanlı) biçime geçiliyor.');
    state.version = STATE_VERSION;
    state.sessions = {};
    delete state.items;
  }

  const prevSessions = state.sessions || {};
  const nextSessions = {};
  const toNotify = [];
  const toMarkGone = [];

  for (const s of sessions) {
    const prior = prevSessions[s.key] || null;
    const wasAvailable = Boolean(prior?.available);
    const entry = {
      title: s.title,
      start: s.start,
      hall: s.hall,
      status: s.status,
      seatsLeft: s.seatsLeft,
      available: s.available,
      url: s.purchaseUrl,
      eventUrl: s.eventUrl,
      notifiedAt: prior?.notifiedAt || null,
      messageId: prior?.messageId || null,
      changedAt: (!prior || prior.status !== s.status || prior.available !== s.available) ? now.toISOString() : prior.changedAt
    };
    nextSessions[s.key] = entry;

    if (s.available && !wasAvailable) {
      const sinceLast = prior?.notifiedAt ? now - new Date(prior.notifiedAt) : Infinity;
      if (sinceLast >= RENOTIFY_COOLDOWN_MINUTES * 60_000) {
        toNotify.push({ session: s, entry, repeat: false });
      } else {
        console.log(`[notify] ${s.title} ${s.start}: yeniden açıldı ama ${RENOTIFY_COOLDOWN_MINUTES} dk bekleme süresi içinde, bildirim atlanıyor.`);
      }
    } else if (s.available && wasAvailable && !prior?.notifiedAt) {
      // Önceki çalıştırmada Telegram başarısız olmuştu: tekrar dene.
      toNotify.push({ session: s, entry, repeat: false });
    } else if (s.available && wasAvailable && REPEAT_REMINDER_MINUTES > 0 && prior?.notifiedAt) {
      if (now - new Date(prior.notifiedAt) >= REPEAT_REMINDER_MINUTES * 60_000) {
        toNotify.push({ session: s, entry, repeat: true });
      }
    } else if (!s.available && wasAvailable && prior?.messageId) {
      toMarkGone.push({ session: s, entry });
    }
  }

  // Ayrıntı sayfası okunamayan oyunların eski kayıtlarını aynen koru:
  // geçici bir hata yüzünden "açık → kapalı → açık" sanılıp tekrar bildirim gitmesin.
  const failedUrls = new Set(failedEvents.map(e => e.url));
  for (const [key, prior] of Object.entries(prevSessions)) {
    if (nextSessions[key]) continue;
    const startMs = new Date(prior.start).getTime();
    if (Number.isFinite(startMs) && startMs < now.getTime()) continue; // geçmiş seansı temizle
    if (failedUrls.has(prior.eventUrl)) {
      nextSessions[key] = prior;
    } else {
      // Sayfadan kaldırıldı: bildirildiyse mesajı güncelle, sonra kaydı bırak.
      if (prior.available && prior.messageId) toMarkGone.push({ session: null, entry: prior });
    }
  }

  // İlk geçişte (eski state'ten) her açık seans için ayrı mesaj yerine tek özet gönder.
  let telegramErrors = 0;
  if (firstRunOfNewFormat && toNotify.length > 1) {
    const ok = await sendSummary(toNotify.map(x => x.session));
    if (ok) for (const x of toNotify) x.entry.notifiedAt = now.toISOString();
    else telegramErrors += 1;
  } else {
    for (const x of toNotify) {
      try {
        const messageId = await sendAvailability(x.session, x.repeat);
        x.entry.notifiedAt = now.toISOString();
        x.entry.messageId = messageId;
      } catch (error) {
        telegramErrors += 1;
        x.entry.notifiedAt = null; // sonraki çalıştırmada yeniden denenir
        console.error(`[telegram] ${x.session.title} bildirimi gönderilemedi: ${error.message}`);
      }
    }
  }

  for (const x of toMarkGone) {
    try {
      await markMessageGone(x.entry);
    } catch (error) {
      console.warn(`[telegram] Mesaj güncellenemedi (önemli değil): ${error.message}`);
    }
    if (x.entry) x.entry.messageId = null;
  }

  state.sessions = nextSessions;
  const healthy = failedEvents.length < scan.eventCount;
  await recordHealth(state, now, healthy, healthy ? '' : `Hiçbir oyun sayfası okunamadı (${failedEvents[0]?.error || '-'})`);
  bumpHeartbeat(state, now);
  await saveState(state);

  for (const s of sessions) {
    console.log(
      `[session] ${s.available ? '✅' : '  '} ${s.title} | ${formatWhen(s.start)} | ${s.hall} | ` +
      `durum=${s.status}${typeof s.seatsLeft === 'number' ? ` | son ${s.seatsLeft} bilet` : ''}`
    );
  }
  for (const e of failedEvents) console.log(`[event] ⚠️ ${e.title} okunamadı: ${e.error}`);
  const suitable = sessions.filter(s => s.available).length;
  console.log(
    `[check] ${now.toISOString()} ${scan.eventCount} oyun, ${sessions.length} seans, ${suitable} uygun, ` +
    `${toNotify.length - telegramErrors} bildirim gönderildi, ${telegramErrors} Telegram hatası.`
  );

  if (telegramErrors) process.exitCode = 1;
}

// ---------------------------------------------------------------------------
// Biletinial'dan veri toplama
// ---------------------------------------------------------------------------

async function collectSessions(now) {
  const venueHtml = await fetchPage(VENUE_URL);
  const events = parseVenue(venueHtml, VENUE_URL);
  if (!events.length) {
    throw new Error('Mekan sayfasında hiç oyun bulunamadı (sayfa yapısı değişmiş olabilir).');
  }
  console.log(`[discovery] ${events.length} oyun: ${events.map(e => e.title).join(', ')}`);

  const sessions = [];
  const failedEvents = [];

  for (const event of events) {
    try {
      const html = await fetchPage(event.url);
      const parsed = parseEventSessions(html, event, now);
      if (!parsed.length) {
        console.log(`[event] ${event.title}: gelecek tarihli seans yok.`);
      }
      sessions.push(...parsed);
    } catch (error) {
      failedEvents.push({ ...event, error: error.message });
    }
    await sleep(400 + Math.random() * 600); // siteyi sıkıştırmamak için küçük bekleme
  }

  return { sessions, failedEvents, eventCount: events.length };
}

function parseVenue(html, baseUrl) {
  const $ = cheerio.load(html);
  const map = new Map();

  $('a[href]').each((_, node) => {
    const a = $(node);
    const url = absoluteUrl(a.attr('href'), baseUrl);
    if (!isEventUrl(url)) return;
    const key = eventKey(url);

    // Kart: <li class="hpv2-event-card"> içinde görsel linki (title=) ve <h3><a>Başlık</a></h3>
    const card = a.closest('li, article, .hpv2-event-card');
    const title = cleanText(
      a.attr('title') ||
      card.find('h3, h2, h4').first().text() ||
      a.find('img[alt]').first().attr('alt') ||
      a.text()
    );
    if (!title || title.length > 180) return;
    if (!map.has(key)) map.set(key, { title, url });
  });

  return [...map.values()];
}

/**
 * Biletinial oyun sayfasındaki her seans satırı şu yapıdadır:
 * <div class="row sv2-row" data-seance-id="..." data-start="2026-12-09T11:00:00+03:00" data-status="onsale|soldout|soon">
 *   <span class="tg ye">Son 1 Bilet</span> ... <div class="vl">Salon</div> ... <button class="cta seanceSelect">BİLETİNİ AL</button>
 * </div>
 * Sayfanın geri kalanındaki genel "BİLETİNİ AL" yazılarına bakılmaz; karar yalnızca seans satırından verilir.
 */
function parseEventSessions(html, event, now) {
  const $ = cheerio.load(html);
  const rows = $('[data-seance-id]');
  if (!rows.length) {
    if (!/seans|session/i.test(html)) throw new Error('Seans bölümü bulunamadı (sayfa yapısı değişmiş olabilir).');
    return [];
  }

  const out = [];
  const seen = new Set();
  rows.each((_, node) => {
    const row = $(node);
    const id = String(row.attr('data-seance-id') || '').trim();
    if (!id || seen.has(id)) return;
    seen.add(id);

    const start = String(row.attr('data-start') || '').trim();
    const startMs = new Date(start).getTime();
    if (Number.isFinite(startMs) && startMs < now.getTime()) return; // geçmiş seans

    const city = String(row.attr('data-city-url') || '').toLowerCase();
    if (city && city !== 'kocaeli') return;

    const rawStatus = String(row.attr('data-status') || '').trim().toLowerCase();
    const cta = row.find('.cta, .seanceSelect, .right button, .right a').first();
    const ctaText = cleanText(cta.text());
    const ctaDisabled = cta.length > 0 && (cta.is('[disabled]') || cta.hasClass('off') || cta.hasClass('sold-out'));
    const rowText = cleanText(row.text());
    const seatsLeft = extractSeatsLeft(rowText);
    const status = sessionStatus(rawStatus, ctaText, rowText, seatsLeft, ctaDisabled);

    const available = status === 'on_sale' && (seatsLeft === null || seatsLeft >= MIN_TICKETS);
    const hall = cleanText(row.find('.vl').text()) || VENUE_NAME;
    const share = row.find('[data-url]').first().attr('data-url');
    const purchaseUrl = share ? absoluteUrl(share, event.url) : event.url;

    out.push({
      key: `seance:${id}`,
      seanceId: id,
      title: event.title,
      eventUrl: event.url,
      start,
      hall,
      status,
      rawStatus,
      seatsLeft,
      available,
      saleOpensText: status === 'upcoming' ? (rowText.match(/[^.]*satışa açılacak/i)?.[0] || '').trim() : '',
      purchaseUrl
    });
  });

  return out;
}

function sessionStatus(rawStatus, ctaText, rowText, seatsLeft, ctaDisabled = false) {
  const cta = normalize(ctaText);
  const text = normalize(rowText);

  // Kesin olumsuz sinyaller her zaman önceliklidir.
  if (seatsLeft === 0) return 'sold_out';
  if (rawStatus === 'soldout' || /tükendi/.test(cta)) return 'sold_out';
  if (rawStatus === 'soon' || /yakında|satışa açılacak/.test(cta) || /satışa açılacak/.test(text)) return 'upcoming';
  if (/gerçekleşti|sona erdi|iptal/.test(cta)) return 'ended';
  if (ctaDisabled) return 'unknown'; // buton pasif: satın alınamaz

  // Satışta saymak için hem data-status hem de satırdaki butonun "BİLETİNİ AL" olması gerekir.
  if (rawStatus === 'onsale' && /biletini al|bilet al|satın al|koltuk seç/.test(cta)) return 'on_sale';
  if (rawStatus === 'onsale' && !cta) return 'on_sale';
  if (!rawStatus && /biletini al/.test(cta)) return 'on_sale';
  return 'unknown';
}

async function fetchPage(url) {
  const attempts = [url, url];
  try {
    const parsed = new URL(url);
    if (/(^|\.)biletinial\.com$/.test(parsed.hostname) && /\/tr-tr\/tiyatro\//i.test(parsed.pathname)) {
      const cdn = new URL(url);
      cdn.hostname = 'cdn.biletinial.com';
      attempts.push(cdn.href);
    }
  } catch {}

  let lastError = null;
  for (let i = 0; i < attempts.length; i++) {
    const attemptUrl = attempts[i];
    if (i > 0) await sleep(1500 * i);
    try {
      const response = await fetchWithTimeout(attemptUrl, {
        redirect: 'follow',
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'tr-TR,tr;q=0.9,en;q=0.7',
          'Cache-Control': 'no-cache'
        }
      }, 20_000);

      if (!response.ok) {
        lastError = new Error(`HTTP ${response.status} (${attemptUrl})`);
        continue;
      }
      const html = await response.text();
      if (!html || html.length < 2000) {
        lastError = new Error(`Boş/kısa yanıt (${attemptUrl})`);
        continue;
      }
      const lower = html.toLocaleLowerCase('tr-TR');
      if (lower.includes('your request is being verified') || lower.includes('isteğiniz doğrulanıyor') || lower.includes('cf-challenge')) {
        lastError = new Error(`Güvenlik doğrulaması döndü (${attemptUrl})`);
        continue;
      }
      return html;
    } catch (error) {
      lastError = new Error(`${error.name === 'AbortError' ? 'Zaman aşımı' : error.message} (${attemptUrl})`);
    }
  }
  throw lastError || new Error('Sayfa alınamadı.');
}

// ---------------------------------------------------------------------------
// Telegram
// ---------------------------------------------------------------------------

async function sendAvailability(s, repeat) {
  const text = [
    repeat ? '🔔 Bilet hâlâ açık' : '🎭 Bilet bulundu',
    `Oyun: ${s.title}`,
    `Tarih/Saat: ${formatWhen(s.start)}`,
    `Salon: ${s.hall}`,
    `Durum: ${seatLabel(s)}`,
    `Kontrol: ${formatClock(new Date())}`
  ].join('\n');
  const data = await sendTelegram(text, [{ text: '🎟 Bilet / Koltuk Seç', url: s.purchaseUrl }]);
  return data?.result?.message_id || null;
}

async function sendSummary(list) {
  const lines = ['🎭 Şu an satışta olan seanslar', ''];
  for (const s of list) lines.push(`• ${s.title} — ${formatWhen(s.start)} — ${s.hall} (${seatLabel(s)})`);
  lines.push('', 'Bundan sonra yalnızca yeni açılan seanslar için tek tek bildirim gelecek.');
  const buttons = list.slice(0, 20).map(s => ({ text: `${s.title} · ${formatShort(s.start)}`.slice(0, 60), url: s.purchaseUrl }));
  try {
    await sendTelegram(lines.join('\n').slice(0, 4000), buttons);
    return true;
  } catch (error) {
    console.error(`[telegram] Özet gönderilemedi: ${error.message}`);
    return false;
  }
}

async function markMessageGone(entry) {
  if (!entry?.messageId || DRY_RUN) return;
  const text = [
    '❌ ARTIK MÜSAİT DEĞİL',
    `Oyun: ${entry.title}`,
    `Tarih/Saat: ${formatWhen(entry.start)}`,
    `Salon: ${entry.hall}`,
    `Kapanma: ${formatClock(new Date())}`
  ].join('\n');
  await telegramApi('editMessageText', { chat_id: CHAT_ID, message_id: entry.messageId, text });
}

async function recordHealth(state, now, healthy, reason) {
  const h = state.health || { failStreak: 0, alertedAt: null };
  if (healthy) {
    if (h.alertedAt) {
      await sendTelegram('✅ Bilet takipçisi yeniden normal çalışıyor.').catch(e => console.error(`[health] ${e.message}`));
    }
    state.health = { failStreak: 0, alertedAt: null };
    return;
  }
  h.failStreak = (h.failStreak || 0) + 1;
  console.warn(`::warning::Kontrol başarısız (${h.failStreak}. kez üst üste): ${reason}`);
  if (h.failStreak >= HEALTH_ALERT_AFTER_FAILURES && !h.alertedAt) {
    try {
      await sendTelegram(
        `⚠️ Bilet takipçisi ${h.failStreak} kez üst üste Biletinial'ı okuyamadı.\n` +
        `Sebep: ${reason}\nBu sürede bildirim kaçabilir; siteyi elle kontrol et.`,
        [{ text: 'Mekan sayfası', url: VENUE_URL }]
      );
      h.alertedAt = now.toISOString();
    } catch (error) {
      console.error(`[health] Uyarı gönderilemedi: ${error.message}`);
    }
  }
  state.health = h;
}

async function sendTelegram(text, buttons = []) {
  const body = { chat_id: CHAT_ID, text, disable_web_page_preview: true };
  const valid = buttons.filter(b => /^https?:\/\//.test(b?.url || ''));
  if (valid.length) body.reply_markup = { inline_keyboard: valid.map(b => [{ text: b.text, url: b.url }]) };
  return telegramApi('sendMessage', body);
}

/**
 * Telegram çağrısı: zaman aşımı, 429 (retry_after) ve 5xx/ağ hatalarında yeniden deneme.
 * 400/401/403 gibi kalıcı hatalarda hemen hata fırlatır.
 */
async function telegramApi(method, body) {
  if (DRY_RUN) {
    console.log(`[dry-run] Telegram ${method}: ${String(body.text || '').replace(/\n/g, ' / ')}`);
    return { ok: true, result: { message_id: null } };
  }
  const endpoint = `https://api.telegram.org/bot${BOT_TOKEN}/${method}`;
  let lastError = null;

  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const response = await fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }, 15_000);
      const data = await response.json().catch(() => null);
      if (response.ok && data?.ok) return data;

      const description = data?.description || `HTTP ${response.status}`;
      if (response.status === 429) {
        const wait = Math.min(60, Number(data?.parameters?.retry_after) || 5);
        console.warn(`[telegram] Hız sınırı, ${wait} sn bekleniyor...`);
        await sleep(wait * 1000);
        lastError = new Error(description);
        continue;
      }
      if (response.status >= 500) {
        lastError = new Error(description);
      } else {
        // "message is not modified" gibi düzenleme hataları zararsızdır.
        if (method === 'editMessageText' && /not modified|message to edit not found/i.test(description)) return data;
        throw new Error(`Telegram ${method} reddedildi: ${description}`);
      }
    } catch (error) {
      if (/reddedildi/.test(error.message)) throw error;
      lastError = error.name === 'AbortError' ? new Error('Telegram zaman aşımı') : error;
    }
    await sleep(1000 * 2 ** (attempt - 1));
  }
  throw lastError || new Error('Telegram isteği başarısız.');
}

// ---------------------------------------------------------------------------
// Yardımcılar
// ---------------------------------------------------------------------------

function seatLabel(s) {
  if (s.status === 'on_sale' && typeof s.seatsLeft === 'number') return `Satışta · son ${s.seatsLeft} bilet`;
  if (s.status === 'on_sale') return 'Satışta (kalan bilet sayısı sitede yazmıyor)';
  if (s.status === 'upcoming') return 'Yakında satışa açılacak';
  if (s.status === 'sold_out') return 'Tükendi';
  return 'Belirsiz';
}

function formatWhen(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return 'Tarih/saat bilgisi alınamadı';
  const date = d.toLocaleDateString('tr-TR', { day: 'numeric', month: 'long', weekday: 'long', timeZone: TZ });
  const time = d.toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit', timeZone: TZ });
  return `${date} · ${time}`;
}

function formatShort(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  return d.toLocaleString('tr-TR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: TZ });
}

function formatClock(d) {
  return d.toLocaleString('tr-TR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: TZ });
}

function extractSeatsLeft(text) {
  const m = cleanText(text).match(/Son\s+([\d.]+)\s+Bilet/i);
  if (!m) return null;
  const n = Number(m[1].replace(/\./g, ''));
  return Number.isFinite(n) ? n : null;
}

function eventKey(url) {
  try { return new URL(url).pathname.replace(/\/+$/, '').toLowerCase(); } catch { return url; }
}

function absoluteUrl(href, baseUrl) {
  try { return new URL(href, baseUrl).href; } catch { return ''; }
}

function isEventUrl(url) {
  try {
    const p = new URL(url).pathname.replace(/\/+$/, '');
    return /^\/tr-tr\/(?:tiyatro|theatre)\/[a-z0-9ğüşöçıİĞÜŞÖÇ_-]+$/i.test(p) && !/\/tr-tr\/tiyatro\/kocaeli$/i.test(p);
  } catch { return false; }
}

function cleanText(value = '') {
  return String(value).replace(/ /g, ' ').replace(/[\t\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function normalize(value = '') {
  return cleanText(value).toLocaleLowerCase('tr-TR');
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchWithTimeout(url, options, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function bumpHeartbeat(state, now) {
  // GitHub, 60 gün commit olmayan public repolarda zamanlanmış workflow'u durdurur.
  const age = state.heartbeatAt ? now - new Date(state.heartbeatAt) : Infinity;
  if (!Number.isFinite(age) || age >= 20 * 24 * 60 * 60_000) state.heartbeatAt = now.toISOString();
}

async function loadState() {
  try {
    return JSON.parse(await fs.readFile(STATE_FILE, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('[state] State okunamadı, yeni state ile devam ediliyor:', error.message);
    return { version: STATE_VERSION, sessions: {} };
  }
}

async function saveState(state) {
  const temp = `${STATE_FILE}.tmp`;
  await fs.writeFile(temp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  await fs.rename(temp, STATE_FILE);
}
