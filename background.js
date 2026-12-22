const VENUE_URL = 'https://biletinial.com/tr-tr/mekan/kocaeli-buyuksehir-belediyesi-sehir-tiyatrolari';
const VENUE_NAME = 'Kocaeli Büyükşehir Belediyesi Şehir Tiyatroları';
const DEFAULT_SETTINGS = {
  enabled: true,
  intervalMinutes: 2,
  minTickets: 2,
  repeatReminderMinutes: 0,
  telegramEnabled: false,
  telegramBotToken: '',
  telegramChatId: '',
  autoCart: false,
  autoCartFilter: ''
};

// Otomatik sepet: aynı anda tek sepet; başarılı sepetten sonra bu süre yeni sepet açılmaz (site sepeti ~5 dk tutuyor).
const AUTO_CART_COOLDOWN_MS = 6 * 60_000;
const AUTO_CART_TAB_TIMEOUT_MS = 30_000;

let checkInProgress = false;

// Siteyi yormamak için: oyun sayfaları arasında rastgele bekleme (ms).
const PAGE_DELAY_MIN_MS = 1500;
const PAGE_DELAY_MAX_MS = 3500;
// Site engel/hata sinyali verince (403, 429, 5xx, doğrulama sayfası) otomatik kontrolleri
// artan sürelerle durdur: 5 → 10 → 20 → 40 → 60 dk. Başarılı turda sıfırlanır.
const BACKOFF_STEPS_MINUTES = [5, 10, 20, 40, 60];

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function pageDelay() {
  return sleep(PAGE_DELAY_MIN_MS + Math.random() * (PAGE_DELAY_MAX_MS - PAGE_DELAY_MIN_MS));
}

function blockedError(message, retryAfterSeconds = 0) {
  const error = new Error(message);
  error.blocked = true;
  error.retryAfterSeconds = retryAfterSeconds;
  return error;
}

async function enterBackoff(error) {
  const { backoff = {} } = await chrome.storage.local.get('backoff');
  const streak = (backoff.streak || 0) + 1;
  const stepMinutes = BACKOFF_STEPS_MINUTES[Math.min(streak, BACKOFF_STEPS_MINUTES.length) - 1];
  const waitMs = Math.max(stepMinutes * 60_000, (error?.retryAfterSeconds || 0) * 1000);
  const until = new Date(Date.now() + waitMs).toISOString();
  await chrome.storage.local.set({ backoff: { streak, until, reason: String(error?.message || error) } });
  return until;
}

function formatClock(iso) {
  return new Date(iso).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Istanbul' });
}

async function clearBackoff() {
  await chrome.storage.local.remove('backoff');
}

chrome.runtime.onInstalled.addListener(async () => {
  const current = await chrome.storage.local.get(['settings']);
  const settings = { ...DEFAULT_SETTINGS, ...(current.settings || {}) };
  await chrome.storage.local.set({ settings });
  await rebuildAlarm(settings);
  await checkAvailability('install');
});

chrome.runtime.onStartup.addListener(async () => {
  const settings = await getSettings();
  await rebuildAlarm(settings);
  if (settings.enabled) await checkAvailability('startup');
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'ticket-check') checkAvailability('alarm');
});

chrome.notifications.onClicked.addListener(openNotificationLink);
chrome.notifications.onButtonClicked.addListener(openNotificationLink);

