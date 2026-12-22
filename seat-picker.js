// Biletinial koltuk seçimi sayfasına (/tr-tr/tiyatro/koltuk_secimi) enjekte edilir.
// Sayfadaki #seatv2-boot JSON'undan yan yana boş koltukları bulur ve sitenin kendi koltuk
// düğmelerine tıklayarak sepete ekler (sitenin kurallarını ve sepet akışını aynen kullanır).
// Ödeme yapmaz: kullanıcı bilet türünü seçip "Satın Al" ile ödemeyi kendisi tamamlar.
//
// Sıralı salon satır biçimi (seatV2.js buildRows):
//   {rowKey, row, id, name, type, status, group, closed}
//   status: 0 boş, 2 başka sepette, diğer = dolu/rezerve
//   type:   1 tekli, 2 ikili (aşk koltuğu), 3 boşluk, 4 engelli, 5 harf, 10 kapalı

(function () {
  // Sitenin pairSides() mantığı: gruplu ikili koltuklar soldan ikişer eşlenir.
  function pairSides(list) {
    const isPairSeat = s => s && s.type === 2 && String(s.name || '').trim();
    const sides = list.map(() => null);
    for (let i = 0; i < list.length; i++) {
      const s = list[i], next = list[i + 1];
      if (!isPairSeat(s) || sides[i]) continue;
      const matches = s.group ? isPairSeat(next) && next.group === s.group : isPairSeat(next) && !next.group;
      if (matches) { sides[i] = 'left'; sides[i + 1] = 'right'; i++; }
    }
    return sides;
  }

  // Yan yana 2 boş koltuk adayları; sıranın ortasına yakın olanlar önce.
  function findAdjacentPairs(rows, restrictedIds) {
    const blocked = new Set(restrictedIds || []);
    const byRow = new Map();
    for (const s of rows || []) {
      if (!byRow.has(s.rowKey)) byRow.set(s.rowKey, { name: s.row, seats: [] });
      byRow.get(s.rowKey).seats.push(s);
    }
    const selectable = s => s && s.id > 0 && s.status === 0 && !s.closed &&
      (s.type === 1 || s.type === 2) && String(s.name || '').trim() !== '' && !blocked.has(s.id);

    const out = [];
    let rowIndex = 0;
    for (const row of byRow.values()) {
      const list = row.seats;
      const sides = pairSides(list);
      const mid = (list.length - 1) / 2;
      for (let i = 0; i + 1 < list.length; i++) {
        const a = list[i], b = list[i + 1];
        if (!selectable(a) || !selectable(b)) continue;
        // Gruplu ikili koltuk (aşk koltuğu) yalnızca kendi eşiyle birlikte alınabilir; yarısı ayrı satılamaz.
        const aGrouped = a.type === 2 && a.group && sides[i];
        const bGrouped = b.type === 2 && b.group && sides[i + 1];
        const loveSeat = aGrouped && bGrouped && sides[i] === 'left' && sides[i + 1] === 'right';
        if ((aGrouped || bGrouped) && !loveSeat) continue;
        out.push({
          row: row.name,
          seats: [a, b],
          labels: [a.name, b.name].map(n => String(n).replace(/\s+/g, '')),
          loveSeat: Boolean(loveSeat),
          score: Math.abs(i + 0.5 - mid) + rowIndex * 0.001
        });
      }
      rowIndex++;
    }
    out.sort((x, y) => x.score - y.score);
    return out;
  }

  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

  async function pickSeats(options = {}) {
    const maxAttempts = options.maxAttempts || 3;
    const deadline = Date.now() + (options.loadTimeoutMs || 20000);
    let bootEl = null;
    while (!(bootEl = document.getElementById('seatv2-boot')) || !document.querySelector('button.seat')) {
      if (Date.now() > deadline) return { ok: false, reason: 'no_seat_map' };
      await wait(250);
    }

    let boot;
    try { boot = JSON.parse(bootEl.textContent); } catch { return { ok: false, reason: 'bad_boot' }; }
    if (boot.disabledMessage) return { ok: false, reason: 'disabled', message: String(boot.disabledMessage) };
    if (!Array.isArray(boot.rows) || !boot.rows.length) return { ok: false, reason: 'unsupported_layout', layout: boot.layout };
    if (Number(boot.selectionLimit) > 0 && Number(boot.selectionLimit) < 2) return { ok: false, reason: 'limit', limit: boot.selectionLimit };

    const pairs = findAdjacentPairs(boot.rows, boot.restrictedSeatIds);
    if (!pairs.length) return { ok: false, reason: 'no_adjacent' };

    const button = id => document.querySelector(`button.seat[data-seat-id="${id}"]`);
    const isSelected = id => button(id)?.getAttribute('aria-pressed') === 'true';
    const isBusy = id => button(id)?.getAttribute('aria-busy') === 'true';
    const settle = async (ids, ms = 10000) => {
      const end = Date.now() + ms;
      await wait(300);
      while (Date.now() < end && ids.some(isBusy)) await wait(200);
    };
    const release = async ids => {
      for (const id of ids) {
        if (!isSelected(id)) continue;
        button(id)?.click();
        await settle([id]);
      }
    };

    const tried = [];
    for (const pair of pairs.slice(0, maxAttempts)) {
      const ids = pair.seats.map(s => s.id);
      if (ids.some(id => !button(id) || button(id).disabled)) { tried.push(pair.labels.join('+') + ':disabled'); continue; }

      button(ids[0]).click(); // gruplu ikili koltukta site eşini de kendisi ekler
      await settle(ids);
      if (!pair.loveSeat && isSelected(ids[0]) && !isSelected(ids[1])) {
        button(ids[1]).click();
        await settle(ids);
      }

      if (ids.every(isSelected)) {
        return { ok: true, row: pair.row, seats: pair.labels, loveSeat: pair.loveSeat, attempts: tried.length + 1 };
      }
      tried.push(pair.labels.join('+') + ':failed');
      await release(ids); // yarım kalan seçimi sepette bırakma
    }
    return { ok: false, reason: 'add_failed', tried };
  }

  globalThis.kttFindAdjacentPairs = findAdjacentPairs;
  globalThis.kttPickSeats = pickSeats;
})();
