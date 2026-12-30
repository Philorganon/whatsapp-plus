// Tab Media: media, dokumen, dan tautan dari semua obrolan.
(() => {
  'use strict';

  const PAGE = 120;
  const el = (id) => document.getElementById(id);
  const ui = {
    kind: 'media', query: '', sort: 'new', starredOnly: false,
    items: [], selected: new Map(), selecting: false, limit: PAGE, token: 0, busy: false,
  };
  const bridge = () => window.waBridge;
  const keyOf = (it) => `${it.jid}::${it.id}::${it.kind}`;
  const icon = (paths) => `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
  const ICONS = {
    doc: icon('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>'),
    link: icon('<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>'),
    video: icon('<polygon points="6 4 20 12 6 20 6 4"/>'),
    audio: icon('<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>'),
    image: icon('<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/>'),
    star: icon('<path d="M12 2l3.1 6.3 6.9 1-5 4.9 1.2 6.8-6.2-3.2L5.8 21 7 14.2 2 9.3l6.9-1z"/>'),
    check: icon('<polyline points="20 6 9 17 4 12"/>'),
  };

  function node(tag, className, text) {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function mediaUrl(it, download) {
    const acc = encodeURIComponent(bridge().state.activeAccountId);
    return `/api/media/${encodeURIComponent(it.jid)}/${encodeURIComponent(it.id)}?accountId=${acc}${download ? '&download=1' : ''}`;
  }

  const formatSize = (n) => {
    if (!n) return '';
    if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
    return `${(n / 1048576).toFixed(1)} MB`;
  };
  const formatDate = (ts) => new Date(ts).toLocaleDateString(window.WA_LOCALE || 'id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
  const titleOf = (it) => {
    if (it.kind === 'link') return it.url;
    if (it.kind === 'doc') return it.fileName || 'Dokumen';
    return it.caption || { image: 'Foto', video: 'Video', audio: 'Audio' }[it.type] || 'Media';
  };

  function visibleItems() {
    const starred = bridge().getStarredSet();
    const q = ui.query.trim().toLowerCase();
    const list = ui.items.filter((it) => it.kind === ui.kind
      && (!ui.starredOnly || starred.has(it.id))
      && (!q || `${it.fileName || ''} ${it.caption || ''} ${it.url || ''} ${it.chatName} ${it.senderName}`.toLowerCase().includes(q)));
    const sorters = {
      new: (a, b) => b.timestamp - a.timestamp,
      old: (a, b) => a.timestamp - b.timestamp,
      big: (a, b) => (b.size || 0) - (a.size || 0) || b.timestamp - a.timestamp,
      chat: (a, b) => a.chatName.localeCompare(b.chatName, 'id') || b.timestamp - a.timestamp,
    };
    return list.sort(sorters[ui.sort]);
  }

  async function load() {
    const b = bridge();
    const accountId = b.state.activeAccountId;
    const token = ++ui.token;
    ui.selected.clear();
    ui.selecting = false;
    ui.limit = PAGE;
    ui.items = [];
    render();
    if (!accountId) return;
    el('galStatus').textContent = 'Memuat...';
    try {
      const data = await b.api('/api/gallery', { headers: { 'X-Account-Id': accountId } });
      if (token !== ui.token) return;
      ui.items = data.items || [];
      render();
    } catch (err) {
      if (token === ui.token) el('galStatus').textContent = err.message;
    }
  }

  // Foto baru dimuat saat terlihat, supaya tab tetap ringan.
  const lazy = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      lazy.unobserve(entry.target);
      const img = entry.target;
      img.onerror = () => img.replaceWith(Object.assign(node('span', 'gal-ph'), { innerHTML: ICONS.image }));
      img.src = img.dataset.src;
    }
  }, { rootMargin: '200px' });

  function checkButton(it) {
    const btn = node('button', 'gal-check');
    btn.type = 'button';
    btn.innerHTML = ICONS.check;
    btn.setAttribute('aria-label', 'Pilih');
    btn.onclick = (e) => { e.stopPropagation(); toggle(it); };
    return btn;
  }

  function starMark() {
    const s = node('span', 'gal-star');
    s.innerHTML = ICONS.star;
    s.title = 'Berbintang';
    return s;
  }

  function itemNode(it, starred) {
    const tile = it.kind === 'media';
    const box = node('div', tile ? 'gal-tile' : 'gal-row');
    box.tabIndex = 0;
    box.dataset.key = keyOf(it);
    box.classList.toggle('is-selected', ui.selected.has(keyOf(it)));
    box.title = `${it.chatName} • ${formatDate(it.timestamp)}`;
    if (tile) {
      if (it.type === 'image') {
        const img = node('img');
        img.alt = titleOf(it);
        img.dataset.src = mediaUrl(it);
        box.appendChild(img);
        lazy.observe(img);
      } else {
        const ph = node('span', 'gal-ph');
        ph.innerHTML = ICONS[it.type] || ICONS.image;
        box.appendChild(ph);
      }
      box.appendChild(node('span', 'gal-cap', it.chatName));
    } else {
      const ic = node('span', 'gal-row-ico');
      ic.innerHTML = ICONS[it.kind];
      const main = node('div', 'gal-row-main');
      main.appendChild(node('div', 'gal-row-title', titleOf(it)));
      const meta = [it.chatName, it.senderName !== it.chatName ? it.senderName : '', formatSize(it.kind === 'doc' ? it.size : 0)];
      main.appendChild(node('div', 'gal-row-sub', meta.filter(Boolean).join(' • ')));
      box.append(ic, main, node('time', 'gal-row-date', formatDate(it.timestamp)));
    }
    if (starred.has(it.id)) box.appendChild(starMark());
    box.appendChild(checkButton(it));
    box.onclick = () => (ui.selecting ? toggle(it) : open(it));
    box.onkeydown = (e) => { if (e.key === 'Enter' && e.target === box) box.click(); };
    return box;
  }

  function render() {
    const root = el('galBody');
    lazy.disconnect();
    root.replaceChildren();
    const list = visibleItems();
    const starred = bridge().getStarredSet();
    const grouped = ui.sort !== 'big';
    let group = null;
    let holder = null;
    for (const it of list.slice(0, ui.limit)) {
      let label = '';
      if (ui.sort === 'chat') label = it.chatName;
      else if (grouped) label = new Date(it.timestamp).toLocaleDateString(window.WA_LOCALE || 'id-ID', { month: 'long', year: 'numeric' });
      if (!holder || label !== group) {
        group = label;
        if (label) root.appendChild(node('h3', 'gal-group', label));
        holder = node('div', ui.kind === 'media' ? 'gal-grid' : 'gal-list');
        root.appendChild(holder);
      }
      holder.appendChild(itemNode(it, starred));
    }
    if (list.length > ui.limit) {
      const more = node('button', 'btn btn-ghost gal-more', `Muat lagi (${list.length - ui.limit})`);
      more.type = 'button';
      more.onclick = () => { ui.limit += PAGE; render(); };
      root.appendChild(more);
    }
    const names = { media: 'media', doc: 'dokumen', link: 'tautan' };
    el('galStatus').textContent = list.length
      ? `${list.length} ${names[ui.kind]}`
      : (ui.query || ui.starredOnly ? 'Tidak ada yang cocok.' : `Belum ada ${names[ui.kind]}.`);
    updateBar();
  }

  function updateBar() {
    const n = ui.selected.size;
    el('viewGallery').classList.toggle('is-selecting', ui.selecting);
    el('galSelectBar').classList.toggle('hidden', !ui.selecting);
    el('galSelectCount').textContent = `${n} dipilih`;
    el('galSelectToggle').textContent = ui.selecting ? 'Batal' : 'Pilih';
    const list = visibleItems();
    el('galSelectAll').textContent = list.length && list.every((it) => ui.selected.has(keyOf(it)))
      ? 'Batalkan semua' : 'Pilih semua';
    for (const id of ['galStar', 'galDownload', 'galForward', 'galDelete']) el(id).disabled = !n || ui.busy;
  }

  function toggle(it) {
    const key = keyOf(it);
    ui.selecting = true;
    if (ui.selected.has(key)) ui.selected.delete(key);
    else ui.selected.set(key, it);
    const box = el('galBody').querySelector(`[data-key="${CSS.escape(key)}"]`);
    box?.classList.toggle('is-selected', ui.selected.has(key));
    updateBar();
  }

  function clearSelection() {
    ui.selected.clear();
    ui.selecting = false;
    render();
  }

  function open(it) {
    if (it.kind === 'link') { window.open(it.url, '_blank', 'noopener'); return; }
    if (it.kind === 'doc') { download([it]); return; }
    const overlay = node('div', 'photo-viewer');
    const media = node(it.type === 'image' ? 'img' : it.type);
    media.src = mediaUrl(it);
    if (it.type !== 'image') { media.controls = true; media.autoplay = true; }
    media.onclick = (e) => { if (it.type !== 'image') e.stopPropagation(); };
    media.onerror = () => { close(); bridge().showToast('Media tidak bisa dimuat (mungkin sudah kedaluwarsa di WhatsApp).'); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    function close() {
      overlay.remove();
      document.removeEventListener('keydown', onKey, true);
    }
    overlay.onclick = close;
    overlay.appendChild(media);
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(overlay);
  }

  const picked = () => [...ui.selected.values()];
  // Satu pesan bisa muncul sebagai media sekaligus tautan.
  const uniqueMessages = (list) => [...new Map(list.map((it) => [`${it.jid}::${it.id}`, it])).values()];

  async function download(list) {
    const b = bridge();
    const links = list.filter((it) => it.kind === 'link');
    if (links.length) {
      const text = links.map((it) => `${formatDate(it.timestamp)} | ${it.chatName} | ${it.url}`).join('\r\n');
      b.triggerDownload(new Blob([text], { type: 'text/plain' }), 'tautan.txt');
    }
    const files = list.filter((it) => it.kind !== 'link');
    let failed = 0;
    ui.busy = true;
    updateBar();
    for (const [i, it] of files.entries()) {
      if (files.length > 1) el('galStatus').textContent = `Mengunduh ${i + 1}/${files.length}...`;
      try {
        const res = await fetch(mediaUrl(it, true));
        if (!res.ok) throw new Error('gagal');
        const blob = await res.blob();
        b.triggerDownload(blob, it.fileName || b.mediaDownloadName(it, blob.type));
      } catch { failed += 1; }
    }
    ui.busy = false;
    render();
    b.showToast(failed ? `${failed} file gagal diunduh (mungkin sudah kedaluwarsa).` : 'Unduhan disimpan');
  }

  function toggleStars() {
    const b = bridge();
    const list = uniqueMessages(picked());
    const starred = b.getStarredSet();
    const remove = list.every((it) => starred.has(it.id));
    for (const it of list) {
      if (starred.has(it.id) === remove) b.toggleStarredMsg(it.id);
    }
    b.showToast(remove ? 'Bintang dihapus' : 'Diberi bintang');
    clearSelection();
  }

  async function removeSelected() {
    const b = bridge();
    const list = uniqueMessages(picked());
    const ok = window.confirm(`Hapus ${list.length} pesan dari perangkat ini?\n\nFile dan pesannya hilang dari WA+, tetapi tetap ada di HP dan di penerima.`);
    if (!ok) return;
    const accountId = b.state.activeAccountId;
    ui.busy = true;
    updateBar();
    try {
      const items = list.map((it) => ({ jid: it.jid, id: it.id }));
      await b.api('/api/gallery/delete', { method: 'POST', headers: { 'X-Account-Id': accountId }, body: { items } });
      const gone = new Set(items.map((it) => `${it.jid}::${it.id}`));
      ui.items = ui.items.filter((it) => !gone.has(`${it.jid}::${it.id}`));
      b.forgetMessages(accountId, items);
      b.showToast(`${items.length} pesan dihapus dari perangkat ini`);
      ui.selected.clear();
      ui.selecting = false;
    } catch (err) {
      b.showToast(err.message);
    } finally {
      ui.busy = false;
      render();
    }
  }

  function init() {
    document.querySelectorAll('[data-gal-kind]').forEach((tab) => {
      tab.onclick = () => {
        ui.kind = tab.dataset.galKind;
        ui.limit = PAGE;
        ui.selected.clear();
        document.querySelectorAll('[data-gal-kind]').forEach((t) => {
          t.classList.toggle('active', t === tab);
          t.setAttribute('aria-selected', String(t === tab));
        });
        render();
      };
    });
    // Pencarian dan filter mengosongkan pilihan agar tidak ada item tersembunyi yang ikut terhapus.
    const refilter = () => { ui.limit = PAGE; ui.selected.clear(); render(); };
    el('galSearch').oninput = (e) => { ui.query = e.target.value; refilter(); };
    el('galSort').onchange = (e) => { ui.sort = e.target.value; ui.limit = PAGE; render(); };
    el('galStarredOnly').onclick = (e) => {
      ui.starredOnly = !ui.starredOnly;
      e.currentTarget.classList.toggle('active', ui.starredOnly);
      e.currentTarget.setAttribute('aria-pressed', String(ui.starredOnly));
      refilter();
    };
    el('galSelectToggle').onclick = () => {
      if (ui.selecting) return clearSelection();
      ui.selecting = true;
      updateBar();
    };
    el('galSelectAll').onclick = () => {
      const list = visibleItems();
      const all = list.every((it) => ui.selected.has(keyOf(it)));
      ui.selected.clear();
      if (!all) list.forEach((it) => ui.selected.set(keyOf(it), it));
      render();
    };
    el('galStar').onclick = toggleStars;
    el('galDownload').onclick = () => download(picked());
    el('galForward').onclick = () => bridge().openForwardModal(
      uniqueMessages(picked()).sort((a, b) => a.timestamp - b.timestamp),
    );
    el('galDelete').onclick = removeSelected;
  }

  init();
  window.waGallery = { load };
})();