async function openNotificationLink(notificationId) {
  const { notificationLinks = {} } = await chrome.storage.local.get('notificationLinks');
  const link = notificationLinks[notificationId] || VENUE_URL;
  const tabMatch = /^tab:(\d+)\|(.*)$/.exec(link);
  if (tabMatch) {
    // Sepetin olduğu sekmeyi öne getir; kapatılmışsa oyun sayfasını aç.
    try {
      const tab = await chrome.tabs.update(Number(tabMatch[1]), { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      return;
    } catch {
      chrome.tabs.create({ url: tabMatch[2] || VENUE_URL });
      return;
    }
  }
  chrome.tabs.create({ url: link });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target === 'offscreen') return false;

  if (message.type === 'CHECK_NOW') {
    checkAvailability('manual').then(sendResponse);
    return true;
  }

  if (message.type === 'GET_STATE') {
    Promise.all([
      getSettings(),
      chrome.storage.local.get(['lastCheck', 'lastResult', 'lastError', 'lastTelegramError', 'lastTelegramSuccess'])
    ]).then(([settings, state]) => sendResponse({ settings, ...state }));
    return true;
  }

  if (message.type === 'SAVE_SETTINGS') {
    (async () => {
      const oldSettings = await getSettings();
      const incoming = message.settings || {};
      const settings = {
        ...oldSettings,
        ...incoming,
        intervalMinutes: Math.max(2, Number(incoming.intervalMinutes ?? oldSettings.intervalMinutes ?? 2)),
        repeatReminderMinutes: Math.max(0, Number(incoming.repeatReminderMinutes ?? oldSettings.repeatReminderMinutes ?? 0)),
        minTickets: 2,
        telegramEnabled: Boolean(incoming.telegramEnabled ?? oldSettings.telegramEnabled),
        telegramBotToken: String(incoming.telegramBotToken ?? oldSettings.telegramBotToken ?? '').trim(),
        telegramChatId: String(incoming.telegramChatId ?? oldSettings.telegramChatId ?? '').trim(),
        autoCart: Boolean(incoming.autoCart ?? oldSettings.autoCart),
        autoCartFilter: String(incoming.autoCartFilter ?? oldSettings.autoCartFilter ?? '').trim().slice(0, 300)
      };
      await chrome.storage.local.set({ settings });
      await rebuildAlarm(settings);
      if (settings.enabled) await checkAvailability('settings');
      sendResponse({ ok: true, settings });
    })();
    return true;
  }

  if (message.type === 'TEST_TELEGRAM') {
    (async () => {
      const settings = await getSettings();
      try {
        validateTelegramSettings(settings);
        await sendTelegramText(settings, {
          text: '✅ Kocaeli Tiyatro Bilet Takipçisi Telegram bağlantısı çalışıyor.',
          url: VENUE_URL
        });
        const now = new Date().toISOString();
        await chrome.storage.local.set({ lastTelegramError: null, lastTelegramSuccess: now });
        sendResponse({ ok: true });
      } catch (error) {
        const errorText = String(error?.message || error);
        await chrome.storage.local.set({ lastTelegramError: errorText });
        sendResponse({ ok: false, error: errorText });
      }
    })();
    return true;
  }

  if (message.type === 'OPEN_VENUE') {
    chrome.tabs.create({ url: VENUE_URL });
    sendResponse({ ok: true });
    return false;
  }

  return false;
});

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

async function rebuildAlarm(settings) {
  await chrome.alarms.clear('ticket-check');
  if (!settings.enabled) return;
  chrome.alarms.create('ticket-check', {
    delayInMinutes: 0.1,
    periodInMinutes: Math.max(2, Number(settings.intervalMinutes || 2))
  });
}

async function ensureOffscreenDocument() {
  if (await chrome.offscreen.hasDocument()) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['DOM_SCRAPING'],
    justification: 'Biletinial sayfalarındaki oyun, seans ve bilet durumunu ayrıştırmak.'
  });
}

async function parseHtml(mode, html, extra = {}) {
  await ensureOffscreenDocument();
  return chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'PARSE_HTML',
    mode,
    html,
    ...extra
  });
}

async function fetchPage(url) {
  const response = await fetch(url, {
    method: 'GET',
    cache: 'no-store',
    credentials: 'include',
    redirect: 'follow',
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'tr-TR,tr;q=0.9,en;q=0.7'
    }
  });

  if (!response.ok) {
    if (response.status === 403 || response.status === 429 || response.status >= 500) {
      const retryAfter = Number(response.headers.get('Retry-After')) || 0;
      throw blockedError(`Biletinial HTTP ${response.status} (site hata veriyor veya erişimi kısıtlıyor)`, retryAfter);
    }
    throw new Error(`Biletinial HTTP ${response.status}`);
  }
  const html = await response.text();
  if (!html || html.length < 500) throw new Error('Biletinial boş veya beklenmeyen bir yanıt döndürdü.');

  const lower = html.toLocaleLowerCase('tr-TR');
  if (lower.includes('your request is being verified') || lower.includes('isteğiniz doğrulanıyor') || lower.includes('cf-challenge')) {
    throw blockedError('Biletinial güvenlik doğrulaması istedi. Biletinial sitesini Chrome’da bir kez açıp tekrar deneyin.');
  }
  return html;
}

