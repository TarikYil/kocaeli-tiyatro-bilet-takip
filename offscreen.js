// Biletinial HTML'ini ayrıştırır. Mantık checker/index.js ile aynıdır:
// karar yalnızca seans satırındaki data-status ve satırdaki butondan verilir,
// sayfanın geri kalanındaki genel "BİLETİNİ AL" yazılarına bakılmaz.

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'offscreen' || message.type !== 'PARSE_HTML') return false;
  try {
    if (message.mode === 'venue') {
      sendResponse(parseVenue(message.html, message.baseUrl));
    } else if (message.mode === 'event') {
      sendResponse(parseEvent(message.html, message.baseUrl, message.venueName, message.minTickets));
    } else {
      sendResponse({ ok: false, error: 'Bilinmeyen ayrıştırma modu.' });
    }
  } catch (error) {
    sendResponse({ ok: false, error: String(error?.message || error) });
  }
  return false;
});

const TZ = 'Europe/Istanbul';

function parseDocument(html) {
  return new DOMParser().parseFromString(html, 'text/html');
}

function cleanText(value = '') {
  return String(value)
    .replace(/ /g, ' ')
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function normalize(value = '') {
  return cleanText(value).toLocaleLowerCase('tr-TR');
}

function absoluteUrl(href, baseUrl) {
  try { return new URL(href, baseUrl).href; } catch { return ''; }
}

function isEventUrl(url) {
  try {
    const p = new URL(url).pathname.replace(/\/+$/, '');
    return /^\/tr-tr\/(?:tiyatro|theatre)\/[a-z0-9ğüşöçıİĞÜŞÖÇ_-]+$/i.test(p) && !/\/tr-tr\/tiyatro\/kocaeli$/i.test(p);
  } catch {
    return false;
  }
}

function eventKey(url) {
  try { return new URL(url).pathname.replace(/\/+$/, '').toLowerCase(); } catch { return url; }
}

function parseVenue(html, baseUrl) {
  const doc = parseDocument(html);
  const map = new Map();

  for (const anchor of doc.querySelectorAll('a[href]')) {
    const url = absoluteUrl(anchor.getAttribute('href'), baseUrl);
    if (!isEventUrl(url)) continue;
    const key = eventKey(url);
    if (map.has(key)) continue;
    const card = anchor.closest('li, article, .hpv2-event-card');
    const title = cleanText(
      anchor.getAttribute('title') ||
      card?.querySelector('h3, h2, h4')?.textContent ||
      anchor.querySelector('img[alt]')?.getAttribute('alt') ||
      anchor.textContent || ''
    );
    if (!title || title.length > 180) continue;
    map.set(key, { title, url });
  }

  return { ok: true, events: [...map.values()] };
}

function extractSeatsLeft(text) {
  const m = cleanText(text).match(/Son\s+([\d.]+)\s+Bilet/i);
  if (!m) return null;
  const n = Number(m[1].replace(/\./g, ''));
  return Number.isFinite(n) ? n : null;
}

function sessionStatus(rawStatus, ctaText, rowText, seatsLeft, ctaDisabled) {
  const cta = normalize(ctaText);
  const text = normalize(rowText);
  if (seatsLeft === 0) return 'sold_out';
  if (rawStatus === 'soldout' || /tükendi/.test(cta)) return 'sold_out';
  if (rawStatus === 'soon' || /yakında|satışa açılacak/.test(cta) || /satışa açılacak/.test(text)) return 'upcoming';
  if (/gerçekleşti|sona erdi|iptal/.test(cta)) return 'ended';
  if (ctaDisabled) return 'unknown';
  if (rawStatus === 'onsale' && /biletini al|bilet al|satın al|koltuk seç/.test(cta)) return 'on_sale';
  if (rawStatus === 'onsale' && !cta) return 'on_sale';
  if (!rawStatus && /biletini al/.test(cta)) return 'on_sale';
  return 'unknown';
}

function formatDate(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return { dateText: '', timeText: '' };
  return {
    dateText: d.toLocaleDateString('tr-TR', { day: 'numeric', month: 'long', weekday: 'long', timeZone: TZ }),
    timeText: d.toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit', timeZone: TZ })
  };
}

function parseEvent(html, baseUrl, venueName, minTickets = 2) {
  const doc = parseDocument(html);
  const rows = [...doc.querySelectorAll('[data-seance-id]')];
  if (!rows.length && !/seans|session/i.test(html)) {
    return { ok: false, error: 'Seans bölümü bulunamadı (sayfa yapısı değişmiş olabilir).' };
  }

  const now = Date.now();
  const seen = new Set();
  const sessions = [];

  for (const row of rows) {
    const id = String(row.getAttribute('data-seance-id') || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const start = String(row.getAttribute('data-start') || '').trim();
    const startMs = new Date(start).getTime();
    if (Number.isFinite(startMs) && startMs < now) continue;

    const city = String(row.getAttribute('data-city-url') || '').toLowerCase();
    if (city && city !== 'kocaeli') continue;

    const rawStatus = String(row.getAttribute('data-status') || '').trim().toLowerCase();
    const cta = row.querySelector('.cta, .seanceSelect, .right button, .right a');
    const ctaText = cleanText(cta?.textContent || '');
    const ctaDisabled = Boolean(cta && (cta.hasAttribute('disabled') || cta.classList.contains('off') || cta.classList.contains('sold-out')));
    const rowText = cleanText(row.textContent || '');
    const seatsLeft = extractSeatsLeft(rowText);
    const status = sessionStatus(rawStatus, ctaText, rowText, seatsLeft, ctaDisabled);
    const share = row.querySelector('[data-url]')?.getAttribute('data-url');
    const { dateText, timeText } = formatDate(start);

    sessions.push({
      seanceId: id,
      start,
      dateText,
      timeText,
      hall: cleanText(row.querySelector('.vl')?.textContent || '') || venueName || '',
      status,
      seatsLeft,
      available: status === 'on_sale' && (seatsLeft === null || seatsLeft >= minTickets),
      purchaseUrl: share ? absoluteUrl(share, baseUrl) : baseUrl
    });
  }

  return { ok: true, url: baseUrl, sessions };
}