async function checkAvailability(trigger = 'manual') {
  if (checkInProgress) return { ok: false, busy: true };
  checkInProgress = true;

  try {
    const settings = await getSettings();
    if (!settings.enabled && trigger !== 'manual') return { ok: true, disabled: true };

    // Engel/hata sonrası bekleme süresi dolmadıysa otomatik kontrol yapma (elle kontrol serbest).
    const { backoff } = await chrome.storage.local.get('backoff');
    if (trigger !== 'manual' && backoff?.until && Date.now() < new Date(backoff.until).getTime()) {
      return { ok: false, backoff: true, until: backoff.until };
    }

    const minTickets = Math.max(1, Number(settings.minTickets) || 2);

    const venueHtml = await fetchPage(VENUE_URL);
    const venueParsed = await parseHtml('venue', venueHtml, { baseUrl: VENUE_URL });
    if (!venueParsed?.ok) throw new Error(venueParsed?.error || 'Mekân sayfası ayrıştırılamadı.');
    const eventCandidates = (venueParsed.events || []).slice(0, 30);
    if (!eventCandidates.length) throw new Error('Mekân sayfasında hiç oyun bulunamadı (sayfa yapısı değişmiş olabilir).');

    const results = [];
    const failedEventUrls = new Set();
    let blockError = null;

    for (const event of eventCandidates) {
      if (blockError) {
        // Site engel sinyali verdi: kalan oyunları bu turda isteme, önceki durumlarını koru.
        failedEventUrls.add(event.url);
        continue;
      }
      await pageDelay();
      try {
        const eventHtml = await fetchPage(event.url);
        const detail = await parseHtml('event', eventHtml, { baseUrl: event.url, venueName: VENUE_NAME, minTickets });
        if (!detail?.ok) throw new Error(detail?.error || 'Oyun sayfası ayrıştırılamadı.');

        for (const session of detail.sessions || []) {
          results.push({
            key: `seance:${session.seanceId}`,
            title: event.title,
            url: event.url,
            eventUrl: event.url,
            purchaseUrl: session.purchaseUrl || event.url,
            start: session.start,
            sessionDate: session.dateText,
            sessionTime: session.timeText,
            hall: session.hall || VENUE_NAME,
            status: session.status,
            venueStatus: session.status,
            seatsLeft: session.seatsLeft,
            exactCountKnown: typeof session.seatsLeft === 'number',
            availableForTwo: Boolean(session.available),
            adjacencyStatus: 'unknown',
            reason: session.status
          });
        }
      } catch (eventError) {
        // Geçici hata: bu oyunu "satışta" saymıyoruz, önceki durumunu aynen koruyoruz.
        failedEventUrls.add(event.url);
        if (eventError?.blocked) blockError = eventError;
        console.warn(`[Kocaeli Tiyatro] ${event.title} okunamadı:`, eventError);
      }
    }

    if (failedEventUrls.size === eventCandidates.length) {
      throw blockError || new Error('Hiçbir oyun sayfası okunamadı. Biletinial sitesini Chrome’da bir kez açıp tekrar deneyin.');
    }

    let backoffUntil = null;
    if (blockError) backoffUntil = await enterBackoff(blockError);
    else await clearBackoff();

    const now = new Date();
    const nowIso = now.toISOString();
    const stored = (await chrome.storage.local.get('availabilityState')).availabilityState || {};
    const previous = stored.__version === 2 ? stored : { __version: 2 };
    const firstRun = stored.__version !== 2;
    const nextState = { __version: 2 };
    const notifications = [];

    for (const item of results) {
      const prior = previous[item.key] || null;
      const isAvailable = item.availableForTwo;
      const wasAvailable = Boolean(prior?.available);
      let shouldNotify = false;
      let repeat = false;

      if (isAvailable && !wasAvailable) {
        // Tükenip yeniden açılan seans dahil, her açılışta bildir.
        shouldNotify = true;
      } else if (isAvailable && wasAvailable && settings.repeatReminderMinutes > 0 && prior?.notifiedAt) {
        if (now - new Date(prior.notifiedAt) >= settings.repeatReminderMinutes * 60_000) {
          shouldNotify = true;
          repeat = true;
        }
      }

      nextState[item.key] = {
        available: isAvailable,
        status: item.status,
        title: item.title,
        start: item.start,
        eventUrl: item.eventUrl,
        notifiedAt: prior?.notifiedAt || null,
        telegramPending: Boolean(prior?.telegramPending && isAvailable)
      };

      if (shouldNotify) notifications.push({ item, repeat });
      else if (nextState[item.key].telegramPending) notifications.push({ item, repeat: false, telegramOnly: true });
    }

    // Okunamayan oyunların gelecekteki seanslarını koru (açık→kapalı→açık sanılıp tekrar bildirim gitmesin).
    for (const [key, prior] of Object.entries(previous)) {
      if (key === '__version' || nextState[key]) continue;
      const startMs = new Date(prior.start).getTime();
      if (Number.isFinite(startMs) && startMs < now.getTime()) continue;
      if (failedEventUrls.has(prior.eventUrl)) nextState[key] = prior;
    }

    // Yeni biçime ilk geçişte, zaten açık olan her seans için ayrı ayrı bildirim yağdırma.
    if (firstRun && notifications.length > 1) {
      for (const n of notifications) nextState[n.item.key].notifiedAt = nowIso;
      notifications.length = 0;
    }

    let cartTriedThisRound = false;
    for (const entry of notifications) {
      const stateEntry = nextState[entry.item.key];

      // Yeni açılan seans için (hatırlatma değil) yan yana 2 koltuğu sepete eklemeyi dene: turda en fazla bir kez.
      let cart = null;
      if (!entry.telegramOnly && !entry.repeat && !cartTriedThisRound && await shouldAutoCart(entry.item, settings)) {
        cartTriedThisRound = true;
        cart = await autoCartSession(entry.item);
        await chrome.storage.local.set({ lastAutoCart: { at: new Date().toISOString(), key: entry.item.key, title: entry.item.title, ...cart } });
      }

      if (!entry.telegramOnly) {
        if (cart?.ok) await notifyCart(entry.item, cart);
        else await notifyAvailability(entry.item, entry.repeat, cart);
        stateEntry.notifiedAt = nowIso;
      }
      if (settings.telegramEnabled) {
        try {
          validateTelegramSettings(settings);
          if (cart?.ok) await sendTelegramCart(entry.item, cart, settings);
          else await sendTelegramAvailability(entry.item, settings, entry.repeat, cart);
          stateEntry.telegramPending = false;
          await chrome.storage.local.set({ lastTelegramError: null, lastTelegramSuccess: new Date().toISOString() });
        } catch (telegramError) {
          stateEntry.telegramPending = true; // bir sonraki kontrolde yeniden denenir
          await chrome.storage.local.set({ lastTelegramError: String(telegramError?.message || telegramError) });
        }
      }
    }

    const lastResult = {
      trigger,
      eventCount: results.length,
      availableCount: results.filter(r => r.availableForTwo).length,
      failedEvents: failedEventUrls.size,
      events: results
    };

    await chrome.storage.local.set({
      availabilityState: nextState,
      lastCheck: nowIso,
      lastResult,
      lastError: backoffUntil
        ? `Site hata verdi, kalan oyunlar atlandı; otomatik kontrol ${formatClock(backoffUntil)}'e kadar duraklatıldı.`
        : failedEventUrls.size ? `${failedEventUrls.size} oyun sayfası bu turda okunamadı (önceki durum korundu).` : null
    });

    return { ok: true, ...lastResult };
  } catch (error) {
    let message = String(error?.message || error);
    if (error?.blocked) {
      const until = await enterBackoff(error);
      message += ` Otomatik kontrol ${formatClock(until)}'e kadar duraklatıldı.`;
    }
    const now = new Date().toISOString();
    await chrome.storage.local.set({ lastCheck: now, lastError: message });
    return { ok: false, error: message };
  } finally {
    checkInProgress = false;
  }
}

function adjacencyLabel(status) {
  if (status === 'confirmed') return 'Yan yana uygun görünüyor';
  if (status === 'unavailable') return 'Yan yana uygun görünmüyor';
  return 'Yan yana durumu doğrulanamadı';
}

function seatLabel(item) {
  if (item.exactCountKnown && typeof item.seatsLeft === 'number') return `Satışta · son ${item.seatsLeft} bilet`;
  return 'Satışta (kalan bilet sayısı sitede yazmıyor)';
}

async function rememberNotificationLink(notificationId, link) {
  const { notificationLinks = {} } = await chrome.storage.local.get('notificationLinks');
  notificationLinks[notificationId] = link;
  const ids = Object.keys(notificationLinks);
  if (ids.length > 40) {
    for (const oldId of ids.slice(0, ids.length - 40)) delete notificationLinks[oldId];
  }
  await chrome.storage.local.set({ notificationLinks });
}

async function notifyAvailability(item, repeat = false, cart = null) {
  const notificationId = `ticket-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const dateTime = [item.sessionDate, item.sessionTime].filter(Boolean).join(' · ') || 'Tarih/saat bilgisi alınamadı';
  const hall = item.hall || VENUE_NAME;
  const message = `${dateTime}\n${hall}\n${seatLabel(item)}` + (cart ? `\nSepet: ${cartFailureText(cart)}` : '');
  const targetUrl = item.purchaseUrl || item.url || VENUE_URL;

  await rememberNotificationLink(notificationId, targetUrl);

  await chrome.notifications.create(notificationId, {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: `${repeat ? 'Hatırlatma' : 'Bilet bulundu'} · ${item.title}`,
    message,
    contextMessage: 'Kocaeli Şehir Tiyatroları',
    priority: 2,
    requireInteraction: true,
    buttons: [{ title: 'Satın alma / koltuk seçimi' }]
  });
}

function validateTelegramSettings(settings) {
  if (!settings.telegramBotToken) throw new Error('Telegram Bot Token boş.');
  if (!settings.telegramChatId) throw new Error('Telegram Chat ID boş.');
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(settings.telegramBotToken)) {
    throw new Error('Telegram Bot Token biçimi geçersiz görünüyor.');
  }
}

async function sendTelegramAvailability(item, settings, repeat = false, cart = null) {
  const dateTime = [item.sessionDate, item.sessionTime].filter(Boolean).join(' · ') || 'Tarih/saat bilgisi alınamadı';
  const text = [
    repeat ? '🔔 Bilet hâlâ açık' : '🎭 Bilet bulundu',
    `Oyun: ${item.title}`,
    `Tarih/Saat: ${dateTime}`,
    `Salon: ${item.hall || VENUE_NAME}`,
    `Durum: ${seatLabel(item)}`,
    ...(cart ? [`Sepet: ${cartFailureText(cart)}`] : [])
  ].join('\n');

  await sendTelegramText(settings, {
    text,
    url: item.purchaseUrl || item.url || VENUE_URL
  });
}

// ---------------------------------------------------------------------------
// Otomatik sepet: koltuk seçim sayfasını açar, yan yana 2 koltuğu sitenin kendi
// düğmeleriyle sepete ekler (seat-picker.js). Ödeme yapmaz.
// ---------------------------------------------------------------------------

function normalizeTr(value) {
  return String(value || '').toLocaleLowerCase('tr-TR').normalize('NFC').replace(/\s+/g, ' ').trim();
}

async function shouldAutoCart(item, settings) {
  if (!settings.autoCart) return false;
  const words = String(settings.autoCartFilter || '').split(',').map(normalizeTr).filter(Boolean);
  if (words.length && !words.some(w => normalizeTr(item.title).includes(w))) return false;
  const { lastAutoCart } = await chrome.storage.local.get('lastAutoCart');
  if (lastAutoCart?.ok && Date.now() - new Date(lastAutoCart.at).getTime() < AUTO_CART_COOLDOWN_MS) return false;
  return true;
}

// Sekme yüklenip adresi koşulu sağlayana kadar bekler.
async function waitForTab(tabId, urlTest, timeoutMs = AUTO_CART_TAB_TIMEOUT_MS) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const tab = await chrome.tabs.get(tabId); // sekme kapatıldıysa hata fırlatır
    if (tab.status === 'complete' && urlTest(tab.url || '')) return tab;
    await sleep(300);
  }
  throw new Error('Sayfa zamanında açılmadı.');
}

// Sitenin koltukSecimineGit() fonksiyonunun yaptığını yapar: seanceId ile koltuk_secimi'ne POST.
function submitSeatSelectionForm(seanceId) {
  const region = location.pathname.split('/')[1] || 'tr-tr';
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = `/${region}/tiyatro/koltuk_secimi`;
  const input = document.createElement('input');
  input.type = 'hidden';
  input.name = 'seanceId';
  input.value = String(seanceId);
  form.appendChild(input);
  document.body.appendChild(form);
  form.submit();
}

async function autoCartSession(item) {
  const seanceId = String(item.key || '').replace(/^seance:/, '');
  if (!/^\d+$/.test(seanceId)) return { ok: false, reason: 'no_seance' };
  let tabId = null;
  try {
    // Koltuk haritası arka plan sekmesinde çizilmeyebileceği için sekme önde açılır.
    const tab = await chrome.tabs.create({ url: item.eventUrl || VENUE_URL, active: true });
    tabId = tab.id;
    await waitForTab(tabId, url => /biletinial\.com/i.test(url) && !/koltuk_secimi/i.test(url));
    await chrome.scripting.executeScript({ target: { tabId }, func: submitSeatSelectionForm, args: [seanceId] });
    await waitForTab(tabId, url => /koltuk_secimi/i.test(url));
    await chrome.scripting.executeScript({ target: { tabId }, files: ['seat-picker.js'] });
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => globalThis.kttPickSeats({ maxAttempts: 3 })
    });
    const result = injection?.result || { ok: false, reason: 'no_result' };
    if (result.ok) {
      const shown = await chrome.tabs.update(tabId, { active: true });
      await chrome.windows.update(shown.windowId, { focused: true, drawAttention: true });
      return { ...result, tabId };
    }
    await chrome.tabs.remove(tabId).catch(() => {});
    return result;
  } catch (error) {
    if (tabId !== null) await chrome.tabs.remove(tabId).catch(() => {});
    return { ok: false, reason: 'error', message: String(error?.message || error) };
  }
}

function cartFailureText(cart) {
  switch (cart?.reason) {
    case 'no_adjacent': return 'yan yana 2 boş koltuk yok, sepete eklenmedi';
    case 'add_failed': return 'koltuklar başkası tarafından alındı, sepete eklenemedi';
    case 'unsupported_layout': return 'bu salon bloklu, otomatik seçim desteklenmiyor';
    case 'disabled': return `site satışa izin vermedi (${cart.message || ''})`;
    case 'limit': return 'site en fazla 1 koltuk seçtiriyor';
    case 'no_seat_map': return 'koltuk haritası yüklenmedi';
    case 'error': return `hata: ${cart.message || 'bilinmiyor'}`;
    default: return 'sepete eklenemedi';
  }
}

async function notifyCart(item, cart) {
  const notificationId = `cart-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const dateTime = [item.sessionDate, item.sessionTime].filter(Boolean).join(' · ') || '';
  await rememberNotificationLink(notificationId, `tab:${cart.tabId}|${item.eventUrl || VENUE_URL}`);
  await chrome.notifications.create(notificationId, {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: `🛒 Sepette: ${item.title}`,
    message: `${cart.seats.join(' + ')} yan yana sepete eklendi.\n${dateTime}\nSüre dolmadan bilet türünü seçip ödemeyi tamamla.`,
    contextMessage: 'Kocaeli Şehir Tiyatroları',
    priority: 2,
    requireInteraction: true,
    buttons: [{ title: 'Sepet sekmesine git' }]
  });
}

async function sendTelegramCart(item, cart, settings) {
  const dateTime = [item.sessionDate, item.sessionTime].filter(Boolean).join(' · ') || 'Tarih/saat bilgisi alınamadı';
  const text = [
    '🛒 2 koltuk sepete eklendi',
    `Oyun: ${item.title}`,
    `Tarih/Saat: ${dateTime}`,
    `Koltuklar: ${cart.seats.join(' + ')}${cart.loveSeat ? ' (ikili koltuk)' : ''}`,
    '⏱ Sepet birkaç dakika tutulur. Ödemeyi sepetin açık olduğu bilgisayardaki Chrome sekmesinde tamamla (telefondan devam edilemez).'
  ].join('\n');
  await sendTelegramText(settings, { text, url: item.eventUrl || VENUE_URL });
}

// Zaman aşımı + 429 (retry_after) ve 5xx/ağ hatalarında yeniden deneme.
async function sendTelegramText(settings, { text, url }) {
  const endpoint = `https://api.telegram.org/bot${settings.telegramBotToken}/sendMessage`;
  const body = JSON.stringify({
    chat_id: settings.telegramChatId,
    text,
    disable_web_page_preview: true,
    reply_markup: {
      inline_keyboard: [[{ text: '🎟 Bilet / Koltuk Seç', url: url || VENUE_URL }]]
    }
  });

  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: controller.signal
      });
      const data = await response.json().catch(() => null);
      if (response.ok && data?.ok) return data;
      lastError = new Error(data?.description || `Telegram HTTP ${response.status}`);
      if (response.status === 429) {
        const wait = Math.min(30, Number(data?.parameters?.retry_after) || 5);
        await new Promise(r => setTimeout(r, wait * 1000));
        continue;
      }
      if (response.status < 500) throw lastError; // kalıcı hata (token/chat id yanlış vb.)
    } catch (error) {
      if (error === lastError) throw error;
      lastError = error?.name === 'AbortError' ? new Error('Telegram zaman aşımı') : error;
    } finally {
      clearTimeout(timer);
    }
    await new Promise(r => setTimeout(r, 1000 * attempt));
  }
  throw lastError || new Error('Telegram isteği başarısız.');
}
