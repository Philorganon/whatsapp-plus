(() => {
  'use strict';

  const state = {
    accounts: [],
    activeAccountId: null,
    activeTab: 'chats', // chats | archived | status | channels | communities | tools | plugins | settings
    chatFilter: 'all',
    chats: [],
    channels: [],
    communities: [],
    statuses: [],
    activeJid: null,
    messages: [],
    hasMore: false,
    replyTo: null,
    editMsg: null,
    forwardSource: null,
    presenceMap: {},
    stickerImageObj: null,
    stagedFile: null,
    stagedThumbUrl: null,
    avatarCache: new Map(),
    mediaRecorder: null,
    audioChunks: [],
    ws: null,
  };

  const mediaPreviewTasks = new WeakMap();
  const accountChatCache = new Map();
  const accountActiveChats = new Map();
  const accountMessageCache = new Map();
  const accountListScroll = new Map();
  let chatSelectionToken = 0;

  let accountSwitchToken = 0;
  let chatAvatarObserver = null;
  let mediaPreviewObserver = null;
  const chatAvatarTasks = new WeakMap();
  if ('IntersectionObserver' in window) {
    mediaPreviewObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const load = mediaPreviewTasks.get(entry.target);
        if (!load) continue;
        mediaPreviewTasks.delete(entry.target);
        mediaPreviewObserver.unobserve(entry.target);
        load();
      }
    }, { rootMargin: '220px 0px' });
  }

  const $ = (id) => document.getElementById(id);

  if ('IntersectionObserver' in window) {
    chatAvatarObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const load = chatAvatarTasks.get(entry.target);
        if (!load) continue;
        chatAvatarTasks.delete(entry.target);
        chatAvatarObserver.unobserve(entry.target);
        load();
      }
    }, { rootMargin: '180px 0px' });
  }

  const SVG = {
    image: '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>',
    video: '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg>',
    sticker: '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M15.5 3H5a2 2 0 0 0-2 2v14c0 1.1.9 2 2 2h14a2 2 0 0 0 2-2V8.5L15.5 3Z"/><path d="M15 3v6h6"/></svg>',
    mic: '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/></svg>',
    file: '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
    poll: '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>',
    lock: '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
    smile: '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg>',
  };

  // === Native Desktop Bridge (WebView2) ===
  function postToDesktop(payload) {
    try {
      if (window.chrome?.webview?.postMessage) {
        window.chrome.webview.postMessage(payload);
      }
    } catch {}
  }

  if (window.chrome?.webview?.addEventListener) {
    window.chrome.webview.addEventListener('message', (event) => {
      const msg = event.data;
      if (msg?.type === 'focus_chat' && msg.accountId) {
        selectAccount(msg.accountId).then(() => {
          switchTab('chats');
          if (msg.jid) selectChat(msg.jid);
        });
      }
    });
  }

  function notifPreview(m) {
    if (m.type === 'image') return m.viewOnce ? 'Foto sekali lihat' : (m.caption || 'Foto');
    if (m.type === 'video') return m.viewOnce ? 'Video sekali lihat' : (m.caption || 'Video');
    if (m.type === 'sticker') return m.hasAudio ? 'Audio stiker' : 'Stiker';
    if (m.type === 'audio') {
      const sec = m.duration ? ` (${Math.floor(m.duration / 60)}:${String(m.duration % 60).padStart(2, '0')})` : '';
      return (m.ptt ? 'Pesan suara' : 'Audio') + sec;
    }
    return String(m.text || 'Pesan baru')
      .replace(/^\[([^\]]+)\]\s*/, '$1 ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160);
  }

  function notifHasThumb(m) {
    return !!m.hasMedia && !m.viewOnce && ['image', 'video', 'sticker'].includes(m.type);
  }

  async function makeNotifThumb(m, accountId) {
    const res = await window.fetch(
      `/api/media/${encodeURIComponent(m.jid)}/${encodeURIComponent(m.id)}?accountId=${encodeURIComponent(accountId)}`,
      { signal: AbortSignal.timeout(15000) }
    );
    if (!res.ok) return null;
    const blob = await res.blob();
    let source = null;
    let videoUrl = null;
    try {
      if (m.type === 'video') {
        videoUrl = URL.createObjectURL(blob);
        source = document.createElement('video');
        source.muted = true;
        source.preload = 'auto';
        await new Promise((resolve, reject) => {
          source.onloadeddata = resolve;
          source.onerror = reject;
          setTimeout(reject, 5000);
          source.src = videoUrl;
        });
      } else {
        source = await createImageBitmap(blob);
      }
      const w = source.videoWidth || source.width;
      const h = source.videoHeight || source.height;
      if (!w || !h) return null;
      const size = 112;
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      const contain = m.type === 'sticker';
      const scale = contain ? Math.min(size / w, size / h) : Math.max(size / w, size / h);
      ctx.drawImage(source, (size - w * scale) / 2, (size - h * scale) / 2, w * scale, h * scale);
      if (m.type === 'video') {
        ctx.fillStyle = 'rgba(0,0,0,.55)';
        ctx.beginPath();
        ctx.arc(size / 2, size / 2, 22, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.beginPath();
        ctx.moveTo(size / 2 - 7, size / 2 - 11);
        ctx.lineTo(size / 2 + 12, size / 2);
        ctx.lineTo(size / 2 - 7, size / 2 + 11);
        ctx.fill();
      }
      return contain ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', 0.85);
    } finally {
      if (source && typeof source.close === 'function') source.close();
      if (videoUrl) URL.revokeObjectURL(videoUrl);
    }
  }

  function showNotification(name, body, accountId, m, account) {
    const jid = m.jid;
    if (window.chrome?.webview) {
      const id = `${accountId}::${m.id}`;
      const hasThumb = notifHasThumb(m);
      postToDesktop({
        type: 'notify', id, title: name, body, account, hasThumb, accountId, jid,
        mediaType: m.type,
      });
      fetchAvatarUrl(jid, accountId)
        .then((avatar) => { if (avatar) postToDesktop({ type: 'notify_media', id, avatar }); })
        .catch(() => {});
      if (hasThumb) {
        makeNotifThumb(m, accountId)
          .then((thumb) => {
            if (thumb) postToDesktop({ type: 'notify_media', id, thumb, contain: m.type === 'sticker' });
          })
          .catch(() => {});
      }
    } else if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
      const n = new Notification(account ? `[${account}] ${name}` : name, { body });
      n.onclick = () => {
        window.focus();
        selectAccount(accountId).then(() => {
          switchTab('chats');
          if (jid) selectChat(jid);
        });
      };
    }
  }

  function showToast(text, duration = 2600) {
    const el = $('toast');
    el.textContent = text;
    el.classList.remove('hidden');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add('hidden'), duration);
  }

  async function requestFetch(url, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const attempts = method === 'GET' ? 3 : 1;
    let lastError = null;

    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        return await window.fetch(url, options);
      } catch (error) {
        lastError = error;
        if (error?.name === 'AbortError' || attempt === attempts - 1) break;
        await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }

    const target = new URL(url, window.location.href);
    const path = target.pathname;
    const reason = lastError?.message || 'network error';
    throw new Error(
      `Koneksi gagal saat mengakses ${path}. ${reason}. Periksa backend WhatsApp Lite.`
    );
  }

  async function api(url, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (state.activeAccountId && !headers['X-Account-Id']) {
      headers['X-Account-Id'] = state.activeAccountId;
    }
    if (opts.body && typeof opts.body === 'object' && !(opts.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    const res = await requestFetch(url, { ...opts, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function formatTime(ts) {
    if (!ts) return '';
    return new Date(ts).toLocaleTimeString(window.WA_LOCALE || 'id-ID', { hour: '2-digit', minute: '2-digit' });
  }

  function initials(name) {
    const parts = String(name || 'WL').trim().split(/\s+/);
    return ((parts[0]?.[0] || 'W') + (parts[1]?.[0] || parts[0]?.[1] || '')).toUpperCase();
  }

  function avatarColor(seed) {
    const palette = ['#176b5b', '#245b8f', '#8a5428', '#874747', '#3f6874', '#65733b', '#66553a'];
    const value = String(seed || 'WL');
    let hash = 0;
    for (let i = 0; i < value.length; i++) {
      hash = (hash * 31 + value.charCodeAt(i)) | 0;
    }
    return palette[Math.abs(hash) % palette.length];
  }

  function senderColor(seed) {
    const value = String(seed || 'WL');
    let hash = 0;
    for (let i = 0; i < value.length; i++) {
      hash = (hash * 31 + value.charCodeAt(i)) | 0;
    }
    const idx = (Math.abs(hash) % 8) + 1;
    return `color-mix(in srgb, var(--av-${idx}) var(--sender-mix-pct, 68%), var(--sender-mix-ink, white))`;
  }
  async function fetchAvatarUrl(jid, accountId = state.activeAccountId) {
    if (!jid || !accountId) return null;
    const acc = state.accounts.find((item) => item.id === accountId);
    if (!acc || acc.status !== 'connected') return null;
    const key = `${accountId}::${jid}`;
    if (state.avatarCache.has(key)) return state.avatarCache.get(key);
    try {
      const data = await api(`/api/avatar/${encodeURIComponent(jid)}`, {
        headers: { 'X-Account-Id': accountId },
      });
      const url = data.url || null;
      if (url) state.avatarCache.set(key, url);
      return url;
    } catch {
      return null;
    }
  }

  function showGroupAvatarFallback(el, jid) {
    if (!String(jid || '').endsWith('@g.us')) return;
    el.classList.add('avatar-group-fallback');
    el.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3.2"/><path d="M3.5 20v-1.4a5.5 5.5 0 0 1 11 0V20"/><path d="M16 5.2a3.1 3.1 0 0 1 0 5.9M17 14.7a4.6 4.6 0 0 1 3.5 4.5V20"/></svg>';
  }

  function applyAvatarImage(el, jid) {
    if (!el || !jid) return;
    const accountId = state.activeAccountId;
    const key = `${accountId}::${jid}`;
    const isGroup = String(jid).endsWith('@g.us');
    if (el.dataset.avatarKey === key && el.querySelector('img')) return;
    if (chatAvatarObserver) chatAvatarObserver.unobserve(el);
    chatAvatarTasks.delete(el);
    el.dataset.avatarKey = key;
    const fallback = el.textContent.trim();
    const restoreFallback = () => {
      if (el.dataset.avatarKey !== key) return;
      el.querySelector('img')?.remove();
      el.classList.remove('avatar-group-fallback');
      if (isGroup) showGroupAvatarFallback(el, jid);
      else if (!el.textContent.trim()) el.textContent = fallback;
    };
    const load = async () => {
      const url = await fetchAvatarUrl(jid, accountId);
      if (!el.isConnected || accountId !== state.activeAccountId
        || el.dataset.avatarKey !== key) return;
      if (!url) {
        restoreFallback();
        return;
      }
      let img = el.querySelector('img');
      if (!img) {
        img = document.createElement('img');
        img.alt = '';
        img.decoding = 'async';
        img.loading = 'lazy';
        img.onerror = () => {
          state.avatarCache.delete(key);
          restoreFallback();
        };
        el.appendChild(img);
      }
      if (img.src !== url) img.src = url;
      el.classList.remove('avatar-group-fallback');
    };
    if (chatAvatarObserver) {
      chatAvatarTasks.set(el, load);
      chatAvatarObserver.observe(el);
    } else {
      load();
    }
  }



  function getOwnJid(acc = getActiveAccount()) {
    const raw = acc?.user?.id || acc?.user?.phone || '';
    const bare = String(raw).split(':')[0].split('@')[0].replace(/[^\d]/g, '');
    return bare ? `${bare}@s.whatsapp.net` : null;
  }

  function refreshOwnProfileAvatar() {
    const acc = getActiveAccount();
    if (!acc) return;
    const label = acc.user?.name || acc.label || 'WL';
    const ini = initials(label);
    const railFallback = $('railProfileFallback');
    const settingsInit = $('settingsProfileInitials');
    const settingsHeading = $('settingsProfileHeading');
    const settingsPhone = $('settingsProfilePhone');
    const myStatusAv = $('myStatusAvatar');
    if (railFallback) railFallback.textContent = ini;
    if (settingsInit) settingsInit.textContent = ini;
    if (settingsHeading) settingsHeading.textContent = label;
    if (settingsPhone) settingsPhone.textContent = acc.user?.phone ? `+${acc.user.phone}` : 'Profil & Kustomisasi';
    if (myStatusAv) {
      myStatusAv.style.background = avatarColor(label);
      if (myStatusAv.dataset.ownAccId !== acc.id || !myStatusAv.querySelector('img')) {
        myStatusAv.textContent = ini;
        myStatusAv.dataset.ownAccId = acc.id;
      }
    }

    const ownJid = getOwnJid(acc);
    if (!ownJid) return;
    fetchAvatarUrl(ownJid, acc.id).then((url) => {
      if (acc.id !== state.activeAccountId) return;
      const railImg = $('railProfileImg');
      const settingsImg = $('settingsProfileImg');
      const editImg = $('editProfileImg');
      const editInit = $('editProfileInitials');
      if (url) {
        if (railImg) { railImg.src = url; railImg.classList.remove('hidden'); }
        if (railFallback) railFallback.classList.add('hidden');
        if (settingsImg) { settingsImg.src = url; settingsImg.classList.remove('hidden'); }
        if (settingsInit) settingsInit.classList.add('hidden');
        if (editImg) { editImg.src = url; editImg.classList.remove('hidden'); }
        if (editInit) editInit.classList.add('hidden');
        if (myStatusAv) {
          myStatusAv.innerHTML = '';
          const img = document.createElement('img');
          img.src = url;
          img.alt = '';
          img.onerror = () => {
            img.remove();
            if (!myStatusAv.textContent.trim()) myStatusAv.textContent = ini;
          };
          myStatusAv.appendChild(img);
        }
      } else {
        if (railImg) railImg.classList.add('hidden');
        if (railFallback) railFallback.classList.remove('hidden');
        if (settingsImg) settingsImg.classList.add('hidden');
        if (settingsInit) settingsInit.classList.remove('hidden');
        if (editImg) editImg.classList.add('hidden');
        if (editInit) editInit.classList.remove('hidden');
      }
    });
  }

  function getActiveAccount() {
    return state.accounts.find((a) => a.id === state.activeAccountId) || null;
  }

  async function switchTab(tab) {
    const tabs = ['chats', 'archived', 'status', 'channels', 'communities',
      'tools', 'plugins', 'settings', 'gallery', 'about'];
    if (!tabs.includes(tab)) tab = 'chats';
    state.activeTab = tab;
    try { localStorage.setItem('walite_active_tab', tab); } catch {}
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tab);
    });
    const views = {
      chats: 'viewMessaging',
      archived: 'viewMessaging',
      channels: 'viewMessaging',
      status: 'viewStatus',
      communities: 'viewCommunities',
      tools: 'viewTools',
      plugins: 'viewPlugins',
      settings: 'viewSettings',
      gallery: 'viewGallery',
      about: 'viewAbout',
    };
    Object.values(views).forEach((id) => $(id).classList.add('hidden'));
    $(views[tab]).classList.remove('hidden');
    const titles = {
      chats: 'WhatsApp',
      archived: 'Arsip',
      channels: 'Saluran',
    };
    if (views[tab] === 'viewMessaging') {
      $('listColTitle').textContent = titles[tab];
      $('chatFilterBar').classList.toggle('hidden', tab !== 'chats');
      $('chatSearchInput').placeholder = tab === 'channels'
        ? 'Cari saluran'
        : 'Cari atau mulai obrolan baru';
      if (tab === 'channels') await loadChannels();
      else renderListColumn();
    } else if (tab === 'status') {
      await loadStatuses({ force: true });
    } else if (tab === 'communities') {
      await loadCommunities();
    } else if (tab === 'tools') {
      await loadStickerStudioSettings();
      populateToolsTargetSelect();
      await loadStickerCollection();
      await loadSchedules();
    } else if (tab === 'gallery') {
      await window.waGallery?.load();
    } else if (tab === 'plugins') {
      await loadPluginsList();
    } else if (tab === 'settings') {
      syncSettingsInputs();
      syncAccountSettings();
      loadMyProfile();
    }
  }

  const AVATAR_STORE_KEY = 'walite_account_avatars';
  const accountAvatarCache = new Map();
  const accountAvatarFetched = new Set();
  const accountAvatarInflight = new Map();
  const accountAvatarRetried = new Set();
  try {
    const saved = JSON.parse(localStorage.getItem(AVATAR_STORE_KEY) || '{}');
    for (const [id, url] of Object.entries(saved)) {
      if (url) accountAvatarCache.set(id, url);
    }
  } catch {}

  function persistAccountAvatars() {
    try {
      localStorage.setItem(AVATAR_STORE_KEY, JSON.stringify(Object.fromEntries(accountAvatarCache)));
    } catch {}
  }

  function formatPhoneNumber(phone) {
    const digits = String(phone || '').replace(/\D/g, '');
    if (!digits) return '';
    if (digits.startsWith('62') && digits.length >= 10) {
      const rest = digits.slice(2);
      return `+62 ${rest.slice(0, 3)}-${rest.slice(3, 7)}-${rest.slice(7)}`;
    }
    return `+${digits}`;
  }

  // Foto profil nomor akun itu sendiri. Hasil terakhir disimpan di perangkat agar
  // tetap tampil saat akun sedang Sleep / belum terhubung.
  function fetchAccountAvatarUrl(acc, force = false) {
    if (!acc || acc.status !== 'connected' || !acc.user?.id) {
      return Promise.resolve(accountAvatarCache.get(acc?.id) || null);
    }
    if (!force && accountAvatarFetched.has(acc.id)) {
      return Promise.resolve(accountAvatarCache.get(acc.id) || null);
    }
    const pending = accountAvatarInflight.get(acc.id);
    if (pending) return pending;
    const bare = String(acc.user.id).split(':')[0].split('@')[0];
    const task = (async () => {
      try {
        const data = await api(`/api/avatar/${encodeURIComponent(`${bare}@s.whatsapp.net`)}`, {
          headers: { 'X-Account-Id': acc.id },
        });
        accountAvatarFetched.add(acc.id);
        if (data.url) {
          accountAvatarCache.set(acc.id, data.url);
          persistAccountAvatars();
          return data.url;
        }
        if (accountAvatarCache.delete(acc.id)) persistAccountAvatars();
        return null;
      } catch {
        return accountAvatarCache.get(acc.id) || null;
      } finally {
        accountAvatarInflight.delete(acc.id);
      }
    })();
    accountAvatarInflight.set(acc.id, task);
    return task;
  }

  function applyAccountAvatar(innerEl, acc, { force = false } = {}) {
    if (!innerEl || !acc) return Promise.resolve();
    innerEl.dataset.accountId = acc.id;
    const show = (url) => {
      if (!url || !innerEl.isConnected || innerEl.dataset.accountId !== acc.id) return;
      let img = innerEl.querySelector('img');
      if (!img) {
        img = document.createElement('img');
        img.alt = '';
        img.decoding = 'async';
        img.referrerPolicy = 'no-referrer';
        img.onerror = () => {
          img.remove();
          if (accountAvatarCache.get(acc.id) !== img.dataset.url) return;
          accountAvatarCache.delete(acc.id);
          persistAccountAvatars();
          // URL foto WhatsApp bisa kedaluwarsa: ambil ulang satu kali.
          if (accountAvatarRetried.has(acc.id)) return;
          accountAvatarRetried.add(acc.id);
          fetchAccountAvatarUrl(acc, true).then(show);
        };
        innerEl.appendChild(img);
      }
      if (img.dataset.url !== url) {
        img.dataset.url = url;
        img.src = url;
      }
    };
    show(accountAvatarCache.get(acc.id));
    return fetchAccountAvatarUrl(acc, force).then(show);
  }

  function refreshAccountAvatars() {
    for (const acc of state.accounts) {
      const inner = document.querySelector(
        `#accountList .rail-account-inner[data-account-id="${CSS.escape(acc.id)}"]`
      );
      if (inner) applyAccountAvatar(inner, acc, { force: true });
    }
    const active = getActiveAccount();
    const current = $('railActiveAccountAvatar');
    if (current && active) applyAccountAvatar(current, active, { force: true });
  }

  function setAccountSwitcherOpen(open) {
    const menu = $('accountSwitcherMenu');
    const button = $('btnAccountSwitcher');
    menu.classList.toggle('hidden', !open);
    button.setAttribute('aria-expanded', String(open));
    if (!open) return;
    const rect = button.getBoundingClientRect();
    menu.style.left = `${Math.min(rect.right + 10, window.innerWidth - 312)}px`;
    menu.style.top = `${Math.max(12, Math.min(rect.top, window.innerHeight - 360))}px`;
    refreshAccountAvatars();
  }

  function closeAccountSwitcher() {
    if (!$('accountSwitcherMenu').classList.contains('hidden')) {
      setAccountSwitcherOpen(false);
    }
  }

  function renderAccounts() {
    const wrap = $('accountList');
    wrap.replaceChildren();
    let grandUnread = 0;

    for (const acc of state.accounts) {
      grandUnread += acc.totalUnread || 0;
      const active = acc.id === state.activeAccountId;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `rail-account ${active ? 'active' : ''}`;
      btn.setAttribute('aria-current', active ? 'true' : 'false');

      const inner = document.createElement('span');
      inner.className = 'rail-account-inner';
      inner.textContent = initials(acc.user?.name || acc.label || 'WA');
      inner.style.background = avatarColor(acc.user?.phone || acc.id);
      inner.style.color = '#fff';
      btn.appendChild(inner);
      applyAccountAvatar(inner, acc);

      const meta = document.createElement('span');
      meta.className = 'rail-account-meta';
      const name = document.createElement('strong');
      name.textContent = acc.label || 'Akun WhatsApp';
      const sub = document.createElement('small');
      sub.textContent = acc.user?.phone
        ? formatPhoneNumber(acc.user.phone)
        : acc.user?.name || acc.status || 'Belum terhubung';
      meta.append(name, sub);

      const stateDot = document.createElement('span');
      stateDot.className = `rail-status-dot ${acc.status}`;
      stateDot.title = acc.status || 'unknown';
      btn.append(inner, meta, stateDot);

      if (acc.totalUnread > 0) {
        const badge = document.createElement('span');
        badge.className = 'rail-unread';
        badge.textContent = acc.totalUnread > 99 ? '99+' : String(acc.totalUnread);
        btn.appendChild(badge);
      }

      btn.onclick = () => {
        closeAccountSwitcher();
        selectAccount(acc.id);
      };
      wrap.appendChild(btn);
    }

    const activeAccount = getActiveAccount();
    const currentAvatar = $('railActiveAccountAvatar');
    currentAvatar.textContent = initials(
      activeAccount?.user?.name || activeAccount?.label || 'WA'
    );
    $('btnAccountSwitcher').title = activeAccount
      ? `Akun aktif: ${activeAccount.label} · Klik untuk pindah akun`
      : 'Pilih akun';
    $('accountSwitcherCount').textContent = String(state.accounts.length);
    const statusDot = $('railAccountStatus');
    statusDot.className = `rail-status-dot ${activeAccount?.status || ''}`;
    if (activeAccount) applyAccountAvatar(currentAvatar, activeAccount);

    document.title = grandUnread > 0 ? `(${grandUnread}) WhatsApp Lite` : 'WhatsApp Lite';
    postToDesktop({ type: 'unread', total: grandUnread });
  }

  function updateViewForActiveAccount() {
    const acc = getActiveAccount();
    if (!acc) return;

    const isConnected = acc.status === 'connected';
    $('authView').classList.toggle('hidden', isConnected);
    $('connectedShell').classList.toggle('hidden', !isConnected);

    if (!isConnected) {
      $('authAccountTitle').textContent = acc.label;
      const labelMap = {
        sleeping: 'Sleep (Hemat RAM)',
        connecting: 'Menghubungkan...',
        qr: 'Siap Scan QR / Pairing',
        logged_out: 'Sesi Berakhir',
      };
      $('authStatusBadge').textContent = labelMap[acc.status] || acc.status;
      const isLoggedOut = acc.status === 'logged_out';
      const showWakeBox = acc.status === 'sleeping' || isLoggedOut;
      $('authSleepingBox').classList.toggle('hidden', !showWakeBox);
      if (showWakeBox) {
        const wakeHint = $('authSleepingBox').querySelector('p');
        if (wakeHint) {
          wakeHint.textContent = isLoggedOut
            ? 'Sesi akun sudah keluar. Klik tombol di bawah untuk memunculkan QR Code atau Pairing Code baru.'
            : 'Akun ini sedang dalam mode Sleep untuk menghemat RAM. Sesi login tetap tersimpan.';
        }
        $('btnWakeAccount').textContent = isLoggedOut ? 'Muat QR Code Baru' : 'Hubungkan Akun';
      }
      $('authConnectingBox').classList.toggle('hidden', acc.status !== 'connecting');
      $('authLoginBox').classList.toggle('hidden', acc.status !== 'qr');

      if (acc.qr) {
        $('qrImage').src = acc.qr;
        $('qrImage').classList.remove('hidden');
        $('qrPlaceholder').classList.add('hidden');
      } else {
        $('qrImage').classList.add('hidden');
        $('qrPlaceholder').classList.remove('hidden');
      }
    } else {
      const phone = acc.user?.phone ? ` (+${acc.user.phone})` : '';
      $('activeAccountMeta').textContent = `${acc.label}${phone}`;
      syncAccountSettings();
      refreshOwnProfileAvatar();
    }
  }

  async function loadPrivacySettings() {
    try {
      const data = await api('/api/privacy');
      const s = data.settings || {};
      if (s.last) $('privLastSeen').value = s.last;
      if (s.online) $('privOnline').value = s.online;
      if (s.profile) $('privProfilePic').value = s.profile;
      if (s.status) $('privAbout').value = s.status;
      if (s.groupadd) $('privGroups').value = s.groupadd;
      $('privReadReceipts').checked = s.readreceipts !== 'none';

      const list = data.blocklist || [];
      $('privBlockedCount').textContent = String(list.length);
      const wrap = $('privBlockedList');
      wrap.innerHTML = '';
      if (!list.length) {
        const empty = document.createElement('div');
        empty.className = 'muted text-sm';
        empty.textContent = 'Tidak ada kontak yang diblokir.';
        wrap.appendChild(empty);
      } else {
        for (const b of list) {
          const row = document.createElement('div');
          row.className = 'list-row';
          const n = document.createElement('div');
          n.textContent = b.name || b.jid;
          const btn = document.createElement('button');
          btn.className = 'btn btn-ghost btn-sm';
          btn.textContent = 'Buka Blokir';
          btn.onclick = async () => {
            try {
              await api('/api/contact/block', { method: 'POST', body: { jid: b.jid, block: false } });
              showToast('Blokir dibuka');
              loadPrivacySettings();
            } catch (err) { showToast(err.message); }
          };
          row.append(n, btn);
          wrap.appendChild(row);
        }
      }
    } catch {}

    const localPriv = JSON.parse(localStorage.getItem('walite_local_priv') || '{}');
    $('privBlockUnknown').checked = !!localPriv.blockUnknown;
    const pin = localStorage.getItem('walite_app_pin') || '';
    $('privAppLockStatus').textContent = pin ? 'Aktif (PIN terpasang)' : 'Nonaktif';
    $('btnRemoveAppLock')?.classList.toggle('hidden', !pin);
    $('btnLockNow').classList.toggle('hidden', !pin);
  }
  async function loadMyProfile() {
    try {
      const p = await api('/api/profile');
      const name = p.name || getActiveAccount()?.label || 'WL';
      $('editProfileInitials').textContent = initials(name);
      $('profileNameDisplay').textContent = p.name || '-';
      $('profileNameInput').value = p.name || '';
      $('profileAboutDisplay').textContent = p.about || 'Belum ada info';
      $('profileAboutInput').value = p.about || '';
      $('profilePhoneDisplay').textContent = formatPhonePretty(p.phone);
      refreshOwnProfileAvatar();
    } catch {}
  }

  function syncAccountSettings() {
    const acc = getActiveAccount();
    if (!acc) return;
    $('editAccountLabel').value = acc.label;
    $('btnManageConnectToggle').textContent =
      acc.status === 'sleeping' ? 'Hubungkan Kembali Akun' : 'Putuskan Sementara (Sleep)';
  }

  async function selectAccount(accountId) {
    if (!accountId || accountId === state.activeAccountId) return;
    const previousId = state.activeAccountId;
    if (previousId) {
      accountChatCache.set(previousId, state.chats);
      accountActiveChats.set(previousId, state.activeJid);
      accountListScroll.set(previousId, $('chatList').scrollTop);
      if (state.activeJid) {
        accountMessageCache.set(`${previousId}::${state.activeJid}`, {
          messages: state.messages,
          hasMore: state.hasMore,
        });
      }
    }

    const token = (++accountSwitchToken);
    ++chatSelectionToken;
    state.activeAccountId = accountId;
    state.statuses = [];
    statusFetchVersion += 1;
    statusFetchPromise = null;
    statusFetchAccount = null;
    statusLastFetchedAt = 0;
    hideStatusPreview();
    state.chats = accountChatCache.get(accountId) || [];
    if (state.activeTab === 'gallery') window.waGallery?.load();
    state.activeJid = accountActiveChats.get(accountId) || null;
    const cached = state.activeJid
      ? accountMessageCache.get(`${accountId}::${state.activeJid}`)
      : null;
    state.messages = cached?.messages || [];
    state.hasMore = !!cached?.hasMore;
    clearComposerContext();
    clearStagedMedia();
    renderAccounts();
    updateViewForActiveAccount();
    updateArchiveBadge();
    renderListColumn();


    if (state.activeJid) {
      $('emptyChatState').classList.add('hidden');
      $('activeChatContainer').classList.remove('hidden');
      selectChat(state.activeJid);
    } else {
      $('emptyChatState').classList.remove('hidden');
      $('activeChatContainer').classList.add('hidden');
    }

    const acc = getActiveAccount();
    if (acc?.status === 'connected') {
      loadChats(accountId);
      if (state.activeTab !== 'chats') switchTab(state.activeTab);
    }
    if (token !== accountSwitchToken) return;
  }

  async function loadChats(accountId = state.activeAccountId) {
    if (!accountId) return;
    try {
      const data = await api('/api/chats', {
        headers: { 'X-Account-Id': accountId },
      });
      const chats = data.chats || [];
      accountChatCache.set(accountId, chats);
      if (accountId !== state.activeAccountId) return;
      state.chats = chats;
      updateArchiveBadge();
      if (state.activeTab === 'chats' || state.activeTab === 'archived') {
        renderListColumn();
      }
      populateToolsTargetSelect();
    } catch (err) {
      if (accountId === state.activeAccountId) showToast(err.message);
    }
  }

  function updateArchiveBadge() {
    const count = state.chats.filter((c) => c.archived).length;
    const badge = $('railArchiveBadge');
    if (count > 0) {
      badge.textContent = count > 99 ? '99+' : String(count);
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }
  }

  function populateToolsTargetSelect() {
    const sel = $('toolsTargetChat');
    if (!sel) return;
    const current = sel.value || state.activeJid || '';
    sel.innerHTML = '';
    if (!state.chats.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'Belum ada chat';
      sel.appendChild(opt);
      return;
    }
    for (const c of state.chats) {
      const opt = document.createElement('option');
      opt.value = c.id;
      opt.textContent = c.name || c.id;
      sel.appendChild(opt);
    }
    if (current && state.chats.some((c) => c.id === current)) {
      sel.value = current;
    } else if (state.activeJid && state.chats.some((c) => c.id === state.activeJid)) {
      sel.value = state.activeJid;
    }
  }

  function chatPreviewText(chat) {
    const text = chat.lastMessageText || '';
    return text && chat.lastMessagePrefix ? `${chat.lastMessagePrefix}: ${text}` : text;
  }

  function renderListColumn() {
    const q = $('chatSearchInput').value.trim().toLowerCase();
    const list = $('chatList');
    list.replaceChildren();

    let source;
    if (state.activeTab === 'channels') {
      source = state.channels;
    } else if (state.activeTab === 'archived') {
      source = state.chats.filter((chat) => !!chat.archived);
    } else {
      source = state.chats.filter((chat) => !chat.archived);
      if (state.chatFilter === 'unread') {
        source = source.filter((chat) => (chat.unreadCount || 0) > 0);
      } else if (state.chatFilter === 'favorites') {
        source = source.filter((chat) => !!chat.favorite);
      } else if (state.chatFilter === 'groups') {
        source = source.filter((chat) => chat.isGroup || chat.id.endsWith('@g.us'));
      }
    }

    const filtered = q
      ? source.filter((chat) => (chat.name || '').toLowerCase().includes(q)
        || chat.id.toLowerCase().includes(q))
      : source;

    if (!filtered.length) {
      const emptyMap = {
        chats: 'Belum ada percakapan.',
        archived: 'Tidak ada chat di arsip.',
        channels: 'Belum ada saluran tersinkron.',
      };
      const empty = document.createElement('div');
      empty.className = 'muted text-center text-sm';
      empty.style.padding = '24px 12px';
      empty.textContent = emptyMap[state.activeTab] || 'Kosong.';
      list.appendChild(empty);
      return;
    }

    const unreadChatsCount = state.chats.filter((chat) =>
      !chat.archived && (chat.unreadCount || 0) > 0).length;
    const unreadCountEl = $('filterUnreadCount');
    if (unreadCountEl) {
      unreadCountEl.textContent = unreadChatsCount > 0 ? String(unreadChatsCount) : '';
    }

    const fragment = document.createDocumentFragment();
    for (const chat of filtered) {
      const displayName = chat.name || chat.id;
      const isGroupChat = chat.isGroup || chat.id.endsWith('@g.us');
      const item = document.createElement('div');
      item.className = `chat-item ${chat.id === state.activeJid ? 'active' : ''} ${chat.unreadCount > 0 ? 'has-unread' : ''}`;
      if (chat.id.endsWith('@newsletter')) {
        bindStickerContextMenu(item, [{
          label: 'Berhenti mengikuti',
          action: () => unfollowChannel(chat.id, displayName),
        }]);
      }
      item.dataset.chatId = chat.id;

      const avatar = document.createElement('div');
      avatar.className = 'avatar avatar-lg';
      avatar.style.background = avatarColor(chat.id);
      avatar.textContent = isGroupChat ? '' : initials(displayName);
      if (isGroupChat) showGroupAvatarFallback(avatar, chat.id);

      const body = document.createElement('div');
      body.className = 'chat-item-body';
      const top = document.createElement('div');
      top.className = 'chat-item-top';
      const nameEl = document.createElement('div');
      nameEl.className = 'chat-item-name';
      nameEl.textContent = displayName;
      const timeEl = document.createElement('div');
      timeEl.className = 'chat-item-time';
      timeEl.textContent = formatTime(chat.lastMessageTime);
      top.append(nameEl, timeEl);

      const bottom = document.createElement('div');
      bottom.className = 'chat-item-bottom';
      const preview = document.createElement('div');
      preview.className = 'chat-item-preview';
      preview.textContent = chatPreviewText(chat);
      bottom.appendChild(preview);

      const metaIcons = document.createElement('div');
      metaIcons.className = 'chat-item-meta';
      const isMuted = chat.muteUntil === -1
        || (chat.muteUntil && chat.muteUntil > Date.now());
      if (isMuted) {
        const muteIcon = document.createElement('span');
        muteIcon.className = 'chat-meta-ico';
        muteIcon.title = 'Notifikasi disenyapkan';
        muteIcon.innerHTML = '<svg class="ico-xs" viewBox="0 0 24 24" aria-hidden="true"><path d="M13.73 21a2 2 0 0 1-3.46 0"/><path d="M18.63 13A17.89 17.89 0 0 1 18 8"/><path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
        metaIcons.appendChild(muteIcon);
      }
      if (chat.pinned) {
        const pinIcon = document.createElement('span');
        pinIcon.className = 'chat-meta-ico';
        pinIcon.title = 'Chat disematkan';
        pinIcon.innerHTML = '<svg class="ico-xs" viewBox="0 0 24 24" aria-hidden="true"><line x1="12" y1="17" x2="12" y2="22"/><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z"/></svg>';
        metaIcons.appendChild(pinIcon);
      }
      if (chat.favorite) {
        const favoriteIcon = document.createElement('span');
        favoriteIcon.className = 'chat-meta-ico fav';
        favoriteIcon.title = 'Favorit';
        favoriteIcon.innerHTML = '<svg class="ico-xs" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>';
        metaIcons.appendChild(favoriteIcon);
      }
      if (chat.unreadCount > 0) {
        const badge = document.createElement('span');
        badge.className = 'unread-badge';
        badge.textContent = String(chat.unreadCount);
        metaIcons.appendChild(badge);
      }
      if (state.activeTab !== 'channels') {
        const menuButton = document.createElement('button');
        menuButton.className = 'chat-item-chevron';
        menuButton.title = 'Menu Chat';
        menuButton.setAttribute('aria-label', 'Menu Chat');
        menuButton.innerHTML = '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>';
        menuButton.onclick = (event) => {
          event.stopPropagation();
          const rect = menuButton.getBoundingClientRect();
          openChatContextMenu(chat, rect.right, rect.bottom + 4, item);
        };
        metaIcons.appendChild(menuButton);
      }

      bottom.appendChild(metaIcons);
      body.append(top, bottom);
      item.append(avatar, body);
      item.onclick = () => selectChat(chat.id);
      if (state.activeTab !== 'channels') {
        item.oncontextmenu = (event) => {
          event.preventDefault();
          if (chat.id.endsWith('@newsletter')) openChatContextMenu(chat, event.clientX, event.clientY, item);
          else openGroupMenu(chat, event.clientX, event.clientY);
        };
      }
      fragment.appendChild(item);
    }

    list.appendChild(fragment);
    list.querySelectorAll('.chat-item').forEach((item) => {
      applyAvatarImage(item.querySelector('.avatar'), item.dataset.chatId);
    });
    if (accountListScroll.has(state.activeAccountId)) {
      list.scrollTop = accountListScroll.get(state.activeAccountId);
      accountListScroll.delete(state.activeAccountId);
    }
  }
  function updateChatListItem(chat) {
    if (!chat || !['chats', 'archived'].includes(state.activeTab)) return;
    const list = $('chatList');
    const item = Array.from(list.children).find((node) => node.dataset.chatId === chat.id);
    const unreadCountEl = $('filterUnreadCount');
    if (unreadCountEl) {
      const count = state.chats.filter((entry) => !entry.archived && (entry.unreadCount || 0) > 0).length;
      unreadCountEl.textContent = count > 0 ? String(count) : '';
    }
    const visible = state.activeTab === 'archived'
      ? !!chat.archived
      : !chat.archived && (state.chatFilter !== 'unread' || (chat.unreadCount || 0) > 0)
        && (state.chatFilter !== 'favorites' || !!chat.favorite)
        && (state.chatFilter !== 'groups' || chat.isGroup || chat.id.endsWith('@g.us'));
    if (!visible) {
      item?.remove();
      return;
    }
    if (!item) {
      renderListColumn();
      return;
    }
    item.querySelector('.chat-item-name').textContent = chat.name || chat.id;
    item.querySelector('.chat-item-time').textContent = formatTime(chat.lastMessageTime);
    item.querySelector('.chat-item-preview').textContent = chatPreviewText(chat);
    item.classList.toggle('has-unread', (chat.unreadCount || 0) > 0);
    const meta = item.querySelector('.chat-item-meta');
    let badge = meta.querySelector('.unread-badge');
    if (chat.unreadCount > 0) {
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'unread-badge';
        meta.appendChild(badge);
      }
      badge.textContent = String(chat.unreadCount);
    } else {
      badge?.remove();
    }
    list.prepend(item);
  }


  async function selectChat(jid, fallbackName = null) {
    if (!jid || !state.activeAccountId) return;
    const accountId = state.activeAccountId;
    const previousJid = state.activeJid;
    if (previousJid && previousJid !== jid) {
      accountMessageCache.set(`${accountId}::${previousJid}`, {
        messages: state.messages,
        hasMore: state.hasMore,
      });
    }

    const token = (++chatSelectionToken);
    closeChatFind();
    resetMentions();
    exitSelectMode();
    applyChatTheme(jid);
    state.activeJid = jid;
    accountActiveChats.set(accountId, jid);
    clearComposerContext();
    clearStagedMedia();
    renderListColumn();
    $('emptyChatState').classList.add('hidden');
    $('activeChatContainer').classList.remove('hidden');

    const chat = state.chats.find((c) => c.id === jid) || state.channels.find((c) => c.id === jid);
    const cleanJidLabel = jid.endsWith('@s.whatsapp.net')
      ? formatPhonePretty(jid.split('@')[0])
      : jid.replace(/@(g\.us|lid|newsletter)$/, '');
    const displayName = chat?.name || fallbackName || cleanJidLabel;
    const isGroup = jid.endsWith('@g.us');
    const isChannel = jid.endsWith('@newsletter');

    $('chatHeaderName').textContent = displayName;
    $('chatHeaderAvatar').textContent = initials(displayName);
    $('chatHeaderAvatar').style.background = avatarColor(jid);
    applyAvatarImage($('chatHeaderAvatar'), jid);
    $('chatHeaderSub').textContent = state.presenceMap[jid] || (isGroup ? 'Grup' : isChannel ? 'Saluran' : '');
    $('chatHeaderSub').classList.toggle('is-typing', /sedang mengetik/.test(state.presenceMap[jid] || ''));
    $('btnGroupInfo').classList.toggle('hidden', !isGroup);
    $('btnContactInfo').classList.toggle('hidden', isGroup || isChannel);
    $('btnRenameContact').classList.toggle('hidden', isGroup || isChannel);
    $('btnArchiveChat').classList.toggle('hidden', isChannel);
    $('btnUnfollowChannel').classList.toggle('hidden', !isChannel);
    $('btnArchiveChat').classList.toggle('active', !!chat?.archived);
    $('btnArchiveChat').title = chat?.archived ? 'Keluarkan dari Arsip' : 'Arsipkan Chat';
    $('btnArchiveChat').setAttribute('aria-label', $('btnArchiveChat').title);
    $('composerBar').classList.toggle('hidden', isChannel);

    const cached = accountMessageCache.get(`${accountId}::${jid}`);
    state.messages = cached?.messages || [];
    state.hasMore = !!cached?.hasMore;
    renderMessages(true);

    try {
      const data = await api(`/api/messages/${encodeURIComponent(jid)}?limit=60`, {
        headers: { 'X-Account-Id': accountId },
      });
      if (token !== chatSelectionToken || accountId !== state.activeAccountId || jid !== state.activeJid) return;
      state.messages = data.messages || [];
      state.hasMore = !!data.hasMore;
      accountMessageCache.set(`${accountId}::${jid}`, {
        messages: state.messages,
        hasMore: state.hasMore,
      });
      renderMessages(true);
      await api('/api/read', { method: 'POST', body: { jid } });
    } catch (err) {
      if (token === chatSelectionToken && accountId === state.activeAccountId) {
        showToast(err.message);
      }
    }
  }

  async function loadOlderMessages() {
    if (!state.activeJid || !state.messages.length || !state.activeAccountId) return;
    const accountId = state.activeAccountId;
    const jid = state.activeJid;
    const token = chatSelectionToken;
    const oldest = state.messages[0].timestamp;
    try {
      const data = await api(
        `/api/messages/${encodeURIComponent(jid)}?limit=60&before=${oldest}`,
        { headers: { 'X-Account-Id': accountId } },
      );
      if (token !== chatSelectionToken || accountId !== state.activeAccountId || jid !== state.activeJid) return;
      state.messages = [...(data.messages || []), ...state.messages];
      state.hasMore = !!data.hasMore;
      accountMessageCache.set(`${accountId}::${jid}`, {
        messages: state.messages,
        hasMore: state.hasMore,
      });
      renderMessages(false);
    } catch {}
  }


  function isSameGroupSender(message, previous) {
    if (!message || !previous || message.fromMe || previous.fromMe) return false;
    if (!message.jid?.endsWith('@g.us') || message.jid !== previous.jid) return false;
    if (previous.type === 'system') return false;
    const sender = message.participant || message.senderName || message.pushName;
    const previousSender = previous.participant || previous.senderName ||
      previous.pushName;
    return !!sender && sender === previousSender;
  }

  // Elemen pesan disimpan di memori; dibangun ulang hanya bila isinya berubah.
  const messageRowCache = new Map();
  const MESSAGE_ROW_CACHE_MAX = 2000;

  function getMessageRow(m, showSender, starred = getStarredSet()) {
    const key = `${state.activeAccountId}::${m.jid}::${m.id}`;
    const signature = `${showSender ? 1 : 0}${starred.has(m.id) ? 1 : 0}${JSON.stringify(m)}`;
    let entry = messageRowCache.get(key);
    if (!entry || entry.signature !== signature) {
      entry = { signature, row: buildMessageEl(m, showSender) };
    }
    messageRowCache.delete(key);
    messageRowCache.set(key, entry);
    while (messageRowCache.size > MESSAGE_ROW_CACHE_MAX) {
      messageRowCache.delete(messageRowCache.keys().next().value);
    }
    return entry.row;
  }

  function renderMessages(scrollBottom = false) {
    $('btnLoadOlder').classList.toggle('hidden', !state.hasMore);
    const list = $('messagesList');
    const starred = getStarredSet();
    const rows = state.messages.map((message, i) => getMessageRow(
      message, !isSameGroupSender(message, i > 0 ? state.messages[i - 1] : null), starred
    ));
    const unchanged = rows.length === list.children.length
      && rows.every((row, i) => list.children[i] === row);
    if (!unchanged) list.replaceChildren(...rows);
    if (scrollBottom) {
      const container = $('messagesContainer');
      container.scrollTop = container.scrollHeight;
    }
  }

  // === Cari & ekspor chat ===
  let chatFindMessages = [];
  let chatFindToken = 0;

  async function fetchAllMessages(jid) {
    const data = await api(`/api/messages/${encodeURIComponent(jid)}?all=1`, {
      headers: { 'X-Account-Id': state.activeAccountId },
    });
    return data.messages || [];
  }

  function messageSenderLabel(m, chatName) {
    if (m.fromMe) return 'Anda';
    return m.senderName || m.pushName || chatName;
  }

  function messageBodyText(m) {
    const text = m.text || '';
    const caption = m.caption && m.caption !== text ? m.caption : '';
    return [text, caption].filter(Boolean).join(' ') || '[Media]';
  }

  function closeChatFind() {
    chatFindToken += 1;
    chatFindMessages = [];
    $('chatFindBar').classList.add('hidden');
    $('chatFindInput').value = '';
    $('chatFindCount').textContent = '';
    $('chatFindResults').replaceChildren();
  }

  async function openChatFind() {
    const jid = state.activeJid;
    if (!jid) return;
    $('chatFindBar').classList.remove('hidden');
    $('chatFindInput').focus();
    const token = (++chatFindToken);
    try {
      const messages = await fetchAllMessages(jid);
      if (token !== chatFindToken) return;
      chatFindMessages = messages;
      runChatFind();
    } catch (err) { showToast(err.message); }
  }

  function runChatFind() {
    const q = $('chatFindInput').value.trim().toLowerCase();
    const box = $('chatFindResults');
    box.replaceChildren();
    $('chatFindCount').textContent = '';
    if (!q) return;
    const hits = chatFindMessages
      .filter((m) => m.type !== 'system' && messageBodyText(m).toLowerCase().includes(q))
      .reverse();
    $('chatFindCount').textContent = hits.length ? `${hits.length} pesan` : 'Tidak ditemukan';
    const chatName = $('chatHeaderName').textContent;
    for (const m of hits.slice(0, 100)) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'chat-find-item';
      const head = document.createElement('span');
      head.className = 'muted text-sm';
      head.textContent = `${messageSenderLabel(m, chatName)} · ${new Date(m.timestamp).toLocaleString(window.WA_LOCALE || 'id-ID')}`;
      const body = document.createElement('span');
      body.textContent = messageBodyText(m);
      item.append(head, body);
      item.onclick = () => jumpToMessage(m.id);
      box.appendChild(item);
    }
  }

  function jumpToMessage(id) {
    const find = () => $('messagesList').querySelector(`[data-msg-id="${CSS.escape(id)}"]`);
    let row = find();
    if (!row) {
      state.messages = chatFindMessages;
      state.hasMore = false;
      renderMessages(false);
      row = find();
    }
    if (!row) return;
    row.scrollIntoView({ block: 'center' });
    row.classList.add('msg-find-hit');
    setTimeout(() => row.classList.remove('msg-find-hit'), 2000);
  }

  async function exportChat(jid, name) {
    if (!jid) return;
    try {
      const messages = await fetchAllMessages(jid);
      if (!messages.length) return showToast('Belum ada pesan untuk diekspor.');
      const lines = messages.map((m) => `[${new Date(m.timestamp).toLocaleString(window.WA_LOCALE || 'id-ID')}] `
        + (m.type === 'system' ? m.text : `${messageSenderLabel(m, name)}: ${messageBodyText(m)}`));
      const safeName = String(name || 'chat').replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'chat';
      triggerDownload(new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' }), `chat-${safeName}.txt`);
      showToast(`${messages.length} pesan diekspor ke folder Unduhan`);
    } catch (err) { showToast(err.message); }
  }

  const pendingOutgoing = new Map();
  let pendingOutgoingSequence = 0;

  function appendMessageToView(message) {
    if (!message || message.jid !== state.activeJid) return;
    const list = $('messagesList');
    const existing = list.querySelector(
      `[data-msg-id="${CSS.escape(message.id)}"]`
    );
    const index = state.messages.findIndex((item) => item.id === message.id);
    const previous = index > 0 ? state.messages[index - 1] : null;
    const row = getMessageRow(message, !isSameGroupSender(message, previous));
    if (existing === row) return;
    if (existing) existing.replaceWith(row);
    else list.appendChild(row);
    const container = $('messagesContainer');
    container.scrollTop = container.scrollHeight;
  }

  function showPendingOutgoing(accountId, jid, label) {
    const id = `pending-${Date.now()}-${++pendingOutgoingSequence}`;
    const key = `${accountId}::${jid}`;
    const message = {
      id,
      jid,
      fromMe: true,
      type: 'text',
      text: label,
      timestamp: Date.now(),
      pending: true,
    };
    const row = buildMessageEl(message);
    row.classList.add('msg-pending');
    const entry = { id, key, accountId, jid, row };
    if (accountId === state.activeAccountId && jid === state.activeJid) {
      $('messagesList').appendChild(row);
      const container = $('messagesContainer');
      container.scrollTop = container.scrollHeight;
    }
    const queue = pendingOutgoing.get(key) || [];
    queue.push(entry);
    pendingOutgoing.set(key, queue);
    return entry;
  }

  function removePendingOutgoing(entry) {
    if (!entry) return;
    entry.row.remove();
    const queue = pendingOutgoing.get(entry.key) || [];
    const index = queue.findIndex((item) => item.id === entry.id);
    if (index !== -1) queue.splice(index, 1);
    if (queue.length) pendingOutgoing.set(entry.key, queue);
    else pendingOutgoing.delete(entry.key);
  }

  function consumePendingOutgoing(accountId, jid) {
    const key = `${accountId}::${jid}`;
    const queue = pendingOutgoing.get(key);
    if (!queue?.length) return;
    removePendingOutgoing(queue[0]);
  }

  function settlePendingOutgoing(entry, message) {
    removePendingOutgoing(entry);
    if (!message || entry.accountId !== state.activeAccountId || entry.jid !== state.activeJid) return;
    const index = state.messages.findIndex((item) => item.id === message.id);
    if (index === -1) state.messages.push(message);
    else state.messages[index] = message;
    accountMessageCache.set(`${entry.accountId}::${entry.jid}`, {
      messages: state.messages,
      hasMore: state.hasMore,
    });
    appendMessageToView(message);
  }

  function buildMessageEl(m, showSender = true) {
    if (m.type === 'system') {
      const row = document.createElement('div');
      row.className = 'msg-row system';
      row.dataset.msgId = m.id;
      const pill = document.createElement('div');
      pill.className = 'msg-system-pill';
      pill.textContent = m.text || '';
      row.appendChild(pill);
      return row;
    }

    const row = document.createElement('div');
    row.className = `msg-row ${m.fromMe ? 'out' : 'in'}`;
    row.dataset.msgId = m.id;

    const bubble = document.createElement('div');
    bubble.className = m.type === 'sticker' && !m.deleted
      ? 'msg-bubble sticker-bubble' : 'msg-bubble';

    if (!m.fromMe && m.jid.endsWith('@g.us') && showSender) {
      const sender = document.createElement('div');
      sender.className = 'msg-sender';
      const sName = m.senderName || m.pushName ||
        (m.participant || '').split('@')[0] || 'Anggota';
      sender.style.color = senderColor(m.participant || sName);

      if (m.participant) {
        const senderAvatar = document.createElement('span');
        senderAvatar.className = 'avatar msg-sender-avatar';
        senderAvatar.textContent = initials(sName);
        senderAvatar.style.background = avatarColor(m.participant);
        applyAvatarImage(senderAvatar, m.participant);
        sender.appendChild(senderAvatar);
        sender.style.cursor = 'pointer';
        sender.title = 'Klik untuk lihat Info Kontak';
        sender.onclick = () => openContactModal(m.participant, m.senderName);
      }

      const senderName = document.createElement('span');
      senderName.className = 'msg-sender-name';
      senderName.textContent = sName;
      sender.appendChild(senderName);
      bubble.appendChild(sender);
    }

    if (m.quoted) {
      const q = document.createElement('div');
      q.className = 'msg-quoted';
      const qSenderName = m.quoted.senderName || 'Pesan dikutip';
      const qColor = qSenderName === 'Anda' ? 'var(--accent)' : senderColor(m.quoted.participant || qSenderName);
      q.style.setProperty('--quote-color', qColor);
      q.title = 'Klik untuk menuju pesan asli';

      const qSender = document.createElement('div');
      qSender.className = 'msg-quoted-sender';
      qSender.textContent = qSenderName;

      const qText = document.createElement('div');
      qText.className = 'msg-quoted-text';
      qText.textContent = m.quoted.text || '[Media]';

      q.append(qSender, qText);
      if (m.quoted.id) {
        q.onclick = (e) => {
          e.stopPropagation();
          const target = $('messagesList').querySelector(`[data-msg-id="${CSS.escape(m.quoted.id)}"]`);
          if (target) {
            target.scrollIntoView({ behavior: 'smooth', block: 'center' });
            target.classList.add('msg-flash');
            setTimeout(() => target.classList.remove('msg-flash'), 1200);
          } else {
            showToast('Pesan asli belum dimuat di layar.');
          }
        };
      }
      bubble.appendChild(q);
    }

    if (m.deleted) {
      const del = document.createElement('div');
      del.className = 'msg-view-once';
      del.textContent = m.text;
      bubble.appendChild(del);
    } else if (m.type === 'view_once' || (m.viewOnce && !m.hasMedia)) {
      const vo = document.createElement('div');
      vo.className = 'msg-view-once btn-ico-row';
      vo.innerHTML = `${SVG.lock}<span></span>`;
      vo.querySelector('span').textContent = m.text;
      bubble.appendChild(vo);
    } else {
      if (m.isGroupStatus || m.type === 'group_status_mention') {
        const badge = document.createElement('div');
        badge.className = 'vo-badge';
        badge.textContent = m.type === 'group_status_mention'
          ? 'STATUS GRUP DISEBUT' : 'STATUS GRUP';
        bubble.appendChild(badge);
      }

      if (m.viewOnce) {
        const badge = document.createElement('div');
        badge.className = 'vo-badge';
        badge.innerHTML = '<span class="vo-dot">1</span><span>Sekali Lihat</span>';
        bubble.appendChild(badge);
      }

      if (m.hasMedia) {
        const mediaBox = document.createElement('div');
        mediaBox.className = 'media-box';
        const btnLoad = document.createElement('button');
        btnLoad.className = m.viewOnce ? 'btn btn-primary btn-sm btn-ico-row' : 'btn btn-ghost btn-sm btn-ico-row';
        const iconByType = { image: SVG.image, video: SVG.video, sticker: SVG.sticker, audio: SVG.mic, document: SVG.file };
        const labelByType = {
          image: m.viewOnce ? 'Buka Foto 1x Lihat' : 'Muat Foto',
          video: m.viewOnce ? 'Buka Video 1x Lihat' : 'Muat Video',
          sticker: m.hasAudio ? 'Muat Audio Stiker' : m.isAnimated ? 'Muat Stiker Animasi' : 'Muat Stiker',
          audio: m.viewOnce
            ? (m.ptt ? 'Putar Voice Note 1x Lihat' : 'Putar Audio 1x Lihat')
            : (m.ptt ? 'Putar Voice Note' : 'Putar Audio'),
          document: m.viewOnce ? `Buka ${m.fileName || 'Dokumen'} 1x Lihat` : `Unduh ${m.fileName || 'Dokumen'}`,
        };
        btnLoad.innerHTML = `${iconByType[m.type] || SVG.file}<span></span>`;
        btnLoad.querySelector('span').textContent = labelByType[m.type] || 'Muat Media';
        btnLoad.onclick = () => loadMediaIntoBox(m, mediaBox, btnLoad);

        if (m.type === 'document' && !m.viewOnce) {
          btnLoad.className = 'media-file';
          btnLoad.innerHTML = SVG.file + '<span class="media-file-name"></span>'
            + DOWNLOAD_ICON;
          btnLoad.querySelector('.media-file-name').textContent = m.fileName || 'Dokumen';
          btnLoad.onclick = () => saveMediaDirect(m, btnLoad);
        }

        if (m.viewOnce) {
          const actRow = document.createElement('div');
          actRow.className = 'media-actions';
          actRow.appendChild(btnLoad);

          const btnQuickSave = document.createElement('button');
          btnQuickSave.className = 'btn btn-ghost btn-sm';
          btnQuickSave.textContent = 'Simpan';
          btnQuickSave.onclick = () => saveMediaDirect(m, btnQuickSave);
          actRow.appendChild(btnQuickSave);

          mediaBox.appendChild(actRow);
        } else {
          mediaBox.appendChild(btnLoad);
        }
        bubble.appendChild(mediaBox);

        // Auto-render regular media & stickers; view-once waits for explicit open click
        if (!m.viewOnce && (m.type === 'sticker' || ['image', 'video', 'audio'].includes(m.type))) {
          const preview = () => loadMediaIntoBox(m, mediaBox, btnLoad, true);
          if (mediaPreviewObserver) {
            mediaPreviewTasks.set(mediaBox, preview);
            mediaPreviewObserver.observe(mediaBox);
          } else {
            preview();
          }
        }
      }

      if (m.location && Number.isFinite(m.location.latitude) &&
        Number.isFinite(m.location.longitude)) {
        const card = document.createElement('div');
        card.className = 'msg-rich-card';
        const title = document.createElement('strong');
        title.textContent = m.location.isLive ? 'Lokasi langsung' : 'Lokasi';
        const detail = document.createElement('div');
        detail.textContent = m.location.name || m.location.address ||
          `${m.location.latitude}, ${m.location.longitude}`;
        const link = document.createElement('a');
        link.href = `https://www.google.com/maps?q=${m.location.latitude},${m.location.longitude}`;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = 'Buka di Maps';
        card.append(title, detail, link);
        bubble.appendChild(card);
        if (m.location.caption) {
          const caption = document.createElement('div');
          caption.className = 'msg-text';
          setMessageText(caption, m.location.caption, m.mentions);
          bubble.appendChild(caption);
        }
      }

      if (m.contacts?.length) {
        const card = document.createElement('div');
        card.className = 'msg-rich-card';
        for (const contact of m.contacts) {
          const item = document.createElement('div');
          item.className = 'msg-contact-item';
          const name = document.createElement('strong');
          name.textContent = contact.name;
          item.appendChild(name);
          const phoneLine = contact.vcard.split(String.fromCharCode(10))
            .find((line) => line.startsWith('TEL'));
          const phone = phoneLine
            ? phoneLine.slice(phoneLine.indexOf(':') + 1).trim() : '';
          if (phone) {
            const number = document.createElement('div');
            number.textContent = phone;
            item.appendChild(number);
          }
          card.appendChild(item);
        }
        bubble.appendChild(card);
      }

      const legacyGroupMention = m.type === 'unknown' &&
        String(m.text || '').includes('groupStatusMentionMessage');
      const legacySecretAddon = m.type === 'encrypted_addon' ||
        (m.type === 'unknown' &&
          String(m.text || '').includes('secretEncryptedMessage'));

      if (m.type === 'group_status_mention' || legacyGroupMention) {
        const card = document.createElement('div');
        card.className = 'msg-notice-card status-mention-card';
        const icon = document.createElement('div');
        icon.className = 'msg-notice-icon';
        icon.textContent = 'S';
        const content = document.createElement('div');
        content.className = 'msg-notice-content';
        const title = document.createElement('strong');
        title.textContent = 'Status grup';
        const detail = document.createElement('span');
        detail.textContent = 'Grup ini disebut dalam Status WhatsApp';
        content.append(title, detail);
        card.append(icon, content);
        bubble.appendChild(card);
      } else if (legacySecretAddon) {
        const card = document.createElement('div');
        card.className = 'msg-notice-card encrypted-notice-card';
        const icon = document.createElement('div');
        icon.className = 'msg-notice-icon';
        icon.textContent = 'E';
        const content = document.createElement('div');
        content.className = 'msg-notice-content';
        const title = document.createElement('strong');
        title.textContent = 'Pembaruan pesan';
        const detail = document.createElement('span');
        detail.textContent = 'Konten terenkripsi dari WhatsApp';
        content.append(title, detail);
        card.append(icon, content);
        bubble.appendChild(card);
      }

      if (m.event) {
        const card = document.createElement('div');
        card.className = 'msg-rich-card';
        const name = document.createElement('strong');
        name.textContent = m.event.name;
        card.appendChild(name);
        if (m.event.description) {
          const desc = document.createElement('div');
          desc.textContent = m.event.description;
          card.appendChild(desc);
        }
        if (m.event.startTime) {
          const time = document.createElement('div');
          time.textContent = new Date(m.event.startTime * 1000).toLocaleString();
          card.appendChild(time);
        }
        if (m.event.location) {
          const place = document.createElement('div');
          place.textContent = m.event.location;
          card.appendChild(place);
        }
        bubble.appendChild(card);
      }

      if (m.type === 'poll' || m.type === 'poll_result') {
        const title = document.createElement('div');
        title.className = 'btn-ico-row';
        title.style.fontWeight = '600';
        title.innerHTML = `${SVG.poll}<span></span>`;
        title.querySelector('span').textContent = m.poll?.name || m.text;
        bubble.appendChild(title);
        const card = document.createElement('div');
        card.className = 'poll-card';
        for (const opt of m.poll?.options || []) {
          const o = document.createElement('div');
          o.className = 'poll-opt';
          o.textContent = opt.votes > 0
            ? `${opt.name} \u00B7 ${opt.votes} suara` : opt.name;
          card.appendChild(o);
        }
        bubble.appendChild(card);
      } else if (
        m.type !== 'group_status_mention' &&
        m.type !== 'encrypted_addon' &&
        !legacyGroupMention &&
        !legacySecretAddon &&
        (m.type === 'text' || m.caption || (!m.hasMedia && m.text &&
          !m.location && !m.contacts?.length && !m.event))
      ) {
        const txt = document.createElement('div');
        txt.className = 'msg-text';
        const content = m.hasMedia ? m.caption : m.text;
        setMessageText(txt, content, m.mentions);
        const preview = buildLinkPreview(m, content);
        if (preview) bubble.appendChild(preview);
        bubble.appendChild(txt);
      }
    }

    const historyItems = [];
    if (m.deletedSnapshot?.text) {
      historyItems.push(['Sebelum dihapus', m.deletedSnapshot.text]);
    }
    for (const revision of m.revisionHistory || []) {
      if (revision.text) historyItems.push(['Versi sebelumnya', revision.text]);
    }
    if (historyItems.length) {
      const details = document.createElement('details');
      details.className = 'msg-history';
      const summary = document.createElement('summary');
      summary.textContent = `Riwayat pesan \u00B7 ${historyItems.length}`;
      details.appendChild(summary);
      for (const [label, value] of historyItems) {
        const item = document.createElement('div');
        const heading = document.createElement('strong');
        const content = document.createElement('p');
        heading.textContent = label;
        content.textContent = value;
        item.append(heading, content);
        details.appendChild(item);
      }
      bubble.appendChild(details);
    }
    const meta = document.createElement('div');
    meta.className = 'msg-meta';
    meta.textContent = m.pending ? 'Mengirim\u2026' : (m.edited ? 'diedit \u00B7 ' : '') + formatTime(m.timestamp);
    if (m.fromMe && !m.deleted && !m.pending) {
      const chk = document.createElement('span');
      chk.className = 'msg-check';
      chk.textContent = '\u2713';
      meta.appendChild(chk);
    }
    bubble.appendChild(meta);
    row.appendChild(bubble);

    const rxEntries = Object.values(m.reactions || {}).filter(Boolean);
    if (rxEntries.length) {
      const rxWrap = document.createElement('div');
      rxWrap.className = 'msg-reactions';
      const counts = {};
      for (const e of rxEntries) counts[e] = (counts[e] || 0) + 1;
      for (const [emoji, cnt] of Object.entries(counts)) {
        const chip = document.createElement('span');
        chip.className = 'reaction-chip';
        chip.textContent = cnt > 1 ? `${emoji} ${cnt}` : emoji;
        rxWrap.appendChild(chip);
      }
      row.appendChild(rxWrap);
    }

    if (!m.deleted && !m.jid.endsWith('@newsletter')) {
      const chev = document.createElement('button');
      chev.className = 'msg-chevron';
      chev.title = 'Menu Pesan';
      chev.innerHTML = '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>';
      chev.onclick = (e) => {
        e.stopPropagation();
        const r = chev.getBoundingClientRect();
        openMsgContextMenu(m, r.right, r.bottom + 4);
      };
      bubble.appendChild(chev);

      bubble.oncontextmenu = (e) => {
        e.preventDefault();
        openMsgContextMenu(m, e.clientX, e.clientY);
      };
    }

    return row;
  }

  function mediaDownloadName(m, blobType) {
    const mime = String(blobType || m.mimetype || '').split(';')[0].trim().toLowerCase();
    const extMap = {
      'image/jpeg': 'jpg',
      'image/jpg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
      'image/gif': 'gif',
      'video/mp4': 'mp4',
      'video/webm': 'webm',
      'video/quicktime': 'mov',
      'audio/ogg': 'ogg',
      'audio/mpeg': 'mp3',
      'audio/mp4': 'm4a',
      'audio/aac': 'aac',
      'audio/wav': 'wav',
      'application/pdf': 'pdf',
    };
    const prefix = m.viewOnce ? 'sekali-lihat-' : '';
    if (m.type === 'document' && m.fileName) return `${prefix}${m.fileName}`;
    if (m.type === 'image') return `${prefix}foto-${m.id}.${extMap[mime] || 'jpg'}`;
    if (m.type === 'video') return `${prefix}video-${m.id}.${extMap[mime] || 'mp4'}`;
    if (m.type === 'audio') return `${prefix}${m.ptt ? 'vn' : 'audio'}-${m.id}.${extMap[mime] || 'ogg'}`;
    return `${prefix}media-${m.id}${extMap[mime] ? `.${extMap[mime]}` : ''}`;
  }

  const DOWNLOAD_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true">'
    + '<path d="M12 4v11m-5-4 5 5 5-5M5 20h14"/></svg>';
  const CLOSE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true">'
    + '<path d="M6 6l12 12M18 6 6 18"/></svg>';

  function createSaveLink(url, fileName) {
    const link = document.createElement('a');
    link.className = 'media-save';
    link.href = url;
    link.download = fileName;
    link.title = 'Unduh';
    link.setAttribute('aria-label', 'Unduh');
    link.innerHTML = DOWNLOAD_ICON;
    return link;
  }

  function openMediaViewer(url, fileName) {
    const opener = document.activeElement;
    const viewer = document.createElement('div');
    viewer.className = 'media-viewer';
    viewer.setAttribute('role', 'dialog');
    viewer.setAttribute('aria-modal', 'true');
    viewer.setAttribute('aria-label', 'Pratinjau foto');
    const image = document.createElement('img');
    image.src = url;
    image.alt = 'Foto';
    const bar = document.createElement('div');
    bar.className = 'media-viewer-bar';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'media-save';
    close.setAttribute('aria-label', 'Tutup');
    close.innerHTML = CLOSE_ICON;
    const onKey = (event) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      dismiss();
    };
    function dismiss() {
      document.removeEventListener('keydown', onKey, true);
      viewer.remove();
      opener?.focus?.();
    }
    close.onclick = dismiss;
    viewer.onclick = (event) => {
      if (event.target === viewer) dismiss();
    };
    document.addEventListener('keydown', onKey, true);
    bar.append(createSaveLink(url, fileName), close);
    viewer.append(image, bar);
    document.body.appendChild(viewer);
    close.focus();
  }

  async function saveMediaDirect(m, btn) {
    const plain = !btn.firstElementChild;
    const prevText = plain ? btn.textContent : null;
    btn.disabled = true;
    btn.classList.add('is-busy');
    if (plain) btn.textContent = 'Menyimpan...';
    const url = `/api/media/${encodeURIComponent(m.jid)}/${encodeURIComponent(m.id)}?accountId=${encodeURIComponent(state.activeAccountId)}&download=1`;
    try {
      const res = await requestFetch(url);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Gagal mengunduh media');
      }
      const blob = await res.blob();
      triggerDownload(blob, mediaDownloadName(m, blob.type));
      showToast('Media berhasil disimpan');
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
      btn.classList.remove('is-busy');
      if (plain) btn.textContent = prevText;
    }
  }

  async function loadMediaIntoBox(m, box, btn, silentFail = false) {
    btn.disabled = true;
    btn.textContent = 'Memuat...';
    const url = `/api/media/${encodeURIComponent(m.jid)}/${encodeURIComponent(m.id)}?accountId=${encodeURIComponent(state.activeAccountId)}`;

    try {
      const res = await requestFetch(url);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Gagal mengunduh media');
      }
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      const saveFileName = mediaDownloadName(m, blob.type);
      box.innerHTML = '';

      if (m.type === 'image') {
        const frame = document.createElement('div');
        frame.className = 'media-frame';
        const img = document.createElement('img');
        img.src = objUrl;
        img.alt = 'Foto';
        img.className = 'msg-img';
        img.tabIndex = 0;
        img.onclick = () => openMediaViewer(objUrl, saveFileName);
        img.onkeydown = (event) => {
          if (event.key === 'Enter') openMediaViewer(objUrl, saveFileName);
        };
        frame.append(img, createSaveLink(objUrl, saveFileName));
        box.appendChild(frame);
      } else if (m.type === 'sticker') {
        const stage = document.createElement('div');
        stage.className = 'sticker-stage';

        const img = document.createElement('img');
        img.src = objUrl;
        img.className = 'msg-sticker';
        img.title = 'Klik untuk lihat info pack & ekspor stiker';
        img.onclick = () => openStickerInfo(m, blob, objUrl);
        stage.appendChild(img);

        if (m.hasAudio) {
          const audioBtn = document.createElement('button');
          audioBtn.className = 'sticker-audio-badge';
          audioBtn.title = 'Putar Audio Stiker';
          audioBtn.setAttribute('aria-label', 'Putar Audio Stiker');
          audioBtn.innerHTML = '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';
          let audioEl = null;
          audioBtn.onclick = async (e) => {
            e.stopPropagation();
            if (audioEl) {
              if (!audioEl.paused) {
                audioEl.pause();
                audioEl.currentTime = 0;
                audioBtn.classList.remove('playing');
              } else {
                audioEl.play().catch(() => {});
                audioBtn.classList.add('playing');
              }
              return;
            }
            audioBtn.disabled = true;
            try {
              const aUrl = `/api/sticker-audio/${encodeURIComponent(m.jid)}/${encodeURIComponent(m.id)}?accountId=${encodeURIComponent(state.activeAccountId)}`;
              const aRes = await requestFetch(aUrl);
              if (!aRes.ok) throw new Error('Audio stiker tidak tersedia');
              const aBlob = await aRes.blob();
              audioEl = new Audio(URL.createObjectURL(aBlob));
              audioEl.onended = () => audioBtn.classList.remove('playing');
              audioEl.onpause = () => audioBtn.classList.remove('playing');
              audioEl.onplay = () => audioBtn.classList.add('playing');
              await audioEl.play();
            } catch (err) {
              showToast(err.message);
            } finally {
              audioBtn.disabled = false;
            }
          };
          stage.appendChild(audioBtn);
        }

        box.appendChild(stage);
      } else if (m.type === 'video') {
        const frame = document.createElement('div');
        frame.className = 'media-frame';
        const v = document.createElement('video');
        v.src = objUrl;
        v.controls = true;
        v.playsInline = true;
        frame.append(v, createSaveLink(objUrl, saveFileName));
        box.appendChild(frame);
      } else if (m.type === 'audio') {
        const audioHead = document.createElement('div');
        audioHead.className = 'audio-preview-head ' + (m.ptt ? 'voice-note' : 'audio-file');
        const audioTitle = document.createElement('strong');
        audioTitle.textContent = m.ptt ? 'Voice note' : 'Audio file';
        const audioMeta = document.createElement('span');
        const seconds = Number(m.duration || 0);
        audioMeta.textContent = seconds
          ? Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
          : (m.ptt ? 'Pesan suara' : 'File audio');
        audioHead.append(audioTitle, audioMeta);
        box.appendChild(audioHead);
        const a = document.createElement('audio');
        a.src = objUrl;
        a.controls = true;
        a.preload = 'metadata';
        a.className = m.ptt ? 'voice-note-player' : 'audio-file-player';
        const row = document.createElement('div');
        row.className = 'media-audio-row';
        row.append(a, createSaveLink(objUrl, saveFileName));
        box.appendChild(row);
      } else {
        const dl = document.createElement('a');
        dl.href = objUrl;
        dl.download = saveFileName;
        dl.className = 'btn btn-primary btn-sm';
        dl.textContent = `Simpan ${m.fileName || 'Dokumen'}`;
        box.appendChild(dl);
      }
    } catch (err) {
      btn.disabled = false;
      btn.textContent = 'Gagal - Coba lagi';
      if (!silentFail) showToast(err.message);
    }
  }

  function triggerDownload(blob, filename) {
    const u = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = u;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(u), 3000);
  }

  async function exportStickerAsPng(webpBlob, filename) {
    try {
      const bmp = await createImageBitmap(webpBlob);
      const canvas = document.createElement('canvas');
      canvas.width = bmp.width || 512;
      canvas.height = bmp.height || 512;
      canvas.getContext('2d').drawImage(bmp, 0, 0);
      canvas.toBlob((pngBlob) => {
        if (pngBlob) {
          triggerDownload(pngBlob, filename);
          showToast('Stiker disimpan sebagai PNG');
        }
      }, 'image/png');
    } catch {
      showToast('Gagal konversi stiker ke PNG');
    }
  }

  async function exportAnimatedStickerAsVideo(webpBlob, filename, btn) {
    if (typeof ImageDecoder === 'undefined' || typeof MediaRecorder === 'undefined') {
      triggerDownload(webpBlob, filename.replace(/\.webm$/, '.webp'));
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Mengonversi...';
    try {
      const ab = await webpBlob.arrayBuffer();
      const decoder = new ImageDecoder({ data: ab, type: 'image/webp' });
      await decoder.tracks.ready;
      const frameCount = decoder.tracks.selectedTrack.frameCount || 1;
      const first = await decoder.decode({ frameIndex: 0 });
      const w = first.image.displayWidth || 512;
      const h = first.image.displayHeight || 512;
      first.image.close();

      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      const stream = canvas.captureStream(30);
      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm';
      const recorder = new MediaRecorder(stream, { mimeType: mime });
      const chunks = [];
      recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
      const done = new Promise((resolve) => {
        recorder.onstop = () => resolve(new Blob(chunks, { type: 'video/webm' }));
      });
      recorder.start();
      for (let i = 0; i < frameCount; i++) {
        const { image } = await decoder.decode({ frameIndex: i });
        ctx.clearRect(0, 0, w, h);
        ctx.drawImage(image, 0, 0, w, h);
        const durMs = Math.max(33, Math.round((image.duration || 66000) / 1000));
        image.close();
        await new Promise((r) => setTimeout(r, durMs));
      }
      recorder.stop();
      triggerDownload(await done, filename);
      showToast('Stiker animasi disimpan sebagai WebM');
    } catch (err) {
      showToast('Gagal konversi video: ' + (err?.message || 'error'));
    } finally {
      btn.disabled = false;
      btn.textContent = 'Simpan Video';
    }
  }

  // === Composer Context, Media Stage & Sending ===
  function setReplyContext(m) {
    state.replyTo = m;
    state.editMsg = null;
    const who = m.fromMe ? 'Anda' : (m.senderName || m.pushName || 'Kontak');
    $('contextLabel').textContent = `Membalas ${who}`;
    $('contextText').textContent = m.text || m.caption || '[Media]';
    $('composerContext').classList.remove('hidden');
    $('msgInput').focus();
  }

  function setEditContext(m) {
    state.editMsg = m;
    state.replyTo = null;
    $('contextLabel').textContent = 'Mengedit pesan';
    $('contextText').textContent = m.text;
    $('composerContext').classList.remove('hidden');
    for (const tag of m.mentions || []) mentionPicks.set(tag.label, tag.jid);
    $('msgInput').value = m.text;
    $('msgInput').focus();
  }

  function clearComposerContext() {
    state.replyTo = null;
    state.editMsg = null;
    $('composerContext').classList.add('hidden');
  }

  function stageMediaFile(file) {
    if (!file) return;
    if (file.size > 18 * 1024 * 1024) return showToast('Ukuran file maksimal 18 MB.');
    clearStagedMedia();
    state.stagedFile = file;
    $('mediaStageName').textContent = file.name || `Screenshot-${Date.now()}.png`;
    const thumb = $('mediaStageThumb');
    if (file.type.startsWith('image/')) {
      state.stagedThumbUrl = URL.createObjectURL(file);
      thumb.src = state.stagedThumbUrl;
      thumb.classList.remove('hidden');
    } else {
      thumb.classList.add('hidden');
    }
    $('mediaStageBar').classList.remove('hidden');
    $('msgInput').focus();
  }

  function clearStagedMedia() {
    state.stagedFile = null;
    if (state.stagedThumbUrl) {
      URL.revokeObjectURL(state.stagedThumbUrl);
      state.stagedThumbUrl = null;
    }
    $('mediaStageBar').classList.add('hidden');
  }

  function openQuickReact(m, container) {
    const existing = container.querySelector('.quick-rx');
    if (existing) { existing.remove(); return; }
    const bar = document.createElement('span');
    bar.className = 'quick-rx row-gap';
    for (const emoji of ['\u{1F44D}', '\u{2764}\u{FE0F}', '\u{1F602}', '\u{1F62E}', '\u{1F622}', '\u{1F64F}']) {
      const b = document.createElement('button');
      b.className = 'msg-act-btn';
      b.textContent = emoji;
      b.onclick = async () => {
        bar.remove();
        try {
          await api('/api/react', { method: 'POST', body: { jid: m.jid, msgId: m.id, emoji } });
        } catch (err) { showToast(err.message); }
      };
      bar.appendChild(b);
    }
    container.appendChild(bar);
  }

  async function deleteMsg(m) {
    if (!confirm('Hapus pesan ini untuk semua orang?')) return;
    try {
      await api('/api/delete', { method: 'POST', body: { jid: m.jid, msgId: m.id } });
    } catch (err) { showToast(err.message); }
  }

  // === Tag anggota grup dengan @ ===
  const mentionPicks = new Map(); // label "@Nama" -> jid, untuk chat yang sedang diketik
  const mentionMembers = new Map(); // akun::grup -> { at, request }
  let mentionMatches = [];
  let mentionIndex = 0;
  let mentionStart = -1;
  let mentionToken = 0;

  function closeMentionBox() {
    mentionToken += 1;
    mentionMatches = [];
    $('mentionBox').classList.add('hidden');
    $('mentionBox').replaceChildren();
  }

  function resetMentions() {
    mentionPicks.clear();
    closeMentionBox();
  }

  function fetchMentionMembers(jid) {
    const key = `${state.activeAccountId}::${jid}`;
    const hit = mentionMembers.get(key);
    if (hit && Date.now() - hit.at < 60000) return hit.request;
    const request = api(`/api/group/${encodeURIComponent(jid)}`, {
      headers: { 'X-Account-Id': state.activeAccountId },
    }).then((data) => (data.participants || []).filter((p) => !p.isMe));
    mentionMembers.set(key, { at: Date.now(), request });
    request.catch(() => mentionMembers.delete(key));
    return request;
  }

  async function updateMentionBox() {
    const input = $('msgInput');
    const jid = state.activeJid;
    const before = input.value.slice(0, input.selectionStart);
    const found = jid?.endsWith('@g.us') ? before.match(/(^|\s)@([^@\n]{0,30})$/) : null;
    if (!found) return closeMentionBox();
    const token = (++mentionToken);
    let members;
    try { members = await fetchMentionMembers(jid); } catch { return closeMentionBox(); }
    if (token !== mentionToken || jid !== state.activeJid) return;
    const q = found[2].toLowerCase();
    mentionStart = before.length - found[2].length - 1;
    mentionMatches = members
      .filter((p) => `${p.name} ${p.id.split('@')[0]}`.toLowerCase().includes(q))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))
      .slice(0, 50);
    mentionIndex = 0;
    renderMentionBox();
  }

  function renderMentionBox() {
    const box = $('mentionBox');
    box.replaceChildren();
    box.classList.toggle('hidden', !mentionMatches.length);
    mentionMatches.forEach((member, i) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = `mention-item${i === mentionIndex ? ' active' : ''}`;
      item.textContent = member.name;
      // mousedown agar fokus tetap di kolom ketik.
      item.onmousedown = (e) => { e.preventDefault(); pickMention(member); };
      box.appendChild(item);
    });
    box.children[mentionIndex]?.scrollIntoView({ block: 'nearest' });
  }

  function pickMention(member) {
    const input = $('msgInput');
    let label = `@${member.name}`;
    if (mentionPicks.has(label) && mentionPicks.get(label) !== member.id) {
      label += ` (${member.id.split('@')[0].slice(-4)})`;
    }
    mentionPicks.set(label, member.id);
    const head = `${input.value.slice(0, mentionStart)}${label} `;
    input.value = head + input.value.slice(input.selectionStart);
    input.setSelectionRange(head.length, head.length);
    closeMentionBox();
    input.focus();
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function handleMentionKey(e) {
    if (!mentionMatches.length) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const step = e.key === 'ArrowDown' ? 1 : -1;
      mentionIndex = (mentionIndex + step + mentionMatches.length) % mentionMatches.length;
      renderMentionBox();
    } else if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
      pickMention(mentionMatches[mentionIndex]);
    } else if (e.key === 'Escape') {
      closeMentionBox();
    } else {
      return false;
    }
    e.preventDefault();
    e.stopPropagation();
    return true;
  }

  // Ubah "@Nama" menjadi "@nomor" seperti format WhatsApp.
  function encodeMentions(text) {
    let out = text;
    const mentions = [];
    for (const [label, jid] of [...mentionPicks].sort((a, b) => b[0].length - a[0].length)) {
      if (!out.includes(label)) continue;
      out = out.split(label).join(`@${jid.split('@')[0].split(':')[0]}`);
      mentions.push(jid);
    }
    return { text: out, mentions };
  }

  async function sendCurrentInput() {
    if (!state.activeJid) return;
    const jid = state.activeJid;
    const accountId = state.activeAccountId;
    const text = $('msgInput').value.trim();
    const encoded = encodeMentions(text);
    closeMentionBox();

    if (state.stagedFile) {
      const file = state.stagedFile;
      $('msgInput').value = '';
      clearStagedMedia();
      await handleMediaUpload(file, encoded.text, encoded.mentions);
      return;
    }
    if (!text) return;
    $('msgInput').value = '';

    let pending = null;
    try {
      if (state.editMsg) {
        await api('/api/edit', {
          method: 'POST',
          body: { jid, msgId: state.editMsg.id, text: encoded.text, mentions: encoded.mentions },
        });
      } else {
        pending = showPendingOutgoing(accountId, jid, text);
        const data = await api('/api/send', {
          method: 'POST',
          body: { jid, text: encoded.text, mentions: encoded.mentions, replyToId: state.replyTo?.id || null },
        });
        settlePendingOutgoing(pending, data.message);
      }
      clearComposerContext();
    } catch (err) {
      removePendingOutgoing(pending);
      showToast(err.message);
    }
  }

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  async function handleMediaUpload(file, caption = '', mentions = []) {
    if (!file || !state.activeJid) return;
    if (file.size > 18 * 1024 * 1024) return showToast('Ukuran file maksimal 18 MB.');
    const jid = state.activeJid;
    const accountId = state.activeAccountId;
    let kind = 'document';
    if (file.type.startsWith('image/')) kind = 'image';
    else if (file.type.startsWith('video/')) kind = 'video';
    else if (file.type.startsWith('audio/')) kind = 'audio';

    const label = kind === 'image' ? 'Mengirim foto\u2026'
      : kind === 'video' ? 'Mengirim video\u2026'
      : kind === 'audio' ? 'Mengirim audio\u2026' : 'Mengirim dokumen\u2026';
    const pending = showPendingOutgoing(accountId, jid, label);
    try {
      const data = await fileToBase64(file);
      const result = await api('/api/send-media', {
        method: 'POST',
        body: {
          jid,
          kind,
          data,
          mimetype: file.type || 'application/octet-stream',
          fileName: file.name || `media-${Date.now()}`,
          caption,
          mentions,
          replyToId: state.replyTo?.id || null,
        },
      });
      settlePendingOutgoing(pending, result.message);
      clearComposerContext();
      showToast('Media terkirim');
    } catch (err) {
      removePendingOutgoing(pending);
      showToast(err.message);
    }
  }

  async function toggleVoiceRecording() {
    if (!state.activeJid) return;
    const jid = state.activeJid;
    const accountId = state.activeAccountId;
    const replyToId = state.replyTo?.id || null;
    const btn = $('btnRecordVoice');
    if (state.mediaRecorder && state.mediaRecorder.state === 'recording') {
      state.mediaRecorder.stop();
      btn.classList.remove('recording');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = MediaRecorder.isTypeSupported('audio/ogg;codecs=opus')
        ? 'audio/ogg;codecs=opus' : 'audio/webm;codecs=opus';
      const mr = new MediaRecorder(stream, { mimeType: mime });
      state.audioChunks = [];
      state.mediaRecorder = mr;
      api('/api/presence', { method: 'POST', body: { jid, type: 'recording' } }).catch(() => {});
      mr.ondataavailable = (e) => {
        if (e.data.size > 0) state.audioChunks.push(e.data);
      };
      mr.onstop = async () => {
        stream.getTracks().forEach((track) => track.stop());
        const blob = new Blob(state.audioChunks, { type: mime });
    const pending = showPendingOutgoing(accountId, jid, 'Mengirim voice note\u2026');
        showToast('Mengirim Voice Note...');
        try {
          const data = await fileToBase64(blob);
          const result = await api('/api/send-media', {
            method: 'POST',
            body: { jid, kind: 'audio', ptt: true, data, mimetype: mime, replyToId },
          });
          settlePendingOutgoing(pending, result.message);
          if (state.activeAccountId === accountId && state.activeJid === jid) {
            clearComposerContext();
          }
          showToast('Voice Note terkirim');
        } catch (err) {
          removePendingOutgoing(pending);
          showToast(err.message);
        }
      };
      mr.start();
      btn.classList.add('recording');
      showToast('Merekam... klik mikrofon lagi untuk mengirim');
    } catch {
      showToast('Tidak dapat mengakses mikrofon.');
    }
  }

  function getSeenStatusesKey() {
    return `walite_seen_statuses_${state.activeAccountId || 'default'}`;
  }

  function getSeenStatusSet() {
    try {
      const arr = JSON.parse(localStorage.getItem(getSeenStatusesKey()) || '[]');
      return new Set(Array.isArray(arr) ? arr : []);
    } catch { return new Set(); }
  }

  function markStatusSeen(statusId) {
    if (!statusId) return;
    const set = getSeenStatusSet();
    if (set.has(statusId)) return;
    set.add(statusId);
    const trimmed = Array.from(set).slice(-500);
    localStorage.setItem(getSeenStatusesKey(), JSON.stringify(trimmed));
  }

  function formatStatusTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const now = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const timeStr = `${hh}.${mm}`;

    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const yesterdayStart = todayStart - 86400000;
    if (ts >= todayStart) return `Hari Ini Pukul ${timeStr}`;
    if (ts >= yesterdayStart) return `Kemarin Pukul ${timeStr}`;
    return `${d.getDate()}/${d.getMonth() + 1} Pukul ${timeStr}`;
  }

  let statusFetchVersion = 0;
  let statusFetchPromise = null;
  let statusFetchAccount = null;
  let statusLastFetchedAt = 0;
  let statusNavigationGroups = [];
  let selectedStatusPreviewGroup = null;
  let statusPreviewRenderToken = 0;

  function hideStatusPreview() {
    statusPreviewRenderToken += 1;
    selectedStatusPreviewGroup = null;
    $('statusPreviewPanel').classList.add('hidden');
    $('statusHero').classList.remove('hidden');
  }

  async function showStatusPreview(group) {
    if (!group?.items?.length) return;
    selectedStatusPreviewGroup = group;
    const token = (++statusPreviewRenderToken);
    const latest = group.items[group.items.length - 1];
    const panel = $('statusPreviewPanel');
    const stage = $('statusPreviewStage');
    const avatar = $('statusPreviewAvatar');

    $('statusHero').classList.add('hidden');
    panel.classList.remove('hidden');
    $('statusPreviewName').textContent = group.senderName || 'Kontak';
    $('statusPreviewTime').textContent = formatStatusTime(latest.timestamp);
    $('statusPreviewCount').textContent = group.items.length > 1
      ? `${group.items.length} status`
      : '';
    $('statusPreviewCaption').textContent = latest.hasMedia
      ? (latest.caption || '')
      : '';
    avatar.textContent = initials(group.senderName || 'Kontak');
    avatar.style.background = avatarColor(group.participant || group.key);
    if (group.participant) applyAvatarImage(avatar, group.participant);

    stage.replaceChildren();
    const openButton = $('btnStatusPreviewOpen');
    openButton.onclick = () => {
      const index = group.items.indexOf(latest);
      openStatusGroupViewer(group.items, Math.max(0, index));
    };
      unavailable.textContent = 'Media Status lama ini tidak tersimpan lengkap sebelum perbaikan. Status baru dengan format HD sudah didukung.';
    if (latest.type === 'unknown') {
      const unavailable = document.createElement('div');
      unavailable.className = 'status-preview-unavailable';
      unavailable.textContent = 'Format Status ini belum tersinkron. Status baru dengan format HD sudah didukung.';
      stage.appendChild(unavailable);
      return;
    }

    if (!latest.hasMedia) {
      const textCard = document.createElement('div');
      textCard.className = 'status-preview-text';
      textCard.style.background = pickStatusTextColor(latest);
      textCard.textContent = latest.text || latest.caption || 'Status teks kosong';
      stage.appendChild(textCard);
      return;
    }

    const loading = document.createElement('div');
    loading.className = 'status-preview-loading';
    loading.innerHTML = '<span class="spinner"></span><span>Memuat pratinjau...</span>';
    stage.appendChild(loading);

    try {
      const url = await getStatusObjectUrl(latest);
      if (token !== statusPreviewRenderToken || !panel.isConnected) return;
      stage.replaceChildren();

      if (latest.type === 'image') {
        const image = document.createElement('img');
        image.className = 'status-preview-media';
        image.src = url;
        image.alt = latest.caption || 'Pratinjau status foto';
        stage.appendChild(image);
      } else if (latest.type === 'video') {
        const video = document.createElement('video');
        video.className = 'status-preview-media';
        video.src = url;
        video.controls = true;
        video.muted = true;
        video.playsInline = true;
        video.preload = 'metadata';
        stage.appendChild(video);
      } else if (latest.type === 'audio') {
        const audioWrap = document.createElement('div');
        audioWrap.className = 'status-preview-audio';
        const title = document.createElement('strong');
        title.textContent = latest.ptt ? 'Voice note status' : 'Status audio';
        const audio = document.createElement('audio');
        audio.src = url;
        audio.controls = true;
        audio.preload = 'metadata';
        audioWrap.append(title, audio);
        stage.appendChild(audioWrap);
      } else {
        const fallback = document.createElement('div');
        fallback.className = 'status-preview-text';
        fallback.textContent = latest.caption || 'Pratinjau media tidak tersedia';
        stage.appendChild(fallback);
      }
    } catch {
      if (token !== statusPreviewRenderToken) return;
      stage.replaceChildren();
      const error = document.createElement('div');
      error.className = 'status-preview-unavailable';
      error.textContent = 'Pratinjau media tidak tersedia. Buka status untuk mencoba lagi.';
      stage.appendChild(error);
    }
  }
  async function attachStatusAvatarPreview(ring, status) {
    if (!ring || !status?.hasMedia || !['image', 'video'].includes(status.type)) return;
    const preview = document.createElement('span');
    preview.className = 'status-avatar-preview';
    preview.setAttribute('aria-hidden', 'true');
    if (status.type === 'video') {
      preview.classList.add('is-video');
      ring.appendChild(preview);
      return;
    }
    ring.appendChild(preview);

    try {
      const url = `/api/media/${encodeURIComponent(status.jid)}/${encodeURIComponent(status.id)}` +
        `?accountId=${encodeURIComponent(state.activeAccountId)}`;
      const response = await requestFetch(url, { cache: 'force-cache' });
      if (!response.ok) {
        preview.remove();
        return;
      }
      const blob = await response.blob();
      if (!preview.isConnected) return;
      if (status.type === 'image') {
        const image = document.createElement('img');
        const objectUrl = URL.createObjectURL(blob);
        image.alt = '';
        image.onload = () => URL.revokeObjectURL(objectUrl);
        image.onerror = () => URL.revokeObjectURL(objectUrl);
        image.src = objectUrl;
        preview.appendChild(image);
      } else {
        preview.classList.add('is-video');
      }
    } catch {
      preview.remove();
    }
  }

  function renderStatusListFromState() {


    const list = $('statusList');
    list.replaceChildren();
    refreshOwnProfileAvatar();
    const myStatuses = state.statuses
      .filter((status) => status.fromMe)
      .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    const otherStatuses = state.statuses.filter((status) => !status.fromMe);
    const ringWrap = $('myStatusRingWrap');
    const openMyStatusMenu = () => {
      const menu = $('statusCreateMenu');
      const rect = $('btnMyStatusRow').getBoundingClientRect();
      menu.style.top = Math.round(rect.bottom + 8) + 'px';
      menu.style.left = Math.round(
        Math.max(12, Math.min(rect.left, window.innerWidth - 260))
      ) + 'px';
      menu.classList.toggle('hidden');
    };

    if (myStatuses.length) {
      ringWrap.classList.add('status-ring');
      const latest = myStatuses[myStatuses.length - 1];
      attachStatusAvatarPreview(ringWrap, latest);
      const totalViews = myStatuses.reduce((sum, st) => sum + (Number(st.viewCount) || 0), 0);
      const totalLikes = myStatuses.reduce((sum, st) => sum + (Number(st.likeCount) || 0), 0);
      const parts = [formatStatusTime(latest.timestamp)];
      if (myStatuses.length > 1) parts.push(`${myStatuses.length} status`);
      if (totalViews > 0) parts.push(`${totalViews} dilihat`);
      if (totalLikes > 0) parts.push(`${totalLikes} suka`);
      $('myStatusSub').textContent = parts.join(' · ');
    } else {
      ringWrap.classList.remove('status-ring');
      ringWrap.querySelector('.status-avatar-preview')?.remove();
      $('myStatusSub').textContent = 'Klik untuk tambah pembaruan status';
    }
    $('btnMyStatusRow').onclick = () => {
      if (!myStatuses.length) {
        openMyStatusMenu();
        return;
      }
      const seen = getSeenStatusSet();
      const firstUnseen = myStatuses.findIndex((status) => !seen.has(status.id));
      openStatusGroupViewer(myStatuses, firstUnseen >= 0 ? firstUnseen : myStatuses.length - 1);
    };

    if (!otherStatuses.length) {
      hideStatusPreview();
      const empty = document.createElement('div');
      empty.className = 'muted text-center text-sm';
      empty.style.padding = '24px 12px';
      empty.textContent = 'Belum ada status kontak dalam 24 jam terakhir.';
      list.appendChild(empty);
      return;
    }

    const seenSet = getSeenStatusSet();
    const groupedMap = new Map();
    for (const status of otherStatuses) {
      const key = status.participant || status.senderName || status.id;
      if (!groupedMap.has(key)) {
        groupedMap.set(key, {
          key,
          senderName: status.senderName || 'Kontak',
          participant: status.participant || null,
          latestTs: status.timestamp || 0,
          items: [],
        });
      }
      const group = groupedMap.get(key);
      group.items.push(status);
      if ((status.timestamp || 0) > group.latestTs) {
        group.latestTs = status.timestamp || 0;
      }
    }

    const groups = Array.from(groupedMap.values())
      .sort((a, b) => b.latestTs - a.latestTs);
    const recentGroups = [];
    const viewedGroups = [];
    for (const group of groups) {
      group.items.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
      group.allSeen = group.items.every((item) => seenSet.has(item.id));
      if (group.allSeen) viewedGroups.push(group);
      else recentGroups.push(group);
    }

    statusNavigationGroups = [...recentGroups, ...viewedGroups];
    if (selectedStatusPreviewGroup) {
      const selected = statusNavigationGroups.find(
        (group) => group.key === selectedStatusPreviewGroup.key
      );
      if (selected) showStatusPreview(selected);
      else hideStatusPreview();
    }

    const appendGroupItem = (group) => {
      const latest = group.items[group.items.length - 1];
      const item = document.createElement('button');
      const isSelected = selectedStatusPreviewGroup?.key === group.key;
      item.type = 'button';
      item.className = `chat-item status-list-item ${isSelected ? 'status-item-selected' : ''}`;

      const ring = document.createElement('div');
      ring.className = group.allSeen ? 'status-ring seen' : 'status-ring';
      const avatar = document.createElement('div');
      avatar.className = 'avatar avatar-lg';
      avatar.style.background = avatarColor(group.participant || group.key);
      avatar.textContent = initials(group.senderName);
      ring.appendChild(avatar);
      if (group.participant) applyAvatarImage(avatar, group.participant);
      attachStatusAvatarPreview(ring, latest);

      const body = document.createElement('div');
      body.className = 'chat-item-body';
      const top = document.createElement('div');
      top.className = 'chat-item-top';
      const name = document.createElement('div');
      name.className = 'chat-item-name';
      name.textContent = group.senderName;
      top.appendChild(name);

      const preview = document.createElement('div');
      preview.className = 'chat-item-preview';
      const typeLabel = latest.type === 'unknown'
        ? 'Status perlu disinkronkan'
        : latest.hasMedia
          ? ({ image: 'Foto', video: 'Video', audio: 'Audio' }[latest.type] || 'Media')
          : (latest.text || 'Status teks');
      preview.textContent = group.items.length > 1
        ? `${typeLabel} · ${group.items.length} status · ${formatStatusTime(latest.timestamp)}`
        : `${typeLabel} · ${formatStatusTime(latest.timestamp)}`;
      body.append(top, preview);
      item.append(ring, body);
      item.onclick = () => {
        const seen = getSeenStatusSet();
        const firstUnseen = group.items.findIndex((status) => !seen.has(status.id));
        openStatusGroupViewer(group.items, firstUnseen >= 0 ? firstUnseen : group.items.length - 1);
      };
      list.appendChild(item);
    };

    if (recentGroups.length) {
      const label = document.createElement('div');
      label.className = 'section-label';
      label.textContent = 'Terbaru';
      list.appendChild(label);
      for (const group of recentGroups) appendGroupItem(group);
    }

    if (viewedGroups.length) {
      const label = document.createElement('div');
      label.className = recentGroups.length
        ? 'section-label section-label-divider'
        : 'section-label';
      label.textContent = 'Sudah dilihat';
      list.appendChild(label);
      for (const group of viewedGroups) appendGroupItem(group);
    }
  }

  async function loadStatuses({ force = false } = {}) {
    const accountId = state.activeAccountId;
    if (!accountId) return [];
    if (!force && state.statuses.length > 0
      && statusFetchAccount === accountId
      && Date.now() - statusLastFetchedAt < 12000) {
      renderStatusListFromState();
      return state.statuses;
    }
    if (!force && statusFetchPromise && statusFetchAccount === accountId) {
      return statusFetchPromise;
    }

    const version = ++statusFetchVersion;
    statusFetchAccount = accountId;
    if (!state.statuses.length) {
      const list = $('statusList');
      list.replaceChildren();
      const loading = document.createElement('div');
      loading.className = 'muted text-center text-sm';
      loading.style.padding = '24px 12px';
      loading.textContent = 'Memuat status...';
      list.appendChild(loading);
    }

    statusFetchPromise = api('/api/statuses', {
      cache: 'no-store',
      headers: { 'X-Account-Id': accountId },
    }).then((data) => {
      if (version !== statusFetchVersion || accountId !== state.activeAccountId) {
        return state.statuses;
      }
      state.statuses = Array.isArray(data.statuses) ? data.statuses : [];
      statusLastFetchedAt = Date.now();
      renderStatusListFromState();
      return state.statuses;
    }).catch((err) => {
      if (version === statusFetchVersion && state.activeTab === 'status') {
        const list = $('statusList');
        list.replaceChildren();
        const error = document.createElement('div');
        error.className = 'muted text-center text-sm';
        error.style.padding = '24px 12px';
        error.textContent = `Gagal memuat status: ${err.message}`;
        list.appendChild(error);
        showToast(err.message);
      }
      return state.statuses;
    }).finally(() => {
      if (version === statusFetchVersion) statusFetchPromise = null;
    });

    return statusFetchPromise;
  }

  let activeStatusGroup = [];
  let activeStatusIndex = 0;
  let statusAdvanceTimer = null;
  let activeViewingStatus = null;

  let activeStatusMediaEl = null;
  let activeStatusRequestController = null;
  let activeStatusObjectUrl = null;
  let statusViewerRenderId = 0;
  let statusProgressRaf = 0;
  let statusPaused = false;
  let statusPausedByFocus = false;
  let statusTimerDuration = 0;
  let statusTimerElapsed = 0;
  let statusTimerLastTs = 0;
  let statusPlayIndicatorTimer = 0;
  const statusMediaObjectUrls = new Map();
  const statusMediaPrefetches = new Map();

  const STATUS_ICO_PAUSE = '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/><rect x="14" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/></svg>';
  const STATUS_ICO_PLAY = '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4" fill="currentColor" stroke="none"/></svg>';
  const STATUS_ICO_VOL_ON = '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>';
  const STATUS_ICO_VOL_OFF = '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';
  const STATUS_TEXT_BG_PALETTE = ['#0F4D3C', '#1D3557', '#4A2348', '#15434A', '#4A2B1D', '#283618', '#2E294E'];

  /* ---------- Status audio helpers (upload + preview) ---------- */
  const STATUS_ACCEPT_VISUAL = 'image/*,video/*';
  const STATUS_ACCEPT_AUDIO = 'audio/*,.mp3,.m4a,.aac,.wav,.ogg,.oga,.opus,.flac,.amr';
  const STATUS_ACCEPT_ALL = `${STATUS_ACCEPT_VISUAL},${STATUS_ACCEPT_AUDIO}`;
  const STATUS_AUDIO_MAX_SEC = 300;
  const STATUS_AUDIO_EXT_RE = /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac|weba|amr|wma)$/i;
  const STATUS_AUDIO_THUMB_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>';
  const statusAudioMeta = new WeakMap();
  let statusEditorPreviewStop = null;

  function statusFileKind(file) {
    if (!file) return '';
    const t = String(file.type || '').toLowerCase();
    if (t.startsWith('image/')) return 'image';
    if (t.startsWith('video/')) return 'video';
    if (t.startsWith('audio/')) return 'audio';
    if ((!t || t === 'application/octet-stream') && STATUS_AUDIO_EXT_RE.test(file.name || '')) return 'audio';
    return '';
  }

  async function decodeStatusAudio(file) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) throw new Error('Browser tidak mendukung decode audio');
    const ctx = new Ctx();
    try {
      const buf = await file.arrayBuffer();
      return await new Promise((res, rej) => ctx.decodeAudioData(buf, res, rej));
    } finally {
      try { ctx.close(); } catch (_) {}
    }
  }

  function computeAudioPeaks(buffer, count) {
    const ch = buffer.getChannelData(0);
    const step = Math.max(1, Math.floor(ch.length / count));
    const peaks = [];
    for (let i = 0; i < count; i++) {
      let max = 0;
      const from = i * step;
      const to = Math.min(ch.length, from + step);
      for (let j = from; j < to; j += 8) { const v = Math.abs(ch[j]); if (v > max) max = v; }
      peaks.push(max);
    }
    const top = Math.max(...peaks, 0.001);
    return peaks.map((p) => Math.max(0.08, p / top));
  }

  function encodeWavSegment(buffer, startSec, durSec) {
    const rate = buffer.sampleRate;
    const start = Math.floor(startSec * rate);
    const len = Math.min(buffer.length - start, Math.floor(durSec * rate));
    const chs = buffer.numberOfChannels;
    const mono = new Float32Array(len);
    for (let c = 0; c < chs; c++) {
      const d = buffer.getChannelData(c);
      for (let i = 0; i < len; i++) mono[i] += d[start + i] / chs;
    }
    const out = new DataView(new ArrayBuffer(44 + len * 2));
    const w = (o, s) => { for (let i = 0; i < s.length; i++) out.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); out.setUint32(4, 36 + len * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, 1, true);
    out.setUint32(24, rate, true); out.setUint32(28, rate * 2, true);
    out.setUint16(32, 2, true); out.setUint16(34, 16, true); w(36, 'data'); out.setUint32(40, len * 2, true);
    for (let i = 0; i < len; i++) {
      const s = Math.max(-1, Math.min(1, mono[i]));
      out.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Blob([out], { type: 'audio/wav' });
  }

  async function buildStatusAudioUpload(file) {
    let meta = statusAudioMeta.get(file);
    if (!meta || !meta.buffer) {
      try {
        const buffer = await decodeStatusAudio(file);
        meta = { buffer, duration: buffer.duration, start: meta?.start || 0 };
        statusAudioMeta.set(file, meta);
      } catch (_) {
        return file; // biarkan server (ffmpeg) yang memotong
      }
    }
    if (meta.duration <= STATUS_AUDIO_MAX_SEC + 0.3) return file;
    const start = Math.min(meta.start || 0, Math.max(0, meta.duration - STATUS_AUDIO_MAX_SEC));
    const blob = encodeWavSegment(meta.buffer, start, STATUS_AUDIO_MAX_SEC);
    const base = String(file.name || 'audio').replace(/\.[^.]+$/, '');
    return new File([blob], `${base}.wav`, { type: 'audio/wav' });
  }

  function renderStatusAudioPreview(preview, file) {
    if (typeof statusEditorPreviewStop === 'function') { statusEditorPreviewStop(); statusEditorPreviewStop = null; }
    const BARS = 56;
    preview.innerHTML = `
      <div class="status-editor-audio">
        <div class="status-editor-audio-cover">${STATUS_AUDIO_THUMB_SVG}</div>
        <div class="status-editor-audio-name"></div>
        <div class="status-editor-audio-sub">Memuat audio…</div>
        <div class="status-editor-audio-wave" role="img" aria-label="Gelombang audio">${'<i></i>'.repeat(BARS)}</div>
        <div class="status-editor-audio-trim hidden">
          <label>Mulai dari <output></output></label>
          <input type="range" min="0" max="0" step="0.5" value="0" aria-label="Titik mulai audio">
          <small>Audio lebih dari 5 menit akan dipotong. Geser untuk memilih bagian 5:00.</small>
        </div>
        <button type="button" class="status-editor-audio-play" aria-label="Putar pratinjau">${STATUS_ICO_PLAY}</button>
      </div>`;
    const root = preview.querySelector('.status-editor-audio');
    root.querySelector('.status-editor-audio-name').textContent = file.name || 'Audio';
    const sub = root.querySelector('.status-editor-audio-sub');
    const bars = Array.from(root.querySelectorAll('.status-editor-audio-wave i'));
    const trim = root.querySelector('.status-editor-audio-trim');
    const range = trim.querySelector('input');
    const out = trim.querySelector('output');
    const playBtn = root.querySelector('.status-editor-audio-play');
    const url = URL.createObjectURL(file);
    const audio = new Audio(url);
    let meta = statusAudioMeta.get(file) || { start: 0 };
    statusAudioMeta.set(file, meta);
    let dead = false;

    const paintWindow = () => {
      const dur = meta.duration || 0;
      bars.forEach((b, i) => {
        const t = dur ? (i / BARS) * dur : 0;
        const inside = !dur || dur <= STATUS_AUDIO_MAX_SEC || (t >= meta.start && t < meta.start + STATUS_AUDIO_MAX_SEC);
        b.classList.toggle('is-out', !inside);
      });
    };
    const stop = () => {
      dead = true;
      try { audio.pause(); } catch (_) {}
      URL.revokeObjectURL(url);
    };
    statusEditorPreviewStop = stop;

    const setPlaying = (on) => { playBtn.innerHTML = on ? STATUS_ICO_PAUSE : STATUS_ICO_PLAY; };
    playBtn.onclick = () => {
      if (audio.paused) {
        const end = meta.duration > STATUS_AUDIO_MAX_SEC ? meta.start + STATUS_AUDIO_MAX_SEC : Infinity;
        if (audio.currentTime < meta.start || audio.currentTime >= end) audio.currentTime = meta.start || 0;
        audio.play().catch(() => {});
      } else audio.pause();
    };
    audio.onplay = () => setPlaying(true);
    audio.onpause = () => setPlaying(false);
    audio.onended = () => setPlaying(false);
    audio.ontimeupdate = () => {
      if (meta.duration > STATUS_AUDIO_MAX_SEC && audio.currentTime >= meta.start + STATUS_AUDIO_MAX_SEC) audio.pause();
      const dur = meta.duration || audio.duration || 1;
      const idx = Math.floor((audio.currentTime / dur) * BARS);
      bars.forEach((b, i) => b.classList.toggle('is-played', i <= idx && !audio.paused));
    };
    range.oninput = () => {
      meta.start = Number(range.value) || 0;
      out.textContent = formatStatusMediaTime(meta.start);
      paintWindow();
      audio.pause();
      audio.currentTime = meta.start;
    };

    (async () => {
      try {
        if (!meta.buffer) {
          const buffer = await decodeStatusAudio(file);
          meta.buffer = buffer;
          meta.duration = buffer.duration;
        }
        if (dead) return;
        meta.peaks = meta.peaks || computeAudioPeaks(meta.buffer, BARS);
        bars.forEach((b, i) => { b.style.setProperty('--h', `${Math.round(meta.peaks[i] * 100)}%`); });
        const dur = meta.duration;
        const long = dur > STATUS_AUDIO_MAX_SEC + 0.3;
        sub.textContent = long
          ? `${formatStatusMediaTime(dur)} total · akan dipotong jadi ${formatStatusMediaTime(STATUS_AUDIO_MAX_SEC)}`
          : `${formatStatusMediaTime(dur)} · siap diunggah`;
        if (long) {
          trim.classList.remove('hidden');
          range.max = String(Math.floor((dur - STATUS_AUDIO_MAX_SEC) * 2) / 2);
          range.value = String(meta.start || 0);
          out.textContent = formatStatusMediaTime(meta.start || 0);
        }
        paintWindow();
      } catch (_) {
        if (dead) return;
        sub.textContent = 'Pratinjau gelombang tidak tersedia · audio tetap bisa diunggah (maks. 5 menit)';
      }
    })();
  }

  function formatStatusMediaTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '0:00';
    const s = Math.floor(sec);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  function pickStatusTextColor(s) {
    if (typeof s?.backgroundColor === 'string' && /^#[0-9a-f]{3,8}$/i.test(s.backgroundColor.trim())) {
      return s.backgroundColor.trim();
    }
    const seed = String(s?.id || s?.text || 'sw');
    let h = 0;
    for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0;
    return STATUS_TEXT_BG_PALETTE[Math.abs(h) % STATUS_TEXT_BG_PALETTE.length];
  }

  function stopStatusProgressLoop() {
    clearTimeout(statusAdvanceTimer);
    statusAdvanceTimer = null;
    if (statusProgressRaf) {
      cancelAnimationFrame(statusProgressRaf);
      statusProgressRaf = 0;
    }
  }

  function updateStatusControlIcons() {
    const pauseBtn = $('btnStatusPause');
    if (pauseBtn) {
      const paused = activeStatusMediaEl ? activeStatusMediaEl.paused : statusPaused;
      pauseBtn.innerHTML = paused ? STATUS_ICO_PLAY : STATUS_ICO_PAUSE;
      pauseBtn.setAttribute('aria-label', paused ? 'Lanjutkan' : 'Jeda');
      pauseBtn.setAttribute('title', paused ? 'Lanjutkan (Spasi)' : 'Jeda (Spasi)');
      $('statusPausedPill')?.classList.toggle('hidden', !paused);
      const audioCard = $('statusViewerBody')?.querySelector('.status-audio-card');
      if (audioCard) audioCard.classList.toggle('is-paused', paused);
    }
    const muteBtn = $('btnStatusMute');
    if (muteBtn && activeStatusMediaEl) {
      const muted = !!activeStatusMediaEl.muted;
      muteBtn.innerHTML = muted ? STATUS_ICO_VOL_OFF : STATUS_ICO_VOL_ON;
      muteBtn.setAttribute('aria-label', muted ? 'Aktifkan suara' : 'Bisukan suara');
      muteBtn.setAttribute('title', muted ? 'Aktifkan suara (M)' : 'Bisukan suara (M)');
    }
  }

  function flashStatusPlayIndicator(paused) {
    const el = $('statusPlayIndicator');
    if (!el) return;
    el.innerHTML = paused ? STATUS_ICO_PAUSE : STATUS_ICO_PLAY;
    el.classList.add('is-visible');
    clearTimeout(statusPlayIndicatorTimer);
    statusPlayIndicatorTimer = setTimeout(() => el.classList.remove('is-visible'), 520);
  }

  function setStatusPaused(paused, { flash = false } = {}) {
    statusPaused = !!paused;
    if (activeStatusMediaEl) {
      if (statusPaused) activeStatusMediaEl.pause();
      else activeStatusMediaEl.play().catch(() => {});
    }
    if (!statusPaused) statusTimerLastTs = performance.now();
    updateStatusControlIcons();
    if (flash) flashStatusPlayIndicator(statusPaused);
  }

  function toggleStatusPause(flash = true) {
    statusPausedByFocus = false;
    const currentlyPaused = activeStatusMediaEl ? activeStatusMediaEl.paused : statusPaused;
    setStatusPaused(!currentlyPaused, { flash });
  }

  function startStatusProgressLoop(renderId) {
    stopStatusProgressLoop();
    statusTimerLastTs = performance.now();
    const tick = (now) => {
      if (renderId !== statusViewerRenderId || $('statusViewerOverlay').classList.contains('hidden')) {
        statusProgressRaf = 0;
        return;
      }
      const activeFill = $('statusProgressBars')?.querySelector('.status-seg.active .status-seg-fill');
      if (activeStatusMediaEl) {
        const dur = activeStatusMediaEl.duration;
        const cur = activeStatusMediaEl.currentTime || 0;
        if (activeFill && Number.isFinite(dur) && dur > 0) {
          activeFill.style.width = `${Math.min(100, Math.max(0, (cur / dur) * 100))}%`;
        }
        const timeLbl = $('statusMediaTimeLabel');
        if (timeLbl) {
          timeLbl.textContent = Number.isFinite(dur) && dur > 0
            ? `${formatStatusMediaTime(cur)} / ${formatStatusMediaTime(dur)}`
            : formatStatusMediaTime(cur);
        }
      } else if (statusTimerDuration > 0) {
        if (!statusPaused) {
          statusTimerElapsed += Math.max(0, now - statusTimerLastTs);
        }
        statusTimerLastTs = now;
        const pct = Math.min(100, Math.max(0, (statusTimerElapsed / statusTimerDuration) * 100));
        if (activeFill) activeFill.style.width = `${pct}%`;
        if (statusTimerElapsed >= statusTimerDuration) {
          statusProgressRaf = 0;
          advanceStatusViewer();
          return;
        }
      }
      statusProgressRaf = requestAnimationFrame(tick);
    };
    statusProgressRaf = requestAnimationFrame(tick);
  }

  function getStatusMediaKey(s) {
    return [state.activeAccountId, s.jid, s.id].join(':');
  }

  function releaseActiveStatusMedia() {
    if (activeStatusRequestController) {
      activeStatusRequestController.abort();
      activeStatusRequestController = null;
    }
    if (activeStatusMediaEl) {
      activeStatusMediaEl.pause();
      activeStatusMediaEl.removeAttribute('src');
      activeStatusMediaEl.load();
      activeStatusMediaEl = null;
    }
    activeStatusObjectUrl = null;
  }

  async function getStatusObjectUrl(s, signal) {
    const key = getStatusMediaKey(s);
    if (statusMediaObjectUrls.has(key)) return statusMediaObjectUrls.get(key);
    const url = `/api/media/${encodeURIComponent(s.jid)}/${encodeURIComponent(s.id)}` +
      `?accountId=${encodeURIComponent(state.activeAccountId)}`;
    const res = await requestFetch(url, { signal, cache: 'force-cache' });
    if (!res.ok) throw new Error('Media status tidak tersedia');
    const blob = await res.blob();
    if (signal?.aborted) throw new DOMException('Request dibatalkan', 'AbortError');
    const objectUrl = URL.createObjectURL(blob);
    statusMediaObjectUrls.set(key, objectUrl);
    while (statusMediaObjectUrls.size > 4) {
      const oldestKey = statusMediaObjectUrls.keys().next().value;
      const oldestUrl = statusMediaObjectUrls.get(oldestKey);
      statusMediaObjectUrls.delete(oldestKey);
      if (oldestUrl !== activeStatusObjectUrl) URL.revokeObjectURL(oldestUrl);
    }
    return objectUrl;
  }
  function prefetchNextStatusMedia() {
    let next = activeStatusGroup[activeStatusIndex + 1];
    if (!next) {
      const current = statusNavigationGroups.findIndex((group) =>
        group.items.some((item) => item.id === activeViewingStatus?.id)
      );
      const target = statusNavigationGroups[current + 1];
      const seen = getSeenStatusSet();
      next = target?.items.find((item) => !seen.has(item.id)) ||
        target?.items[0];
    }
    if (!next?.hasMedia) return;
    const key = getStatusMediaKey(next);
    if (statusMediaObjectUrls.has(key) || statusMediaPrefetches.has(key)) return;
    const controller = new AbortController();
    statusMediaPrefetches.set(key, controller);
    getStatusObjectUrl(next, controller.signal).catch(() => {}).finally(() => {
      if (statusMediaPrefetches.get(key) === controller) {
        statusMediaPrefetches.delete(key);
      }
    });
  }
  function renderOwnStatusStats(s) {
    const bar = $('statusOwnStatsBar');
    const sheet = $('statusViewersSheet');
    const listEl = $('statusViewersList');
    if (!bar || !sheet || !listEl) return;
    if (!s?.fromMe) {
      bar.classList.add('hidden');
      sheet.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    $('statusViewCount').textContent = String(Number(s.viewCount) || 0);
    $('statusLikeCount').textContent = String(Number(s.likeCount) || 0);
    listEl.replaceChildren();
    const viewers = Array.isArray(s.viewerList) ? s.viewerList : [];
    if (!viewers.length) {
      const empty = document.createElement('div');
      empty.className = 'muted text-sm text-center';
      empty.style.padding = '20px 12px';
      empty.textContent = 'Belum ada yang melihat status ini.';
      listEl.appendChild(empty);
      return;
    }
    for (const v of viewers) {
      const row = document.createElement('div');
      row.className = 'status-viewer-row';
      const meta = document.createElement('div');
      meta.className = 'status-viewer-meta';
      const name = document.createElement('span');
      name.className = 'status-viewer-name';
      name.textContent = v.name || v.jid || 'Kontak';
      const time = document.createElement('span');
      time.className = 'status-viewer-time';
      time.textContent = v.ts ? formatStatusTime(v.ts) : '';
      meta.append(name, time);
      row.appendChild(meta);
      if (v.liked) {
        const em = document.createElement('span');
        em.className = 'status-viewer-emoji';
        em.textContent = v.emoji || '\u{1F49A}';
        row.appendChild(em);
      }
      listEl.appendChild(row);
    }
  }

  function closeFullscreenStatusViewer() {
    $('statusViewersSheet')?.classList.add('hidden');
    $('statusOwnStatsBar')?.classList.add('hidden');
    stopStatusProgressLoop();
    statusPaused = false;
    statusPausedByFocus = false;
    statusTimerDuration = 0;
    statusTimerElapsed = 0;
    statusViewerRenderId += 1;
    releaseActiveStatusMedia();
    for (const controller of statusMediaPrefetches.values()) controller.abort();
    statusMediaPrefetches.clear();
    $('statusViewerOverlay').classList.add('hidden');
    $('statusViewerStage')?.classList.remove('is-landscape');
    $('statusViewerBody').replaceChildren();
    $('statusViewerBody').style.removeProperty('--sv-media-bg');
    $('statusFsBackdrop').style.backgroundImage = '';
    $('statusFsBackdrop').style.backgroundColor = '';
    $('statusViewerCaption').classList.add('hidden');
    $('statusViewerCaption').classList.remove('is-expanded');
    $('statusPausedPill')?.classList.add('hidden');
    $('statusPlayIndicator')?.classList.remove('is-visible');
    $('statusReplyInput').value = '';
    $('btnStatusReplySend')?.classList.add('hidden');
    document.querySelector('#statusReplyBar .status-fs-rx-group')?.classList.remove('hidden');
    activeViewingStatus = null;
    if (state.activeTab === 'status') renderStatusListFromState();
  }

  async function openStatusGroupViewer(items, index = 0) {
    if (!items?.length) return;
    activeStatusGroup = items;
    activeStatusIndex = Math.max(0, Math.min(index, items.length - 1));
    const s = activeStatusGroup[activeStatusIndex];
    activeViewingStatus = s;

    $('statusViewerOverlay').classList.remove('hidden');
    $('btnDeleteStatus').classList.toggle('hidden', !s.fromMe);
    $('statusReplyBar').classList.toggle('hidden', !!s.fromMe);
    $('statusViewersSheet')?.classList.add('hidden');
    renderOwnStatusStats(s);
    $('statusReplyInput').value = '';
    $('btnStatusReplySend')?.classList.add('hidden');
    document.querySelector('#statusReplyBar .status-fs-rx-group')?.classList.remove('hidden');

    const bars = $('statusProgressBars');
    bars.replaceChildren();
    for (let i = 0; i < activeStatusGroup.length; i++) {
      const seg = document.createElement('div');
      const active = i === activeStatusIndex;
      seg.className = `status-seg ${i < activeStatusIndex ? 'seen' : active ? 'active' : ''}`;
      const fill = document.createElement('span');
      fill.className = 'status-seg-fill';
      seg.appendChild(fill);
      seg.onclick = (e) => {
        e.stopPropagation();
        openStatusGroupViewer(activeStatusGroup, i);
      };
      bars.appendChild(seg);
    }
    $('statusCounter').textContent = `${activeStatusIndex + 1} / ${activeStatusGroup.length}`;
    const groupPosition = statusNavigationGroups.findIndex((group) =>
      group.items.some((item) => item.id === s.id)
    );
    const hasPrevious = activeStatusIndex > 0 || groupPosition > 0;
    const hasNext = activeStatusIndex < activeStatusGroup.length - 1 ||
      groupPosition < statusNavigationGroups.length - 1;
    $('btnStatusPrev').classList.toggle('hidden', !hasPrevious);
    $('btnStatusNext').classList.toggle('hidden', !hasNext);
    $('btnStatusPrev').disabled = !hasPrevious;
    $('btnStatusNext').disabled = !hasNext;

    openStatusViewer(s);
  }

  function navigateStatusGroup(direction) {
    if (activeStatusIndex + direction >= 0 &&
      activeStatusIndex + direction < activeStatusGroup.length) {
      openStatusGroupViewer(activeStatusGroup, activeStatusIndex + direction);
      return;
    }
    const current = statusNavigationGroups.findIndex((group) =>
      group.items.some((item) => item.id === activeViewingStatus?.id)
    );
    const target = statusNavigationGroups[current + direction];
    if (!target) {
      if (direction > 0) closeFullscreenStatusViewer();
      return;
    }
    const seen = getSeenStatusSet();
    const nextIndex = direction > 0
      ? Math.max(0, target.items.findIndex((item) => !seen.has(item.id)))
      : target.items.length - 1;
    openStatusGroupViewer(target.items, nextIndex);
  }

  function advanceStatusViewer() {
    navigateStatusGroup(1);
  }

  async function openStatusViewer(s) {
    stopStatusProgressLoop();
    statusPaused = false;
    statusPausedByFocus = false;
    statusTimerDuration = 0;
    statusTimerElapsed = 0;
    releaseActiveStatusMedia();
    const renderId = ++statusViewerRenderId;
    const controller = new AbortController();
    activeStatusRequestController = controller;
    activeViewingStatus = s;
    if (!s.fromMe && s.id) markStatusSeen(s.id);

    const name = s.senderName || 'Kontak';
    const avJid = s.fromMe ? (getOwnJid() || s.participant) : s.participant;
    $('statusViewerName').textContent = name;
    $('statusViewerTime').textContent = formatStatusTime(s.timestamp);
    $('statusViewerAvatar').textContent = initials(name);
    $('statusViewerAvatar').style.background = avatarColor(avJid || s.id);
    if (avJid) applyAvatarImage($('statusViewerAvatar'), avJid);

    const musicChip = $('statusMusicChip');
    if (musicChip) {
      const song = s.music;
      const label = song
        ? [song.title, song.artist].filter(Boolean).join(' · ')
        : '';
      $('statusMusicText').textContent = label;
      musicChip.classList.toggle('hidden', !label);
    }

    const stage = $('statusViewerStage');
    const body = $('statusViewerBody');
    const capEl = $('statusViewerCaption');
    const muteBtn = $('btnStatusMute');
    const pauseBtn = $('btnStatusPause');
    const backdrop = $('statusFsBackdrop');

    body.replaceChildren();
    capEl.textContent = '';
    capEl.classList.add('hidden');
    backdrop.style.backgroundImage = '';
    body.style.removeProperty('--sv-media-bg');
    backdrop.style.backgroundColor = 'rgba(8, 12, 15, .96)';
    muteBtn.classList.add('hidden');
    pauseBtn.classList.add('hidden');
    stage?.classList.remove('is-landscape');
    if (s.type === 'unknown') {
      const box = document.createElement('div');
      box.className = 'status-text-card';
      box.classList.add('is-medium');
      box.style.backgroundColor = '#192a25';
      box.textContent = 'Status ini memakai format media yang belum tersimpan lengkap. Status baru dengan format HD sudah didukung. Item lama ini perlu dikirim ulang oleh WhatsApp.';
      body.appendChild(box);
      backdrop.style.backgroundColor = '#192a25';
      statusTimerDuration = 9000;
      startStatusProgressLoop(renderId);
      return;
    }

    if (!s.hasMedia && !['image', 'video', 'audio'].includes(s.type)) {
      const txt = s.text || s.caption || 'Status teks kosong.';
      const bg = pickStatusTextColor(s);
      const box = document.createElement('div');
      box.className = 'status-text-card';
      if (txt.length > 220) box.classList.add('is-long');
      else if (txt.length > 95) box.classList.add('is-medium');
      box.style.backgroundColor = bg;
      box.textContent = txt;
      // Status berisi tautan (mis. bagikan dari Facebook): tampilkan preview dan tombol buka.
      const link = txt.match(LINK_PATTERN)?.[0];
      if (link) {
        const links = document.createElement('div');
        links.className = 'status-link-box';
        links.onclick = (e) => e.stopPropagation();
        const preview = buildLinkPreview(s, txt);
        if (preview) links.append(preview);
        const open = createAnchor(linkHref(trimLink(link)), 'status-link-open');
        open.textContent = 'Buka tautan';
        links.append(open);
        box.append(links);
      }
      body.appendChild(box);
      backdrop.style.backgroundColor = bg;
      statusTimerDuration = link ? 20000 : txt.length > 160 ? 9000 : 7000;
      startStatusProgressLoop(renderId);
      prefetchNextStatusMedia();
      return;
    }
    const spin = document.createElement('div');
    spin.className = 'spinner';
    body.appendChild(spin);
    try {
      const objectUrl = await getStatusObjectUrl(s, controller.signal);
      if (renderId !== statusViewerRenderId ||
        $('statusViewerOverlay').classList.contains('hidden')) return;
      activeStatusObjectUrl = objectUrl;
      body.replaceChildren();
      if (s.type === 'image') {
        const img = document.createElement('img');
        img.decoding = 'async';
        img.alt = s.caption || 'Status Foto';
        img.onload = () => {
          if (renderId !== statusViewerRenderId) return;
          const ratio = img.naturalWidth / Math.max(1, img.naturalHeight);
          if (ratio > 1.15) stage?.classList.add('is-landscape');
          // Foto yang rasionya dekat dengan bingkai (3:4 s.d. 5:4) diisi penuh
          // seperti WhatsApp Web; sisanya tetap utuh dengan latar blur.
          img.classList.toggle('is-cover', ratio > 0.62 && ratio < 1.25);
        };
        img.src = objectUrl;
        body.appendChild(img);
        body.style.setProperty('--sv-media-bg', `url("${objectUrl}")`);
        backdrop.style.backgroundImage = `url("${objectUrl}")`;
        statusTimerDuration = 5500;
        startStatusProgressLoop(renderId);
      } else if (s.type === 'video') {
        const video = document.createElement('video');
        video.src = objectUrl;
        video.controls = false;
        video.autoplay = true;
        video.playsInline = true;
        video.preload = 'auto';
        activeStatusMediaEl = video;
        muteBtn.classList.remove('hidden');
        pauseBtn.classList.remove('hidden');

        const timePill = document.createElement('div');
        timePill.id = 'statusMediaTimeLabel';
        timePill.className = 'status-fs-video-time';
        timePill.textContent = '0:00';

        video.addEventListener('loadedmetadata', () => {
          if (renderId !== statusViewerRenderId) return;
          if (video.videoWidth > video.videoHeight * 1.15) {
            stage?.classList.add('is-landscape');
          }
        });
        video.addEventListener('play', () => { statusPaused = false; updateStatusControlIcons(); });
        video.addEventListener('pause', () => { statusPaused = true; updateStatusControlIcons(); });
        video.addEventListener('volumechange', updateStatusControlIcons);
        video.addEventListener('ended', () => {
          if (renderId === statusViewerRenderId) advanceStatusViewer();
        });
        body.append(video, timePill);
        updateStatusControlIcons();
        startStatusProgressLoop(renderId);
        video.play().catch(() => {
          statusPaused = true;
          updateStatusControlIcons();
        });
      } else if (s.type === 'audio') {
        const card = document.createElement('div');
        card.className = 'status-text-card status-audio-card';

        const av = document.createElement('div');
        av.className = 'status-audio-avatar';
        av.textContent = initials(name);
        av.style.background = avatarColor(s.participant || s.id);
        if (s.participant) applyAvatarImage(av, s.participant);
        const avWrap = document.createElement('div');
        avWrap.className = 'status-audio-avatar-wrap';
        avWrap.appendChild(av);

        const label = document.createElement('div');
        label.className = 'status-audio-title';
        label.textContent = 'Status suara';
        const who = document.createElement('div');
        who.className = 'status-audio-name';
        who.textContent = name || '';

        const BARS = 44;
        const wave = document.createElement('div');
        wave.className = 'status-audio-wave';
        wave.setAttribute('role', 'slider');
        wave.setAttribute('aria-label', 'Posisi audio');
        wave.tabIndex = 0;
        const barEls = [];
        for (let i = 0; i < BARS; i++) {
          const bar = document.createElement('span');
          const h = 22 + Math.round(Math.abs(Math.sin(i * 1.7) * Math.cos(i * 0.6)) * 60);
          bar.style.setProperty('--h', `${h}%`);
          wave.appendChild(bar);
          barEls.push(bar);
        }

        const timer = document.createElement('div');
        timer.id = 'statusMediaTimeLabel';
        timer.className = 'status-audio-timer';
        timer.textContent = '0:00';

        const bigPlay = document.createElement('button');
        bigPlay.type = 'button';
        bigPlay.className = 'status-audio-play';
        bigPlay.setAttribute('aria-label', 'Putar atau jeda');

        const audio = document.createElement('audio');
        audio.src = objectUrl;
        audio.controls = false;
        audio.autoplay = true;
        audio.preload = 'auto';
        audio.className = 'hidden';
        activeStatusMediaEl = audio;
        muteBtn.classList.remove('hidden');
        pauseBtn.classList.remove('hidden');

        const paintBars = () => {
          const dur = audio.duration;
          const ratio = Number.isFinite(dur) && dur > 0 ? audio.currentTime / dur : 0;
          const upto = Math.floor(ratio * BARS);
          barEls.forEach((b, i) => b.classList.toggle('is-played', i < upto));
          card.classList.toggle('is-playing', !audio.paused);
          bigPlay.innerHTML = audio.paused ? STATUS_ICO_PLAY : STATUS_ICO_PAUSE;
        };
        bigPlay.onclick = (e) => {
          e.stopPropagation();
          if (audio.paused) audio.play().catch(() => {}); else audio.pause();
        };
        const seekTo = (clientX) => {
          const r = wave.getBoundingClientRect();
          if (!r.width || !Number.isFinite(audio.duration)) return;
          audio.currentTime = Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * audio.duration;
          paintBars();
        };
        wave.addEventListener('click', (e) => { e.stopPropagation(); seekTo(e.clientX); });
        wave.addEventListener('keydown', (e) => {
          if (e.key === 'ArrowRight') { audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 2); e.stopPropagation(); }
          if (e.key === 'ArrowLeft') { audio.currentTime = Math.max(0, audio.currentTime - 2); e.stopPropagation(); }
        });
        card.addEventListener('click', (e) => { if (e.target.closest('.status-audio-wave, .status-audio-play')) e.stopPropagation(); });

        audio.addEventListener('play', () => { statusPaused = false; updateStatusControlIcons(); paintBars(); });
        audio.addEventListener('pause', () => { statusPaused = true; updateStatusControlIcons(); paintBars(); });
        audio.addEventListener('timeupdate', paintBars);
        audio.addEventListener('volumechange', updateStatusControlIcons);
        audio.addEventListener('ended', () => {
          if (renderId === statusViewerRenderId) advanceStatusViewer();
        });
        paintBars();
        // gelombang asli dari audio (opsional, jika bisa di-decode)
        (async () => {
          try {
            const blob = await (await fetch(objectUrl)).blob();
            const buffer = await decodeStatusAudio(blob);
            if (renderId !== statusViewerRenderId) return;
            const peaks = computeAudioPeaks(buffer, BARS);
            barEls.forEach((b, i) => b.style.setProperty('--h', `${Math.round(peaks[i] * 100)}%`));
          } catch (_) { /* pakai pola bawaan */ }
        })();
        card.append(avWrap, who, label, wave, timer, bigPlay, audio);

        body.appendChild(card);
        backdrop.style.backgroundColor = '#0D2922';
        updateStatusControlIcons();
        startStatusProgressLoop(renderId);
        audio.play().catch(() => {
          statusPaused = true;
          updateStatusControlIcons();
        });
      }

      if (s.caption) {
        capEl.textContent = s.caption;
        capEl.classList.remove('hidden');
      }
      prefetchNextStatusMedia();
    } catch (err) {
      if (err?.name === 'AbortError' || renderId !== statusViewerRenderId) return;
      body.replaceChildren();
      const errorBox = document.createElement('div');
      errorBox.className = 'status-fs-error';
      errorBox.textContent = err.message || 'Gagal memuat status.';
      body.appendChild(errorBox);
    } finally {
      if (activeStatusRequestController === controller) {
        activeStatusRequestController = null;
      }
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && !$('statusViewerOverlay').classList.contains('hidden')) {
      setStatusPaused(true, { flash: false });
    }
  });
  window.addEventListener('pagehide', closeFullscreenStatusViewer);
  async function loadChannels() {
    try {
      const data = await api('/api/channels');
      state.channels = data.channels || [];
      renderListColumn();
    } catch {}
  }

  async function unfollowChannel(jid, name) {
    if (!confirm('Berhenti mengikuti ' + name + '?')) return;
    const accountId = state.activeAccountId;
    try {
      await api('/api/channels/unfollow', { method: 'POST', body: { jid } });
    } catch (err) {
      showToast(err.message);
      return;
    }
    if (accountId !== state.activeAccountId) return;
    state.channels = state.channels.filter((channel) => channel.id !== jid);
    if (state.activeJid === jid) {
      state.activeJid = null;
      accountActiveChats.delete(accountId);
      $('activeChatContainer').classList.add('hidden');
      $('emptyChatState').classList.remove('hidden');
    }
    renderListColumn();
    showToast('Berhenti mengikuti saluran');
  }

  async function loadCommunities() {
    const grid = $('communityGrid');
    grid.innerHTML = '';
    try {
      const data = await api('/api/communities');
      state.communities = data.communities || [];
      if (!state.communities.length) {
        const empty = document.createElement('div');
        empty.className = 'card muted';
        empty.textContent = 'Belum ada komunitas yang terdeteksi di akun ini.';
        grid.appendChild(empty);
        return;
      }
      for (const cm of state.communities) {
        const card = document.createElement('div');
        card.className = 'item-card';
        const head = document.createElement('div');
        head.className = 'row-gap';
        const av = document.createElement('div');
        av.className = 'avatar avatar-md';
        av.style.background = avatarColor(cm.id);
        av.textContent = initials(cm.subject);
        const meta = document.createElement('div');
        const title = document.createElement('div');
        title.className = 'card-title';
        title.textContent = cm.subject || cm.id;
        const sub = document.createElement('div');
        sub.className = 'muted text-sm';
        sub.textContent = `${cm.size || 0} anggota`;
        meta.append(title, sub);
        head.append(av, meta);

        const desc = document.createElement('p');
        desc.className = 'muted text-sm';
        desc.textContent = cm.desc || (cm.isCommunity ? 'Komunitas Utama' : 'Grup dalam Komunitas');

        const btn = document.createElement('button');
        btn.className = 'btn btn-ghost btn-sm';
        btn.textContent = 'Buka Percakapan';
        btn.onclick = () => {
          switchTab('chats');
          selectChat(cm.id);
        };

        card.append(head, desc, btn);
        grid.appendChild(card);
      }
    } catch (err) { showToast(err.message); }
  }

  // === Sticker Studio & Scheduler ===
  const stickerSettingsFields = [
    ['stickerPackname', 'packname'],
    ['stickerAuthor', 'author'],
    ['audioStkPackname', 'audioPackname'],
    ['audioStkAuthor', 'audioAuthor'],
  ];
  let stickerSettingsLoaded = false;
  let stickerSettingsSaveTimer = null;
  let stickerSettingsSaveQueue = Promise.resolve();
  let stickerSettingsRevision = 0;

  function readStickerSettingsFields() {
    return Object.fromEntries(stickerSettingsFields.map(([id, key]) => [
      key,
      $(id).value.trim().slice(0, 64) || 'WA Lite',
    ]));
  }

  async function loadStickerStudioSettings() {
    if (stickerSettingsLoaded) return;
    try {
      const data = await api('/api/sticker-settings');
      const settings = data.settings || {};
      for (const [id, key] of stickerSettingsFields) {
        $(id).value = settings[key] || 'WA Lite';
      }
      stickerSettingsLoaded = true;
      $('stickerSettingsStatus').textContent = 'Tersimpan';
    } catch (err) {
      $('stickerSettingsStatus').textContent = 'Gagal memuat';
      showToast(`Gagal memuat metadata stiker: ${err.message}`);
    }
  }

  async function persistStickerSettingsNow() {
    if (!stickerSettingsLoaded) return;
    clearTimeout(stickerSettingsSaveTimer);
    stickerSettingsSaveTimer = null;
    const payload = readStickerSettingsFields();
    const revision = ++stickerSettingsRevision;
    $('stickerSettingsStatus').textContent = 'Menyimpan...';
    const saveTask = stickerSettingsSaveQueue
      .catch(() => {})
      .then(() => api('/api/sticker-settings', {
        method: 'POST',
        body: payload,
      }));
    stickerSettingsSaveQueue = saveTask.then(() => {
      if (revision === stickerSettingsRevision) {
        $('stickerSettingsStatus').textContent = 'Tersimpan';
      }
    }).catch((err) => {
      if (revision === stickerSettingsRevision) {
        $('stickerSettingsStatus').textContent = 'Gagal menyimpan';
        showToast(`Metadata stiker gagal disimpan: ${err.message}`);
      }
    });
    await stickerSettingsSaveQueue;
  }

  function scheduleStickerSettingsSave() {
    if (!stickerSettingsLoaded) return;
    clearTimeout(stickerSettingsSaveTimer);
    $('stickerSettingsStatus').textContent = 'Menyimpan...';
    stickerSettingsSaveTimer = setTimeout(() => {
      persistStickerSettingsNow();
    }, 400);
  }

  function drawStickerCanvas() {

    const canvas = $('stickerCanvas');
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, 512, 512);
    const img = state.stickerImageObj;
    if (!img) return;
    const mode = $('stickerMode').value;
    const scale = mode === 'cover' ? Math.max(512 / img.width, 512 / img.height) : Math.min(512 / img.width, 512 / img.height);
    const dw = img.width * scale;
    const dh = img.height * scale;
    ctx.drawImage(img, (512 - dw) / 2, (512 - dh) / 2, dw, dh);
  }

  let stickerContextMenuBound = false;

  function closeStickerContextMenu() {
    $('stickerContextMenu').classList.add('hidden');
  }

  function openStickerContextMenu(event, items) {
    event.preventDefault();
    event.stopPropagation();
    const menu = $('stickerContextMenu');
    menu.replaceChildren();

    for (const item of items) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'sticker-context-action';
      button.setAttribute('role', 'menuitem');
      button.textContent = item.label;
      button.onclick = async () => {
        closeStickerContextMenu();
        try {
          await item.action();
        } catch (err) {
          showToast(err.message || 'Aksi stiker gagal.');
        }
      };
      menu.appendChild(button);
    }

    menu.classList.remove('hidden');
    const rect = menu.getBoundingClientRect();
    const x = Math.max(8, Math.min(event.clientX, innerWidth - rect.width - 8));
    const y = Math.max(8, Math.min(event.clientY, innerHeight - rect.height - 8));
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;

    if (!stickerContextMenuBound) {
      stickerContextMenuBound = true;
      document.addEventListener('pointerdown', (e) => {
        if (!menu.contains(e.target)) closeStickerContextMenu();
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeStickerContextMenu();
      });
    }
  }

  function createStickerActionButton(label, title, handler, danger = false) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = danger ? 'stk-local-action is-danger' : 'stk-local-action';
    button.innerHTML = label;
    button.title = title;
    button.setAttribute('aria-label', title);
    button.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      button.disabled = true;
      try { await handler(); }
      catch (error) { showToast(error.message || 'Aksi stiker gagal.'); }
      finally { if (button.isConnected) button.disabled = false; }
    });
    return button;
  }

  let currentStickerAudio = null;
  let stickerAudioRequest = 0;

  function disposeStickerAudio(audio) {
    if (!audio) return;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    if (audio.dataset.objectUrl) {
      URL.revokeObjectURL(audio.dataset.objectUrl);
      delete audio.dataset.objectUrl;
    }
  }

  function createStickerAudioButton(stickerId, { isLocal = false } = {}) {
    const audioKey = isLocal ? `local:${stickerId}` : `wa:${stickerId}`;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'stk-audio-play';
    button.setAttribute('aria-label', 'Dengarkan audio stiker');
    button.title = 'Dengarkan audio stiker';
    const setPlaying = (playing) => {
      button.innerHTML = playing
        ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5h3v14H8zM15 5h3v14h-3z"/></svg>'
        : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 10v4h4l5 4V6l-5 4H4z"/><path d="M16 9a5 5 0 0 1 0 6M18.5 6.5a9 9 0 0 1 0 11"/></svg>';
      button.setAttribute('aria-label', playing ? 'Jeda audio stiker' : 'Dengarkan audio stiker');
      button.title = playing ? 'Jeda audio stiker' : 'Dengarkan audio stiker';
    };
    setPlaying(false);
    button.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (button.disabled) return;
      button.disabled = true;
      let requestId = null;
      try {
        const active = currentStickerAudio;
        if (active?.dataset.stickerId === audioKey) {
          if (active.paused) {
            await active.play();
            if (currentStickerAudio === active) setPlaying(true);
          } else {
            active.pause();
            setPlaying(false);
          }
          return;
        }
        requestId = ++stickerAudioRequest;
        if (active) {
          currentStickerAudio = null;
          disposeStickerAudio(active);
        }
        const accountId = state.activeAccountId || '';
        const url = isLocal
          ? `/api/stickers/${encodeURIComponent(stickerId)}/audio`
          : `/api/wa-stickers/${encodeURIComponent(stickerId)}/audio?accountId=${encodeURIComponent(accountId)}`;
        const response = await requestFetch(url, {
          cache: 'no-store',
          headers: (!isLocal && accountId) ? { 'X-Account-Id': accountId } : {},
        });
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data.error || `Audio gagal dimuat (HTTP ${response.status}).`);
        }
        const blob = await response.blob();
        if (!blob.size || !blob.type.startsWith('audio/')) {
          throw new Error('Server tidak mengirim data audio yang valid.');
        }
        const head = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
        if (String.fromCharCode(...head) !== 'OggS') {
          throw new Error('Format audio stiker tidak valid.');
        }
        if (requestId !== stickerAudioRequest) return;
        const objectUrl = URL.createObjectURL(
          new Blob([blob], { type: 'audio/ogg; codecs=opus' })
        );
        const audio = new Audio(objectUrl);
        audio.preload = 'auto';
        audio.dataset.stickerId = audioKey;
        audio.dataset.objectUrl = objectUrl;
        currentStickerAudio = audio;
        audio.onended = () => {
          if (currentStickerAudio === audio) currentStickerAudio = null;
          setPlaying(false);
          disposeStickerAudio(audio);
        };
        audio.onpause = () => {
          if (currentStickerAudio === audio) setPlaying(false);
        };
        audio.onerror = () => {
          if (currentStickerAudio === audio) {
            currentStickerAudio = null;
            setPlaying(false);
            disposeStickerAudio(audio);
            showToast('Audio stiker gagal diputar.');
          }
        };
        await audio.play();
        if (currentStickerAudio === audio) setPlaying(true);
      } catch (error) {
        setPlaying(false);
        if (requestId === null || requestId === stickerAudioRequest) {
          if (error?.name !== 'AbortError' && error?.name !== 'NotAllowedError') {
            showToast(error.message || 'Audio stiker gagal diputar.');
          }
        }
      } finally {
        button.disabled = false;
      }
    });
    return button;
  }



  function bindStickerContextMenu(element, items) {
    element.addEventListener('contextmenu', (event) => {
      openStickerContextMenu(event, items);
    });
  }

  async function addWaStickerToLocal(stickerId) {
    const accountId = state.activeAccountId;
    const url = `/api/wa-stickers/${encodeURIComponent(stickerId)}/save-local?accountId=${encodeURIComponent(accountId || '')}`;
    const result = await api(url, { method: 'POST' });
    const message = result.saved?.upgradedAudio
      ? 'Audio stiker berhasil ditambahkan ke lokal'
      : result.alreadySaved
        ? 'Stiker ini sudah ada di koleksi lokal'
        : result.visualOnly
          ? 'Versi visual disimpan. Audio aslinya tidak tersedia.'
          : result.saved?.hasAudio
            ? 'Stiker audio berhasil ditambahkan ke lokal'
            : 'Stiker berhasil ditambahkan ke lokal';
    showToast(message);
    await loadStickerCollection();
    if (!$('stickerPickerPopover').classList.contains('hidden')
      && stickerPickerTab === 'wa') {
      renderStickerPicker('wa');
    }
  }

  async function removeLocalSticker(stickerId) {
    await api(`/api/stickers/${encodeURIComponent(stickerId)}`, {
      method: 'DELETE',
    });
    showToast('Stiker dihapus dari lokal');
    await loadStickerCollection();
    if (!$('stickerPickerPopover').classList.contains('hidden')
      && stickerPickerTab === 'local') {
      renderStickerPicker('local');
    }
  }


  async function removeWaSticker(stickerId) {
    if (!confirm('Hapus stiker tersimpan ini?')) return;
    const result = await api('/api/wa-stickers/' + encodeURIComponent(stickerId), {
      method: 'DELETE',
    });
    showToast(result.synced
      ? 'Stiker dihapus dari favorit WhatsApp'
      : 'Stiker dihapus dari daftar aplikasi ini');
    await loadWaStickerCollection();
    const popover = $('stickerPickerPopover');
    if (!popover.classList.contains('hidden') && stickerPickerTab === 'wa') {
      await renderStickerPicker('wa');
    }
  }

  function createWaDeleteButton(stickerId) {
    const button = createStickerActionButton('&times;', 'Hapus stiker',
      () => removeWaSticker(stickerId), true);
    button.classList.add('stk-wa-del');
    return button;
  }

  async function loadWaStickerCollection() {
    const grid = $('waStickerCollectionGrid');
    if (!grid) return;
    grid.innerHTML = '';
    try {
      const data = await api('/api/wa-stickers');
      const list = data.stickers || [];
      if (!list.length) {
        const empty = document.createElement('div');
        empty.className = 'muted text-sm';
        empty.textContent = 'Belum ada stiker WhatsApp tersinkron. Klik "Sinkronkan Stiker WA" untuk menarik stiker tersimpan.';
        grid.appendChild(empty);
        return;
      }
      for (const s of list) {
        const card = document.createElement('div');
        card.className = 'stk-card';
        bindStickerContextMenu(card, [{
          label: 'Tambah ke lokal',
          action: () => addWaStickerToLocal(s.id),
        }, {
          label: 'Hapus stiker',
          action: () => removeWaSticker(s.id),
        }]);
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.src = `/api/wa-stickers/${encodeURIComponent(s.id)}/image?accountId=${encodeURIComponent(state.activeAccountId || '')}`;
        img.alt = 'Stiker WA';
        img.title = 'Klik untuk kirim | Klik kanan: tambah ke lokal';
        img.onclick = async () => {
          const targetJid = $('toolsTargetChat').value || state.activeJid;
          if (!targetJid) return showToast('Pilih chat tujuan dulu.');
          try {
            await api(`/api/wa-stickers/${encodeURIComponent(s.id)}/send`, {
              method: 'POST',
              body: { jid: targetJid },
            });
            showToast('Stiker WA terkirim');
          } catch (err) { showToast(err.message); }
        };
        const badge = document.createElement('div');
        badge.className = 'muted text-xs text-center';
        badge.textContent = s.isFavorite ? 'Favorit WA' : 'Terbaru WA';
        card.append(img, badge);
        if (s.hasAudio) card.appendChild(createStickerAudioButton(s.id));
        card.appendChild(createStickerActionButton('+', 'Tambah ke lokal', () => addWaStickerToLocal(s.id)));
        card.appendChild(createWaDeleteButton(s.id));
        grid.appendChild(card);
      }
    } catch {}
  }

  let stickerPickerTab = 'wa';

  async function renderStickerPicker(tab = stickerPickerTab) {
    stickerPickerTab = tab;
    $('btnStkTabWa').classList.toggle('active', tab === 'wa');
    $('btnStkTabLocal').classList.toggle('active', tab === 'local');
    const grid = $('stickerPickerGrid');
    grid.innerHTML = '<div class="muted text-sm" style="grid-column:1/-1;padding:18px;text-align:center;">Memuat stiker...</div>';

    try {
      if (tab === 'wa') {
        const data = await api('/api/wa-stickers');
        const list = data.stickers || [];
        grid.replaceChildren();
        if (!list.length) {
          const empty = document.createElement('div');
          empty.className = 'muted text-sm';
          empty.style.cssText = 'grid-column:1/-1;padding:22px 12px;text-align:center;';
          empty.textContent = 'Belum ada stiker WhatsApp tersinkron. Klik "Sinkronkan" di kanan atas.';
          grid.appendChild(empty);
          return;
        }

        for (const s of list) {
          const btn = document.createElement('button');
          btn.className = 'stk-pick-item';
          btn.title = 'Klik untuk kirim | Klik kanan: tambah ke lokal';
          bindStickerContextMenu(btn, [{
            label: 'Tambah ke lokal',
            action: () => addWaStickerToLocal(s.id),
          }, {
            label: 'Hapus stiker',
            action: () => removeWaSticker(s.id),
          }]);

          const img = document.createElement('img');
          img.loading = 'lazy';
          img.src = `/api/wa-stickers/${encodeURIComponent(s.id)}/image?accountId=${encodeURIComponent(state.activeAccountId || '')}`;
          img.alt = 'Stiker WhatsApp';
          btn.appendChild(img);
          btn.appendChild(createStickerActionButton('+', 'Tambah ke lokal', () => addWaStickerToLocal(s.id)));
          btn.appendChild(createWaDeleteButton(s.id));

          if (s.hasAudio) {
            btn.appendChild(createStickerAudioButton(s.id));
          } else if (s.isFavorite) {
            const dot = document.createElement('span');
            dot.className = 'stk-fav-dot';
            dot.title = 'Favorit WA';
            btn.appendChild(dot);
          }

          btn.onclick = async () => {
            if (!state.activeJid) return showToast('Pilih chat dulu.');
            const jid = state.activeJid;
            const accountId = state.activeAccountId;
            const pending = showPendingOutgoing(accountId, jid, 'Mengirim stiker...');
            try {
              const result = await api(`/api/wa-stickers/${encodeURIComponent(s.id)}/send`, {
                method: 'POST',
                body: { jid, quotedMsgId: state.replyTo?.id || null },
              });
              settlePendingOutgoing(pending, result.message);
              clearComposerContext();
              $('stickerPickerPopover').classList.add('hidden');
            } catch (err) {
              removePendingOutgoing(pending);
              showToast(err.message);
            }
          };
          grid.appendChild(btn);
        }
      } else {
        const data = await api('/api/stickers');
        const list = data.stickers || [];
        grid.replaceChildren();
        if (!list.length) {
          const empty = document.createElement('div');
          empty.className = 'muted text-sm';
          empty.style.cssText = 'grid-column:1/-1;padding:22px 12px;text-align:center;';
          empty.textContent = 'Koleksi stiker lokal masih kosong. Buat di Studio.';
          grid.appendChild(empty);
          return;
        }

        for (const s of list) {
          const btn = document.createElement('button');
          btn.className = 'stk-pick-item';
          btn.title = 'Klik untuk kirim · Klik kanan untuk hapus dari lokal';
          bindStickerContextMenu(btn, [{
            label: 'Hapus dari lokal',
            action: () => removeLocalSticker(s.id),
          }]);

          const img = document.createElement('img');
          img.loading = 'lazy';
          img.src = `/api/stickers/${encodeURIComponent(s.id)}/image`;
          img.alt = 'Stiker Lokal';
          btn.appendChild(img);

          if (s.hasAudio) {
            btn.appendChild(createStickerAudioButton(s.id, { isLocal: true }));
          }

          btn.appendChild(createStickerActionButton(
            '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2m3 0-.9 14H5.9L5 6m4 4v6m6-6v6"/></svg>',
            'Hapus dari lokal', () => removeLocalSticker(s.id), true
          ));

          btn.onclick = async () => {
            if (!state.activeJid) return showToast('Pilih chat dulu.');
            const jid = state.activeJid;
            const accountId = state.activeAccountId;
            const pending = showPendingOutgoing(accountId, jid, 'Mengirim stiker...');
            try {
              const result = await api('/api/send-sticker', {
                method: 'POST',
                body: {
                  jid,
                  stickerId: s.id,
                  packname: s.packname,
                  author: s.author,
                },
              });
              settlePendingOutgoing(pending, result.message);
              $('stickerPickerPopover').classList.add('hidden');
            } catch (err) {
              removePendingOutgoing(pending);
              showToast(err.message);
            }
          };
          grid.appendChild(btn);
        }
      }
    } catch (err) {
      grid.replaceChildren();
      showToast(err.message);
    }
  }
  async function syncWaStickersNow(btn) {
    if (btn) { btn.disabled = true; btn.textContent = 'Menyinkronkan...'; }
    try {
      const data = await api('/api/wa-stickers/sync', { method: 'POST' });
      const count = (data.stickers || []).length;
      showToast(count > 0 ? `${count} stiker WhatsApp berhasil disinkronkan` : 'Sinkronisasi selesai (belum ada stiker baru)');
      loadWaStickerCollection();
      if (!$('stickerPickerPopover').classList.contains('hidden')) {
        renderStickerPicker('wa');
      }
    } catch (err) {
      showToast(err.message);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = btn.id === 'btnSyncWaStickersPop' ? 'Sinkronkan' : 'Sinkronkan Stiker WA'; }
    }
  }

  async function loadStickerCollection() {
    loadWaStickerCollection();
    const grid = $('stickerCollectionGrid');
    grid.replaceChildren();
    try {
      const data = await api('/api/stickers');
      const list = data.stickers || [];
      if (!list.length) {
        const empty = document.createElement('div');
        empty.className = 'muted text-sm';
        empty.textContent = 'Belum ada stiker tersimpan.';
        grid.appendChild(empty);
        return;
      }

      for (const s of list) {
        const card = document.createElement('div');
        card.className = 'stk-card';
        card.style.position = 'relative';
        bindStickerContextMenu(card, [{
          label: 'Hapus dari lokal',
          action: () => removeLocalSticker(s.id),
        }]);

        const img = document.createElement('img');
        img.src = `/api/stickers/${encodeURIComponent(s.id)}/image`;
        img.title = s.hasAudio ? 'Audio Stiker — klik untuk kirim ke chat tujuan' : 'Klik untuk kirim ke chat tujuan';
        img.alt = 'Stiker Lokal';
        card.appendChild(img);
        if (s.hasAudio) {
          card.appendChild(createStickerAudioButton(s.id, { isLocal: true }));
        }
        img.onclick = async () => {
          const targetJid = $('toolsTargetChat').value || state.activeJid;
          if (!targetJid) return showToast('Pilih chat tujuan dulu.');
          const pending = showPendingOutgoing(
            state.activeAccountId,
            targetJid,
            'Mengirim stiker...'
          );
          try {
            const result = await api('/api/send-sticker', {
              method: 'POST',
              body: {
                jid: targetJid,
                stickerId: s.id,
                packname: s.packname,
                author: s.author,
              },
            });
            settlePendingOutgoing(pending, result.message);
            showToast('Stiker terkirim');
          } catch (err) {
            removePendingOutgoing(pending);
            showToast(err.message);
          }
        };

        const del = document.createElement('button');
        del.className = 'btn btn-ghost btn-sm full-width';
        del.textContent = 'Hapus';
        del.onclick = async () => {
          try {
            await removeLocalSticker(s.id);
          } catch (err) {
            showToast(err.message);
          }
        };

        card.append(img, del);
        grid.appendChild(card);
      }
    } catch (err) {
      grid.replaceChildren();
      showToast(err.message);
    }
  }
  async function loadSchedules() {
    const list = $('scheduleList');
    list.innerHTML = '';
    try {
      const data = await api('/api/schedules');
      const items = data.schedules || [];
      if (!items.length) {
        const empty = document.createElement('div');
        empty.className = 'muted text-sm';
        empty.textContent = 'Belum ada pesan terjadwal.';
        list.appendChild(empty);
        return;
      }
      for (const s of items) {
        const row = document.createElement('div');
        row.className = 'list-row';
        const info = document.createElement('div');
        const title = document.createElement('div');
        title.style.fontWeight = '600';
        title.textContent = `${s.chatName}: ${s.text.slice(0, 60)}`;
        const sub = document.createElement('div');
        sub.className = 'muted text-sm';
        sub.textContent = `${new Date(s.sendAt).toLocaleString(window.WA_LOCALE || 'id-ID')} \u00B7 ${s.status}`;
        info.append(title, sub);
        const del = document.createElement('button');
        del.className = 'btn btn-danger btn-sm';
        del.textContent = 'Hapus';
        del.onclick = async () => {
          await api(`/api/schedules/${encodeURIComponent(s.id)}`, { method: 'DELETE' });
          loadSchedules();
        };
        row.append(info, del);
        list.appendChild(row);
      }
    } catch {}
  }

  async function loadGroupToolsPanel() {
    const root = $('groupToolsPanel');
    if (!root) return;
    const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[char]);
    const groups = state.chats.filter((chat) => chat.id?.endsWith('@g.us'));
    const activeGroup = state.activeJid?.endsWith('@g.us') ? state.activeJid : '';
    const selected = root.dataset.groupJid !== undefined
      ? root.dataset.groupJid
      : (activeGroup || groups[0]?.id || '');
    root.dataset.groupJid = selected;
    let config = { features: {}, tags: [] };
    let members = [];
    if (selected) {
      try {
        const [settings, group] = await Promise.all([
          api(`/api/group-tools?jid=${encodeURIComponent(selected)}`),
          api(`/api/group-tools/group?jid=${encodeURIComponent(selected)}`),
        ]);
        config = settings;
        members = group.participants || [];
      } catch (err) {
        config.error = err.message;
      }
    } else {
      config = await api('/api/group-tools');
    }
    const features = [
      ['hidetag', 'Hidetag', 'Mention anggota tanpa menampilkan daftar nama.'],
      ['tagall', 'Tagall', 'Mention seluruh anggota grup.'],
      ['tagadmin', 'Tagadmin', 'Mention admin grup saja.'],
      ['ftag', 'FTag', 'Gunakan daftar anggota pilihan.'],
      ['antidelete', 'Anti-Delete', 'Simpan teks pesan sebelum dihapus.'],
      ['antiedit', 'Anti-Edit', 'Simpan versi teks sebelum diedit.'],
    ];
    root.innerHTML = `
      <div class="group-tools-head">
        <div>
          <div class="card-title">Group tools</div>
          <p class="muted text-sm">Pengaturan per akun, dengan override untuk setiap grup.</p>
        </div>
        <span class="badge">${selected ? 'Grup dipilih' : 'Default akun'}</span>
      </div>
      <label class="group-tools-label">Target grup</label>
      <select id="groupToolsTarget" class="input">
        <option value="">Default semua chat</option>
        ${groups.map((group) => `<option value="${esc(group.id)}" ${group.id === selected ? 'selected' : ''}>${esc(group.name || group.id)}</option>`).join('')}
      </select>
      ${config.error ? `<p class="muted text-sm">${esc(config.error)}</p>` : ''}
      <div class="group-tools-grid">
        ${features.map(([key, title, desc]) => `
          <label class="group-tool-switch">
            <span><strong>${title}</strong><small>${desc}</small></span>
            <input type="checkbox" data-feature="${key}" ${config.features?.[key] ? 'checked' : ''}>
          </label>`).join('')}
      </div>
      <div class="group-tools-compose">
        <div class="card-title">Kirim mention</div>
        <textarea id="groupToolsMessage" class="input" rows="2"
          placeholder="Tulis pesan untuk anggota grup..."></textarea>
        <div class="group-tools-actions">
          <button class="btn btn-ghost btn-sm" data-send-feature="hidetag">Hidetag</button>
          <button class="btn btn-ghost btn-sm" data-send-feature="tagall">Tagall</button>
          <button class="btn btn-ghost btn-sm" data-send-feature="tagadmin">Tagadmin</button>
        </div>
      </div>
      <div class="group-tools-compose">
        <div class="card-title">FTag \u00B7 daftar anggota pilihan</div>
        <div class="group-tools-tag-create">
          <input id="groupToolsTagName" class="input" placeholder="Nama tag, mis. Tim inti">
          <button id="groupToolsSaveTag" class="btn btn-primary btn-sm">Simpan tag</button>
        </div>
        <div class="group-tools-members">
          ${members.map((member) => `
            <label><input type="checkbox" data-member="${esc(member.id)}">
              <span>${esc(member.name || member.id)}</span>
              ${member.admin ? '<small>Admin</small>' : ''}
            </label>`).join('')}
        </div>
        <div class="group-tools-tag-send">
          <select id="groupToolsTagSelect" class="input">
            <option value="">Pilih tag tersimpan</option>
            ${(config.tags || []).map((tag) => `<option value="${esc(tag.id)}">${esc(tag.name)} \u00B7 ${tag.members.length}</option>`).join('')}
          </select>
          <button class="btn btn-primary btn-sm" data-send-feature="ftag">Kirim FTag</button>
        </div>
        <div class="group-tools-saved-tags">
          ${(config.tags || []).map((tag) => `
            <span class="group-tools-tag">${esc(tag.name)}
              <button data-delete-tag="${esc(tag.id)}" title="Hapus tag">\u00D7</button>
            </span>`).join('')}
        </div>
      </div>`;
    $('groupToolsTarget').onchange = (event) => {
      root.dataset.groupJid = event.target.value;
      loadGroupToolsPanel();
    };
    root.querySelectorAll('[data-feature]').forEach((input) => {
      input.onchange = async () => {
        try {
          await api('/api/group-tools/feature', {
            method: 'PATCH',
            body: {
              feature: input.dataset.feature,
              enabled: input.checked,
              jid: selected || null,
            },
          });
          showToast(`${input.dataset.feature} ${input.checked ? 'aktif' : 'nonaktif'}`);
        } catch (err) {
          input.checked = !input.checked;
          showToast(err.message);
        }
      };
    });
    root.querySelectorAll('[data-send-feature]').forEach((button) => {
      button.onclick = async () => {
        const feature = button.dataset.sendFeature;
        if (!selected) return showToast('Pilih grup terlebih dahulu.');
        try {
          const result = await api('/api/group-tools/send', {
            method: 'POST',
            body: {
              jid: selected,
              feature,
              text: $('groupToolsMessage').value,
              tagId: feature === 'ftag' ? $('groupToolsTagSelect').value : null,
            },
          });
          showToast(`Mention terkirim ke ${result.count} anggota.`);
        } catch (err) {
          showToast(err.message);
        }
      };
    });
    $('groupToolsSaveTag').onclick = async () => {
      const name = $('groupToolsTagName').value.trim();
      const selectedMembers = [...root.querySelectorAll('[data-member]:checked')]
        .map((item) => item.dataset.member);
      try {
        await api('/api/group-tools/tag', {
          method: 'POST',
          body: { jid: selected, tag: { name, members: selectedMembers } },
        });
        showToast('FTag berhasil disimpan.');
        loadGroupToolsPanel();
      } catch (err) {
        showToast(err.message);
      }
    };
    root.querySelectorAll('[data-delete-tag]').forEach((button) => {
      button.onclick = async () => {
        try {
          await api(`/api/group-tools/tag/${encodeURIComponent(button.dataset.deleteTag)}?jid=${encodeURIComponent(selected)}`, {
            method: 'DELETE',
          });
          loadGroupToolsPanel();
        } catch (err) {
          showToast(err.message);
        }
      };
    });
  }

  async function loadPluginsList() {
    loadGroupToolsPanel();
    const grid = $('pluginList');

    grid.innerHTML = '';
    try {
      const data = await api('/api/plugins');
      const items = data.plugins || [];
      if (!items.length) {
        const empty = document.createElement('div');
        empty.className = 'card muted';
        empty.textContent = 'Belum ada plugin di folder plugins/.';
        grid.appendChild(empty);
        return;
      }
      for (const p of items) {
        const card = document.createElement('div');
        card.className = 'item-card';
        const head = document.createElement('div');
        head.className = 'row-between';
        const title = document.createElement('div');
        title.className = 'card-title';
        title.textContent = p.name;
        const ver = document.createElement('span');
        ver.className = 'badge';
        ver.textContent = `v${p.version}`;
        head.append(title, ver);

        const desc = document.createElement('p');
        desc.className = 'muted text-sm';
        desc.textContent = p.error ? `Error: ${p.error}` : p.description;

        const foot = document.createElement('div');
        foot.className = 'row-between';
        const file = document.createElement('code');
        file.textContent = p.file;
        const btn = document.createElement('button');
        btn.className = p.enabled ? 'btn btn-primary btn-sm' : 'btn btn-ghost btn-sm';
        btn.textContent = p.enabled ? 'Aktif' : 'Nonaktif';
        btn.onclick = async () => {
          try {
            await api(`/api/plugins/${encodeURIComponent(p.id)}/toggle`, { method: 'POST', body: { enabled: !p.enabled } });
            loadPluginsList();
            showToast(`Plugin ${p.name} ${!p.enabled ? 'diaktifkan' : 'dinonaktifkan'}`);
          } catch (err) { showToast(err.message); }
        };
        foot.append(file, btn);
        card.append(head, desc, foot);
        grid.appendChild(card);
      }
    } catch (err) { showToast(err.message); }
  }

  // === Custom UI & Settings ===
  const UI_KEY = 'walite_custom_ui_v2';
  const PRESETS = {
    carbon: { theme: 'dark', accent: '#2bd38a', bubbleOut: '#0f4d3c', bubbleIn: '#1a262d', bgChat: '#0c1317' },
    paper: { theme: 'light', accent: '#0b7d4f', bubbleOut: '#d3f3e0', bubbleIn: '#ffffff', bgChat: '#e8edef' },
  };

  function getSavedUi() {
    try { return JSON.parse(localStorage.getItem(UI_KEY) || '{}') || {}; } catch { return {}; }
  }

  function applyCustomUi(cfg) {
    const root = document.documentElement;
    if (cfg.theme) {
      root.setAttribute('data-theme', cfg.theme);
      localStorage.setItem('walite_theme', cfg.theme);
    }
    const setVar = (k, v) => { if (v) root.style.setProperty(k, v); else root.style.removeProperty(k); };
    setVar('--accent', cfg.accent);
    setVar('--bubble-out', cfg.bubbleOut);
    setVar('--bubble-in', cfg.bubbleIn);
    setVar('--bg-canvas', cfg.bgChat);
    setVar('--sidebar-width', cfg.sidebarWidth ? `${cfg.sidebarWidth}px` : '');
    setVar('--bubble-radius', cfg.bubbleRadius ? `${cfg.bubbleRadius}px` : '');
    root.style.fontSize = cfg.fontSize ? `${cfg.fontSize}px` : '';
    document.body.style.fontSize = cfg.fontSize ? `${cfg.fontSize}px` : '';
    document.body.classList.toggle('compact-mode', !!cfg.compact);

    let styleEl = document.getElementById('customUserCss');
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = 'customUserCss';
      document.head.appendChild(styleEl);
    }
    const wallCss = cfg.wallpaper
      ? `.messages-scroll { background-image: linear-gradient(var(--canvas-dim), var(--canvas-dim)), url("${cfg.wallpaper}") !important; background-size: cover !important; background-position: center !important; }\n`
      : '';
    styleEl.textContent = wallCss + (cfg.customCss || '');
  }

  function saveAndApplyUi(patch) {
    const next = { ...getSavedUi(), ...patch };
    localStorage.setItem(UI_KEY, JSON.stringify(next));
    applyCustomUi(next);
  }

  function syncSettingsInputs() {
    const c = getSavedUi();
    const isLight = (c.theme || document.documentElement.getAttribute('data-theme')) === 'light';
    const def = isLight ? PRESETS.paper : PRESETS.carbon;
    const accent = c.accent || def.accent;
    const bOut = c.bubbleOut || def.bubbleOut;
    const bIn = c.bubbleIn || def.bubbleIn;
    const bg = c.bgChat || def.bgChat;
    $('uiAccent').value = accent;
    $('uiAccentHex').textContent = accent;
    $('uiBubbleOut').value = bOut;
    $('uiBubbleOutHex').textContent = bOut;
    $('uiBubbleIn').value = bIn;
    $('uiBubbleInHex').textContent = bIn;
    $('uiBgChat').value = bg;
    $('uiBgChatHex').textContent = bg;
    $('uiFontSize').value = c.fontSize || 14;
    $('uiFontSizeVal').textContent = String(c.fontSize || 14);
    $('uiSidebarWidth').value = c.sidebarWidth || 380;
    $('uiSidebarVal').textContent = String(c.sidebarWidth || 380);
    $('uiBubbleRadius').value = c.bubbleRadius || 14;
    $('uiRadiusVal').textContent = String(c.bubbleRadius || 14);
    $('uiCompactMode').checked = !!c.compact;
    $('uiCustomCss').value = c.customCss || '';
  }
  // === Compact Modals ===
  function openModal(id) {
    $('modalBackdrop').classList.remove('hidden');
    document.querySelectorAll('.modal').forEach((m) => m.classList.add('hidden'));
    $(id).classList.remove('hidden');
  }

  function closeModals() {
    $('modalBackdrop').classList.add('hidden');
    document.querySelectorAll('.modal').forEach((m) => m.classList.add('hidden'));
  }

  let contextTargetMsg = null;

  function openMsgContextMenu(m, x, y) {
    contextTargetMsg = m;
    const overlay = $('msgContextOverlay');
    const popup = $('msgContextPopup');
    $('ctxEditBtn').classList.toggle('hidden', !(m.fromMe && m.type === 'text'));
    $('ctxDeleteBtn').classList.toggle('hidden', !m.fromMe);
    const starredSet = getStarredSet();
    $('ctxStarLabel').textContent = starredSet.has(m.id) ? 'Hapus bintang' : 'Beri bintang';

    overlay.classList.remove('hidden');
    const pw = 270;
    const ph = 390;
    const left = Math.min(Math.max(10, x - pw + 20), window.innerWidth - pw - 10);
    const top = Math.min(Math.max(10, y), window.innerHeight - ph - 10);
    popup.style.left = `${left}px`;
    popup.style.top = `${top}px`;
  }

  function closeMsgContextMenu() {
    $('msgContextOverlay').classList.add('hidden');
    contextTargetMsg = null;
  }

  let contextTargetChat = null;
  let contextTargetChatEl = null;
  const DEFAULT_CHAT_LISTS = ['Kerja', 'Keluarga', 'Teman', 'Penting'];

  function getSavedCustomLists() {
    try {
      const arr = JSON.parse(localStorage.getItem('walite_custom_lists') || '[]');
      return Array.isArray(arr) ? arr : [];
    } catch { return []; }
  }

  function saveCustomListName(name) {
    const clean = String(name || '').trim().slice(0, 40);
    if (!clean) return null;
    const prev = getSavedCustomLists();
    if (!prev.includes(clean) && !DEFAULT_CHAT_LISTS.includes(clean)) {
      localStorage.setItem('walite_custom_lists', JSON.stringify([...prev, clean]));
    }
    return clean;
  }

  function renderChatListSubmenu(chat) {
    const sub = $('chatCtxListSub');
    sub.innerHTML = '';
    const allLists = [...new Set([...DEFAULT_CHAT_LISTS, ...getSavedCustomLists(), ...(Array.isArray(chat.lists) ? chat.lists : [])])];
    const activeSet = new Set(Array.isArray(chat.lists) ? chat.lists : []);

    for (const lname of allLists) {
      const b = document.createElement('button');
      b.className = 'ctx-item';
      const lbl = document.createElement('span');
      lbl.textContent = lname;
      b.appendChild(lbl);
      if (activeSet.has(lname)) {
        const chk = document.createElement('span');
        chk.className = 'ctx-sub-check';
        chk.textContent = '\u2713';
        b.appendChild(chk);
      }
      b.onclick = async (e) => {
        e.stopPropagation();
        const target = contextTargetChat;
        closeChatContextMenu();
        if (!target) return;
        try {
          const data = await api('/api/chat/list', { method: 'POST', body: { jid: target.id, listName: lname } });
          state.chats = data.chats || state.chats;
          renderListColumn();
          const nowIn = (data.chat?.lists || []).includes(lname);
          showToast(nowIn ? `Ditambahkan ke daftar "${lname}"` : `Dihapus dari daftar "${lname}"`);
        } catch (err) { showToast(err.message); }
      };
      sub.appendChild(b);
    }

    const sep = document.createElement('div');
    sep.className = 'ctx-sep';
    sub.appendChild(sep);

    const addBtn = document.createElement('button');
    addBtn.className = 'ctx-item';
    addBtn.textContent = '+ Buat daftar baru';
    addBtn.onclick = async (e) => {
      e.stopPropagation();
      const target = contextTargetChat;
      closeChatContextMenu();
      if (!target) return;
      const name = prompt('Nama daftar baru:');
      const clean = saveCustomListName(name);
      if (!clean) return;
      try {
        const data = await api('/api/chat/list', { method: 'POST', body: { jid: target.id, listName: clean } });
        state.chats = data.chats || state.chats;
        renderListColumn();
        showToast(`Ditambahkan ke daftar "${clean}"`);
      } catch (err) { showToast(err.message); }
    };
    sub.appendChild(addBtn);
  }

  function openChatContextMenu(chat, x, y, itemEl) {
    closeMsgContextMenu();
    if (contextTargetChatEl) contextTargetChatEl.classList.remove('ctx-open');
    contextTargetChat = chat;
    contextTargetChatEl = itemEl || null;
    if (contextTargetChatEl) contextTargetChatEl.classList.add('ctx-open');

    const isGroup = chat.isGroup || chat.id.endsWith('@g.us');
    const isMuted = chat.muteUntil === -1 || (chat.muteUntil && chat.muteUntil > Date.now());

    $('chatCtxArchiveLabel').textContent = chat.archived ? 'Keluarkan dari arsip' : 'Arsipkan chat';
    $('chatCtxMuteLabel').textContent = isMuted ? 'Notifikasi disenyapkan' : 'Senyapkan notifikasi';
    $('chatCtxUnmuteSep').classList.toggle('hidden', !isMuted);
    $('chatCtxUnmuteBtn').classList.toggle('hidden', !isMuted);
    $('chatCtxPinLabel').textContent = chat.pinned ? 'Lepas sematan chat' : 'Sematkan chat';
    $('chatCtxUnreadLabel').textContent = (chat.unreadCount || 0) > 0 ? 'Tandai sudah dibaca' : 'Tandai belum dibaca';
    $('chatCtxFavLabel').textContent = chat.favorite ? 'Hapus dari favorit' : 'Tambah ke favorit';
    $('chatCtxBlockLabel').textContent = isGroup ? 'Keluar dari grup' : 'Blokir';

    $('chatCtxMuteSub').classList.add('hidden');
    $('chatCtxListSub').classList.add('hidden');
    renderChatListSubmenu(chat);

    const overlay = $('chatContextOverlay');
    const popup = $('chatContextPopup');
    overlay.classList.remove('hidden');

    const pw = 246;
    const ph = 420;
    const left = Math.min(Math.max(10, x), window.innerWidth - pw - 10);
    const top = Math.min(Math.max(10, y), window.innerHeight - ph - 10);
    popup.style.left = `${left}px`;
    popup.style.top = `${top}px`;

    const flipSub = left + pw + 210 > window.innerWidth;
    $('chatCtxMuteSub').classList.toggle('flip-left', flipSub);
    $('chatCtxListSub').classList.toggle('flip-left', flipSub);
  }

  function closeChatContextMenu() {
    $('chatContextOverlay').classList.add('hidden');
    $('chatCtxMuteSub').classList.add('hidden');
    $('chatCtxListSub').classList.add('hidden');
    if (contextTargetChatEl) {
      contextTargetChatEl.classList.remove('ctx-open');
      contextTargetChatEl = null;
    }
    contextTargetChat = null;
  }

  function getStarredSet() {
    try { return new Set(JSON.parse(localStorage.getItem('walite_starred') || '[]')); } catch { return new Set(); }
  }

  function toggleStarredMsg(id) {
    const s = getStarredSet();
    if (s.has(id)) s.delete(id);
    else s.add(id);
    localStorage.setItem('walite_starred', JSON.stringify(Array.from(s)));
    return s.has(id);
  }

  async function openStickerInfo(m, blob, objUrl) {
    $('stkInfoImg').src = objUrl;
    $('stkInfoPack').textContent = 'Memuat info pack...';
    $('stkInfoAuthor').textContent = '';
    const actions = $('stkInfoActions');
    actions.innerHTML = '';

    const btnPng = document.createElement('button');
    btnPng.className = 'btn btn-ghost btn-sm';
    btnPng.textContent = 'Simpan PNG';
    btnPng.onclick = () => exportStickerAsPng(blob, `stiker-${m.id}.png`);
    actions.appendChild(btnPng);

    if (m.isAnimated) {
      const btnVid = document.createElement('button');
      btnVid.className = 'btn btn-ghost btn-sm';
      btnVid.textContent = 'Simpan Video';
      btnVid.onclick = () => exportAnimatedStickerAsVideo(blob, `stiker-${m.id}.webm`, btnVid);
      actions.appendChild(btnVid);
    }

    const dlWebp = document.createElement('a');
    dlWebp.href = objUrl;
    dlWebp.download = `stiker-${m.id}.webp`;
    dlWebp.className = 'btn btn-ghost btn-sm';
    dlWebp.textContent = 'Simpan WebP';
    actions.appendChild(dlWebp);

    openModal('modalStickerInfo');
    try {
      const meta = await api(`/api/sticker-meta/${encodeURIComponent(m.jid)}/${encodeURIComponent(m.id)}`);
      $('stkInfoPack').textContent = meta.packname || 'Tanpa Nama Pack';
      $('stkInfoAuthor').textContent = `Author: ${meta.author || '-'}`;
    } catch {
      $('stkInfoPack').textContent = 'Stiker WhatsApp';
      $('stkInfoAuthor').textContent = 'Metadata pack tidak tersedia';
    }
  }

  function openForwardModal(m) {
    state.forwardSource = m;
    $('forwardSearch').value = '';
    renderForwardList();
    openModal('modalForward');
  }

  function renderForwardList() {
    const q = $('forwardSearch').value.trim().toLowerCase();
    const list = $('forwardChatList');
    list.innerHTML = '';
    const filtered = state.chats.filter((c) => !q || (c.name || '').toLowerCase().includes(q));
    for (const c of filtered) {
      const row = document.createElement('div');
      row.className = 'list-row clickable';
      row.textContent = c.name || c.id;
      row.onclick = async () => {
        try {
          for (const source of [state.forwardSource].flat()) {
            await api('/api/forward', {
              method: 'POST',
              body: { fromJid: source.jid, msgId: source.id, toJid: c.id },
            });
          }
          exitSelectMode();
          closeModals();
          showToast(`Pesan diteruskan ke ${c.name || c.id}`);
        } catch (err) { showToast(err.message); }
      };
      list.appendChild(row);
    }
  }

  let currentContactInfo = null;

  // === Menu klik kanan grup ===
  const svg = (d) => `<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
  const GROUP_ICONS = {
    add: svg('<circle cx="9" cy="7" r="4"/><path d="M2 21v-2a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v2"/><path d="M19 8v6M22 11h-6"/>'),
    info: svg('<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>'),
    search: svg('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.35-4.35"/>'),
    select: svg('<rect x="3" y="3" width="18" height="18" rx="2"/><path d="m8 12 3 3 5-6"/>'),
    mute: svg('<path d="M13.73 21a2 2 0 0 1-3.46 0M6.26 6.26A6 6 0 0 0 6 8c0 7-3 9-3 9h14M18 13V8a6 6 0 0 0-9.33-5M1 1l22 22"/>'),
    timer: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
    theme: svg('<path d="M12 22a10 10 0 1 1 10-10c0 3-2 4-4 4h-2a2 2 0 0 0-1 3.7c.5.8-.5 2.3-3 2.3z"/><path d="M7.5 11h.01M10 7h.01M15 7h.01"/>'),
    heart: svg('<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21.2l8.8-8.8a5.5 5.5 0 0 0 0-7.8z"/>'),
    list: svg('<rect x="7" y="3" width="14" height="14" rx="2"/><path d="M3 7v12a2 2 0 0 0 2 2h12"/><circle cx="14" cy="8" r="2"/><path d="M10.5 14a3.5 3.5 0 0 1 7 0"/>'),
    close: svg('<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6M9 9l6 6"/>'),
    clear: svg('<circle cx="12" cy="12" r="10"/><path d="M8 12h8"/>'),
    export: svg('<path d="M12 4v11m-5-5 5 5 5-5M5 20h14"/>'),
    trash: svg('<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"/>'),
    leave: svg('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>'),
  };
  const CHAT_THEMES = [['Bawaan', ''], ['Hijau', 'rgba(37,211,102,.14)'], ['Biru', 'rgba(52,152,219,.16)'],
    ['Ungu', 'rgba(155,89,182,.16)'], ['Merah muda', 'rgba(232,67,147,.14)'], ['Jingga', 'rgba(230,126,34,.14)']];

  function chatThemes() {
    return JSON.parse(localStorage.getItem('walite_chat_theme') || '{}');
  }

  function applyChatTheme(jid) {
    $('messagesContainer').style.backgroundColor = chatThemes()[jid] || '';
  }

  function closeGroupMenu() {
    document.querySelector('.gmenu-layer')?.remove();
  }

  function closeChat() {
    exitSelectMode();
    closeChatFind();
    resetMentions();
    chatSelectionToken += 1;
    state.activeJid = null;
    state.messages = [];
    accountActiveChats.set(state.activeAccountId, null);
    $('activeChatContainer').classList.add('hidden');
    $('emptyChatState').classList.remove('hidden');
    renderListColumn();
  }

  function groupMenuItems(chat) {
    const jid = chat.id;
    const name = chat.name || jid;
    const openFirst = async () => { if (state.activeJid !== jid) await selectChat(jid); };
    const post = async (url, body, done) => {
      const data = await api(url, { method: 'POST', body });
      if (data.chats) state.chats = data.chats;
      renderListColumn();
      showToast(done);
    };
    const muted = chat.muteUntil === -1 || chat.muteUntil > Date.now();
    const lists = [...new Set([...DEFAULT_CHAT_LISTS, ...getSavedCustomLists(), ...(chat.lists || [])])];
    const addToList = (listName) => post('/api/chat/list', { jid, listName }, `Daftar "${listName}" diperbarui`);
    const mute = (durationMs, done) => post('/api/chat/mute', { jid, durationMs }, done);

    const items = [
      { icon: 'add', label: 'Tambah anggota', run: async () => {
        await openFirst();
        await openGroupModal();
        $('groupAddMemberRow').classList.remove('hidden');
        $('groupAddPhone').focus();
      } },
      { icon: 'info', label: 'Info grup', run: async () => { await openFirst(); await openGroupModal(); } },
      { icon: 'search', label: 'Cari', run: async () => { await openFirst(); await openChatFind(); } },
      { icon: 'select', label: 'Pilih pesan', run: async () => { await openFirst(); enterSelectMode(); } },
      { icon: 'mute', label: 'Senyapkan notifikasi', sub: [
        ...(muted ? [{ label: 'Bunyikan lagi', run: () => mute(null, 'Notifikasi dibunyikan kembali') }] : []),
        { label: '8 jam', run: () => mute(8 * 3600000, 'Disenyapkan 8 jam') },
        { label: '1 minggu', run: () => mute(7 * 86400000, 'Disenyapkan 1 minggu') },
        { label: 'Selalu', run: () => mute(-1, 'Disenyapkan') },
      ] },
      { icon: 'timer', label: 'Pesan sementara', sub: [['Mati', 0], ['24 jam', 86400], ['7 hari', 604800], ['90 hari', 7776000]]
        .map(([label, seconds]) => ({ label, run: () => post(
          '/api/chat/ephemeral', { jid, seconds }, `Pesan sementara: ${label}`) })) },
      { icon: 'theme', label: 'Tema obrolan', sub: CHAT_THEMES.map(([label, color]) => ({ label, run: () => {
        const themes = chatThemes();
        if (color) themes[jid] = color; else delete themes[jid];
        localStorage.setItem('walite_chat_theme', JSON.stringify(themes));
        if (state.activeJid === jid) applyChatTheme(jid);
      } })) },
      { icon: 'heart', label: chat.favorite ? 'Hapus dari favorit' : 'Tambah ke favorit', run: () => post(
        '/api/chat/favorite', { jid, favorite: !chat.favorite },
        chat.favorite ? 'Dihapus dari favorit' : 'Ditambahkan ke favorit') },
      { icon: 'list', label: 'Tambah ke daftar', sub: [
        ...lists.map((l) => ({ label: (chat.lists || []).includes(l) ? `${l} \u2713` : l, run: () => addToList(l) })),
        { label: '+ Buat daftar baru', run: () => {
          const clean = saveCustomListName(prompt('Nama daftar baru:'));
          return clean ? addToList(clean) : null;
        } },
      ] },
      { icon: 'close', label: 'Tutup obrolan', run: () => { if (state.activeJid === jid) closeChat(); } },
      null,
      { icon: 'clear', label: 'Bersihkan obrolan', run: async () => {
        if (!confirm(`Bersihkan semua pesan di obrolan "${name}"?`)) return;
        await post('/api/chat/clear', { jid }, 'Obrolan dibersihkan');
        accountMessageCache.delete(`${state.activeAccountId}::${jid}`);
        if (state.activeJid === jid) { state.messages = []; renderMessages(false); }
      } },
      { icon: 'leave', label: 'Keluar dari grup', run: async () => {
        if (!confirm(`Keluar dari grup "${name}"?`)) return;
        await post(`/api/group/${encodeURIComponent(jid)}/leave`, {}, 'Anda keluar dari grup');
      } },
    ];
    if (jid.endsWith('@g.us')) return items;

    // Chat pribadi: susunannya mengikuti menu WhatsApp untuk kontak.
    const byIcon = (icon) => items.find((item) => item?.icon === icon);
    return [
      { icon: 'info', label: 'Info kontak', run: async () => { await openFirst(); await openContactModal(jid, name); } },
      ...['search', 'select', 'timer', 'theme', 'heart', 'list'].map(byIcon),
      { icon: 'export', label: 'Ekspor obrolan', run: () => exportChat(jid, name) },
      byIcon('close'),
      null,
      byIcon('clear'),
      { icon: 'trash', label: 'Hapus obrolan', run: async () => {
        if (!confirm(`Hapus obrolan "${name}" secara permanen?`)) return;
        await post('/api/chat/delete', { jid }, 'Obrolan dihapus');
        accountMessageCache.delete(`${state.activeAccountId}::${jid}`);
        if (state.activeJid === jid) closeChat();
      } },
    ];
  }

  function openGroupMenu(chat, x, y) {
    closeGroupMenu();
    closeChatContextMenu();
    closeMsgContextMenu();
    const layer = document.createElement('div');
    layer.className = 'gmenu-layer';
    const menu = document.createElement('div');
    menu.className = 'gmenu';
    menu.setAttribute('role', 'menu');

    const button = (item) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'gmenu-item';
      b.setAttribute('role', 'menuitem');
      b.innerHTML = item.icon ? GROUP_ICONS[item.icon] : '';
      const label = document.createElement('span');
      label.textContent = item.label;
      b.append(label);
      if (item.run) {
        b.onclick = async () => {
          closeGroupMenu();
          try { await item.run(); } catch (err) { showToast(err.message); }
        };
      }
      return b;
    };

    for (const item of groupMenuItems(chat)) {
      if (!item) {
        menu.appendChild(document.createElement('hr'));
      } else if (!item.sub) {
        menu.appendChild(button(item));
      } else {
        const wrap = document.createElement('div');
        wrap.className = 'gmenu-wrap';
        const parent = button(item);
        parent.insertAdjacentHTML('beforeend', '<span class="gmenu-arrow">\u25B8</span>');
        const sub = document.createElement('div');
        sub.className = 'gmenu gmenu-sub';
        for (const child of item.sub) sub.appendChild(button(child));
        parent.onclick = () => wrap.classList.toggle('open');
        wrap.append(parent, sub);
        menu.appendChild(wrap);
      }
    }

    layer.appendChild(menu);
    layer.onmousedown = (e) => { if (e.target === layer) closeGroupMenu(); };
    layer.oncontextmenu = (e) => { e.preventDefault(); closeGroupMenu(); };
    document.body.appendChild(layer);
    const rect = menu.getBoundingClientRect();
    const left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8));
    menu.style.left = `${left}px`;
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;
    menu.classList.toggle('flip-left', left + rect.width + 200 > window.innerWidth);
  }

  // === Pilih pesan ===
  const selectedIds = new Set();
  let selecting = false;

  function refreshSelection() {
    for (const row of $('messagesList').children) {
      row.classList.toggle('msg-selected', selectedIds.has(row.dataset.msgId));
    }
    $('selectCount').textContent = `${selectedIds.size} dipilih`;
  }

  function enterSelectMode() {
    selecting = true;
    selectedIds.clear();
    $('selectBar').classList.remove('hidden');
    $('messagesList').classList.add('selecting');
    refreshSelection();
  }

  function exitSelectMode() {
    if (!selecting) return;
    selecting = false;
    selectedIds.clear();
    for (const { row } of messageRowCache.values()) row.classList.remove('msg-selected');
    $('selectBar').classList.add('hidden');
    $('messagesList').classList.remove('selecting');
  }

  function selectedMessages() {
    return state.messages.filter((m) => selectedIds.has(m.id) && m.type !== 'system');
  }

  function bindGroupMenu() {
    $('activeChatContainer').addEventListener('contextmenu', (e) => {
      if (!state.activeJid || state.activeJid.endsWith('@newsletter') || selecting) return;
      if (e.target.closest('.msg-bubble, input, textarea, a, .chat-find') || String(getSelection())) return;
      const chat = state.chats.find((c) => c.id === state.activeJid);
      if (!chat) return;
      e.preventDefault();
      openGroupMenu(chat, e.clientX, e.clientY);
    });
    // Saat memilih, klik pada pesan hanya menandai (tidak membuka media/tautan).
    for (const type of ['click', 'contextmenu']) {
      $('messagesList').addEventListener(type, (e) => {
        if (!selecting) return;
        e.preventDefault();
        e.stopPropagation();
        const row = e.target.closest('.msg-row');
        if (!row || row.classList.contains('system')) return;
        const id = row.dataset.msgId;
        if (selectedIds.has(id)) selectedIds.delete(id); else selectedIds.add(id);
        refreshSelection();
      }, true);
    }
    $('btnSelectCancel').onclick = exitSelectMode;
    $('btnSelectCopy').onclick = async () => {
      const list = selectedMessages();
      if (!list.length) return showToast('Pilih pesan dulu.');
      const chatName = $('chatHeaderName').textContent;
      const text = list.map((m) => `${messageSenderLabel(m, chatName)}: ${messageBodyText(m)}`).join('\n');
      try {
        await navigator.clipboard.writeText(text);
        showToast(`${list.length} pesan disalin`);
        exitSelectMode();
      } catch (err) { showToast(err.message); }
    };
    $('btnSelectForward').onclick = () => {
      const list = selectedMessages();
      if (!list.length) return showToast('Pilih pesan dulu.');
      openForwardModal(list);
    };
    $('btnSelectDelete').onclick = async () => {
      const list = selectedMessages().filter((m) => m.fromMe);
      if (!list.length) return showToast('Hanya pesan Anda yang bisa dihapus untuk semua.');
      if (!confirm(`Hapus ${list.length} pesan Anda untuk semua orang?`)) return;
      const jid = state.activeJid;
      exitSelectMode();
      try {
        for (const m of list) await api('/api/delete', { method: 'POST', body: { jid, msgId: m.id } });
        showToast('Pesan dihapus');
      } catch (err) { showToast(err.message); }
    };
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      closeGroupMenu();
      exitSelectMode();
    });
  }

  function formatPhonePretty(phone) {
    if (!phone) return 'Nomor tidak tersedia';
    const clean = String(phone).replace(/[^0-9]/g, '');
    if (clean.startsWith('62') && clean.length >= 10) {
      const rest = clean.slice(2);
      return `+62 ${rest.slice(0, 3)}-${rest.slice(3, 7)}-${rest.slice(7)}`;
    }
    return `+${clean}`;
  }

  const contactCache = new Map();
  let contactRequestSeq = 0;

  function renderContact(jid, info, loading) {
    currentContactInfo = info;
    const name = info.name || info.phone || '';
    const targetJid = info.pnJid || jid;
    const avatar = $('contactHeroAvatar');
    const avatarKey = `${state.activeAccountId}::${targetJid}`;
    if (avatar.dataset.avatarKey !== avatarKey || !avatar.querySelector('img')) {
      delete avatar.dataset.avatarKey;
      avatar.textContent = name ? initials(name) : '';
      avatar.style.background = avatarColor(jid);
      applyAvatarImage(avatar, targetJid);
    }
    $('contactHeroName').textContent = name || 'Memuat...';
    $('contactHeroPhone').textContent = info.phone ? formatPhonePretty(info.phone) : (loading ? 'Memuat...' : '');
    $('contactHeroAbout').textContent = info.about || '';
    $('contactHeroAbout').classList.toggle('hidden', !info.about);

    const msgs = state.activeJid === jid || state.activeJid === targetJid ? state.messages : [];
    const starredSet = getStarredSet();
    $('contactMediaCount').textContent = String(msgs.filter((m) => m.hasMedia || /https?:\/\//i.test(m.text || '')).length);
    $('contactStarredCount').textContent = String(msgs.filter((m) => starredSet.has(m.id)).length);

    const mutedSet = new Set(JSON.parse(localStorage.getItem('walite_muted') || '[]'));
    $('chkContactMute').checked = mutedSet.has(jid) || mutedSet.has(targetJid);
    const favorite = state.chats.some((chat) => (chat.id === jid || chat.id === targetJid) && chat.favorite);
    $('contactFavLabel').textContent = favorite ? 'Hapus dari favorit' : 'Tambah ke favorit';
    $('contactBlockLabel').textContent = `Blokir ${name || 'kontak'}`;
    $('contactReportLabel').textContent = `Laporkan ${name || 'kontak'}`;

    const groups = info.commonGroups || [];
    $('contactCommonCount').textContent = String(groups.length);
    const cgWrap = $('contactCommonGroups');
    cgWrap.innerHTML = '';
    for (const g of groups) {
      const row = document.createElement('div');
      row.className = 'member-item';
      row.style.cursor = 'pointer';
      const av = document.createElement('div');
      av.className = 'avatar avatar-md';
      av.style.background = avatarColor(g.id);
      av.textContent = initials(g.subject);
      applyAvatarImage(av, g.id);
      const meta = document.createElement('div');
      meta.className = 'member-meta';
      const n = document.createElement('div');
      n.className = 'member-name';
      n.textContent = g.subject;
      const sub = document.createElement('div');
      sub.className = 'muted text-sm';
      sub.textContent = `${g.size || 0} anggota`;
      meta.append(n, sub);
      row.append(av, meta);
      row.onclick = () => { closeModals(); switchTab('chats'); selectChat(g.id); };
      cgWrap.appendChild(row);
    }
    if (loading && !info.commonGroups) $('contactCommonCount').textContent = '...';
  }

  async function openContactModal(jid, hintName = '') {
    if (!jid || jid.endsWith('@g.us') || jid.endsWith('@newsletter')) return;
    openModal('modalContact');
    $('modalContact').querySelector('.group-drawer-body').scrollTop = 0;
    const seq = ++contactRequestSeq;
    const key = `${state.activeAccountId}::${jid}`;
    const known = contactCache.get(key);
    const chat = state.chats.find((c) => c.id === jid);
    renderContact(jid, known || { jid, pnJid: jid, name: hintName || chat?.name || '', phone: null }, !known);

    try {
      const info = await api(`/api/contact/${encodeURIComponent(jid)}`);
      contactCache.set(key, info);
      if (seq !== contactRequestSeq || key !== `${state.activeAccountId}::${jid}`) return;
      renderContact(jid, info, false);
    } catch (err) {
      if (seq === contactRequestSeq) showToast(err.message);
    }
  }

  async function openPhotoViewer(jid) {
    if (!jid) return;
    const accountId = state.activeAccountId;
    const preview = await fetchAvatarUrl(jid, accountId);
    if (!preview) return;
    const overlay = document.createElement('div');
    overlay.className = 'photo-viewer';
    const img = document.createElement('img');
    img.alt = 'Foto profil';
    img.src = preview;
    overlay.appendChild(img);
    const close = () => {
      overlay.remove();
      document.removeEventListener('keydown', onKey, true);
    };
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      close();
    };
    overlay.onclick = close;
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(overlay);
    try {
      const data = await api(`/api/avatar/${encodeURIComponent(jid)}?full=1`, { headers: { 'X-Account-Id': accountId } });
      if (data.url && overlay.isConnected) img.src = data.url;
    } catch {}
  }

  const LINK_PATTERN = /((?:https?:\/\/|www\.)[^\s<>"']+)/gi;

  // Pisahkan tanda baca / kurung penutup yang menempel di ujung tautan.
  function trimLink(raw) {
    let link = raw.replace(/[.,;:!?*_~\]}]+$/, '');
    while (link.endsWith(')') && link.split('(').length < link.split(')').length) {
      link = link.slice(0, -1).replace(/[.,;:!?]+$/, '');
    }
    return link;
  }

  function linkHref(link) {
    return /^www\./i.test(link) ? `https://${link}` : link;
  }

  // Jendela baru ditangani WhatsAppLite.exe dan dibuka di browser default.
  function openExternal(url) {
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  function createAnchor(url, className) {
    const a = document.createElement('a');
    a.className = className;
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      openExternal(url);
    };
    return a;
  }

  function setMessageText(el, text, mentions) {
    String(text || '').split(LINK_PATTERN).forEach((part, i) => {
      if (i % 2 === 0) return appendMentionText(el, part, mentions);
      const link = trimLink(part);
      const a = createAnchor(linkHref(link), 'msg-link');
      a.textContent = link;
      el.append(a);
      appendMentionText(el, part.slice(link.length), mentions);
    });
  }

  const linkPreviewRequests = new Map();

  function fetchLinkPreview(url) {
    if (!linkPreviewRequests.has(url)) {
      const request = api(`/api/link-preview?url=${encodeURIComponent(url)}`)
        .then((data) => data.preview || null)
        .catch(() => null);
      linkPreviewRequests.set(url, request);
      request.then((preview) => { if (!preview) linkPreviewRequests.delete(url); });
    }
    return linkPreviewRequests.get(url);
  }

  function fillLinkCard(card, url, preview) {
    card.replaceChildren();
    const image = preview.thumb ? `data:image/jpeg;base64,${preview.thumb}` : preview.image;
    if (image) {
      const img = document.createElement('img');
      img.alt = '';
      img.referrerPolicy = 'no-referrer';
      img.onerror = () => img.remove();
      img.src = image;
      card.append(img);
    }
    let host = url;
    try { host = new URL(url).hostname; } catch {}
    for (const [className, value] of [['link-card-title', preview.title],
      ['link-card-desc', preview.description], ['link-card-host', host]]) {
      if (!value) continue;
      const line = document.createElement('span');
      line.className = className;
      line.textContent = value;
      card.append(line);
    }
    card.classList.remove('hidden');
  }

  // Preview bawaan pesan dipakai langsung. Selain itu situs hanya dihubungi otomatis
  // untuk pesan sendiri; untuk pesan orang lain harus diklik agar IP tidak bocor.
  function buildLinkPreview(m, text) {
    const local = JSON.parse(localStorage.getItem('walite_local_priv') || '{}');
    const found = String(text || '').match(LINK_PATTERN)?.[0];
    if (!found || local.disableLinkPreview || m.pending) return null;
    const url = linkHref(trimLink(found));
    const card = createAnchor(url, 'link-card hidden');
    if (m.linkPreview?.title) {
      fillLinkCard(card, url, m.linkPreview);
      return card;
    }
    const loadPreview = () => fetchLinkPreview(url).then((preview) => {
      if (preview) fillLinkCard(card, url, preview);
      return preview;
    });
    if (m.fromMe) {
      loadPreview();
      return card;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'link-preview-btn';
    button.textContent = 'Tampilkan preview';
    button.onclick = async (e) => {
      e.stopPropagation();
      button.disabled = true;
      button.textContent = 'Memuat preview...';
      if (await loadPreview()) button.remove();
      else button.textContent = 'Preview tidak tersedia';
    };
    const wrap = document.createElement('div');
    wrap.append(card, button);
    return wrap;
  }

  function appendMentionText(el, text, mentions) {
    if (!text) return;
    if (!mentions?.length) {
      el.append(text);
      return;
    }
    const byLabel = new Map(mentions.map((x) => [x.label, x.jid]));
    const pattern = [...byLabel.keys()]
      .sort((a, b) => b.length - a.length)
      .map((label) => label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('|');
    for (const part of String(text || '').split(new RegExp(`(${pattern})`, 'g'))) {
      if (!part) continue;
      if (!byLabel.has(part)) {
        el.append(part);
        continue;
      }
      const tag = document.createElement('span');
      tag.className = 'mention';
      tag.textContent = part;
      tag.setAttribute('role', 'button');
      tag.tabIndex = 0;
      const open = (e) => {
        e.stopPropagation();
        openContactModal(byLabel.get(part), part.slice(1));
      };
      tag.onclick = open;
      tag.onkeydown = (e) => { if (e.key === 'Enter') open(e); };
      el.appendChild(tag);
    }
  }

  let currentGroupParticipants = [];
  let currentGroupInfo = null;

  let groupMembersExpanded = false;
  function renderGroupMembers() {
    const q = ($('groupMemberSearch').value || '').trim().toLowerCase();
    const list = $('groupMembersList');
    list.innerHTML = '';
    const filtered = q
      ? currentGroupParticipants.filter((p) => (p.name || '').toLowerCase().includes(q) || (p.id || '').toLowerCase().includes(q))
      : currentGroupParticipants;

    const rank = (p) => (p.admin === 'superadmin' ? 0 : p.admin ? 1 : 2);
    const sorted = [...filtered].sort((a, b) => rank(a) - rank(b));
    const limit = q || groupMembersExpanded ? sorted.length : 8;

    for (const p of sorted.slice(0, limit)) {
      const row = document.createElement('div');
      row.className = 'member-item';
      const av = document.createElement('div');
      av.className = 'avatar avatar-md';
      av.style.background = avatarColor(p.id);
      av.textContent = initials(p.name);
      applyAvatarImage(av, p.id);

      const meta = document.createElement('div');
      meta.className = 'member-meta';
      meta.style.cursor = 'pointer';
      const nameEl = document.createElement('div');
      nameEl.className = 'member-name';
      nameEl.textContent = p.name;
      meta.appendChild(nameEl);
      meta.onclick = () => openContactModal(p.id, p.name);
      av.style.cursor = 'pointer';
      av.onclick = () => openContactModal(p.id, p.name);

      row.append(av, meta);

      if (p.admin) {
        const badge = document.createElement('span');
        badge.className = 'member-admin-badge';
        badge.textContent = p.admin === 'superadmin' ? 'Pembuat' : 'Admin';
        row.appendChild(badge);
      }

      const kick = document.createElement('button');
      kick.className = 'btn btn-danger btn-sm member-kick';
      kick.textContent = 'Keluarkan';
      kick.onclick = async () => {
        if (!confirm(`Keluarkan ${p.name} dari grup?`)) return;
        try {
          await api(`/api/group/${encodeURIComponent(state.activeJid)}/participants`, {
            method: 'POST',
            body: { participants: [p.id], action: 'remove' },
          });
          showToast('Anggota dikeluarkan');
          openGroupModal();
        } catch (err) { showToast(err.message); }
      };
      row.appendChild(kick);
      list.appendChild(row);
    }
    if (sorted.length > limit) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'member-more';
      more.textContent = `Lihat semua (${sorted.length})`;
      more.onclick = () => { groupMembersExpanded = true; renderGroupMembers(); };
      list.appendChild(more);
    }
  }

  function formatEphemeralLabel(sec) {
    if (!sec) return 'Mati';
    if (sec === 86400) return '24 jam';
    if (sec === 604800) return '7 hari';
    if (sec === 7776000) return '90 hari';
    return `${Math.round(sec / 3600)} jam`;
  }

  async function openGroupModal() {
    if (!state.activeJid?.endsWith('@g.us')) return;
    openModal('modalGroup');
    $('groupSubjectEditRow').classList.add('hidden');
    $('groupDescEditRow').classList.add('hidden');
    $('groupAddMemberRow').classList.add('hidden');
    $('groupMemberSearchWrap').classList.add('hidden');
    $('groupPermBox').classList.add('hidden');
    $('groupMemberSearch').value = '';
    groupMembersExpanded = false;
    $('groupMembersList').innerHTML = '';

    try {
      const info = await api(`/api/group/${encodeURIComponent(state.activeJid)}`);
      currentGroupInfo = info;
      const subj = info.subject || 'Grup';
      const desc = (info.desc || '').trim();
      const count = String((info.participants || []).length);

      $('groupHeroAvatar').textContent = initials(subj);
      $('groupHeroAvatar').style.background = avatarColor(state.activeJid);
      applyAvatarImage($('groupHeroAvatar'), state.activeJid);

      $('groupSubjectDisplay').textContent = subj;
      $('groupSubjectInput').value = subj;
      $('groupMemberCount').textContent = count;
      $('groupMemberCount2').textContent = count;

      const mediaItems = state.messages.filter((m) => m.hasMedia || /https?:\/\//i.test(m.text || ''));
      $('groupMediaCount').textContent = String(mediaItems.length);
      const starredSet = getStarredSet();
      const starredInGroup = state.messages.filter((m) => starredSet.has(m.id));
      $('groupStarredCount').textContent = String(starredInGroup.length);

      $('chkGroupAnnounce').checked = !!info.announce;
      $('chkGroupLocked').checked = !!info.restrict;
      $('groupEphemeralVal').textContent = formatEphemeralLabel(info.ephemeralDuration);

      const mutedSet = new Set(JSON.parse(localStorage.getItem('walite_muted') || '[]'));
      $('groupNotifStatus').textContent = mutedSet.has(state.activeJid) ? 'Dibisukan' : 'Aktif';
      const voiceMutedSet = new Set(
        JSON.parse(localStorage.getItem('walite_muted_group_voice') || '[]')
      );
      $('groupVoiceNotifStatus').textContent = voiceMutedSet.has(state.activeJid)
        ? 'Dibisukan'
        : 'Aktif';
      const favorite = !!state.chats.find((chat) => chat.id === state.activeJid)?.favorite;
      $('groupFavLabel').textContent = favorite ? 'Hapus dari favorit' : 'Tambah ke favorit';

      if (info.creation) {
        const d = new Date(info.creation);
        const dateStr = `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()} pukul ${String(d.getHours()).padStart(2, '0')}.${String(d.getMinutes()).padStart(2, '0')}`;
        const ownerTxt = info.ownerName ? `oleh ${info.ownerName}, ` : '';
        $('groupCreatedFooter').textContent = `Grup dibuat ${ownerTxt}pada ${dateStr}`;
      } else {
        $('groupCreatedFooter').textContent = 'Grup WhatsApp';
      }

      const descEl = $('groupDescDisplay');
      const expandBtn = $('btnExpandGroupDesc');
      descEl.textContent = desc || 'Tambahkan deskripsi grup';
      $('groupDescInput').value = desc;
      if (desc.length > 110) {
        descEl.classList.add('clamped');
        expandBtn.textContent = 'Baca selengkapnya';
        expandBtn.classList.remove('hidden');
      } else {
        descEl.classList.remove('clamped');
        expandBtn.classList.add('hidden');
      }

      currentGroupParticipants = info.participants || [];
      renderGroupMembers();
    } catch (err) { showToast(err.message); }
  }

  // === WebSocket Client ===
  function connectWebSocket() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}`);
    state.ws = ws;

    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }

      if (msg.type === 'accounts_list') {
        state.accounts = msg.accounts || [];
        if (!state.activeAccountId || !state.accounts.some((a) => a.id === state.activeAccountId)) {
          state.activeAccountId = state.accounts[0]?.id || null;
        }
        renderAccounts();
        updateViewForActiveAccount();
        const acc = getActiveAccount();
        if (acc?.status === 'connected' && !state.chats.length) loadChats();
        return;
      }

      if (msg.type === 'state' && msg.state) {
        const acc = state.accounts.find((a) => a.id === msg.accountId);
        if (acc) {
          const prev = acc.status;
          acc.status = msg.state.status;
          acc.qr = msg.state.qr;
          acc.user = msg.state.user;
          acc.totalUnread = msg.state.totalUnread;
          renderAccounts();
          if (msg.accountId === state.activeAccountId) {
            updateViewForActiveAccount();
            if (prev !== 'connected' && acc.status === 'connected') {
              state.avatarCache.clear();
              loadChats();
              refreshOwnProfileAvatar();
            }
          }
        }
        return;
      }

      if (msg.type === 'chats_sync') {
        const acc = state.accounts.find((a) => a.id === msg.accountId);
        if (acc && typeof msg.totalUnread === 'number') {
          acc.totalUnread = msg.totalUnread;
          renderAccounts();
        }
        if (Array.isArray(msg.chats)) accountChatCache.set(msg.accountId, msg.chats);
        if (msg.accountId === state.activeAccountId && Array.isArray(msg.chats)) {
          state.chats = msg.chats;
          updateArchiveBadge();
          if (state.activeTab === 'chats' || state.activeTab === 'archived') renderListColumn();
          populateToolsTargetSelect();
          if (state.activeJid && Array.isArray(msg.touchedJids) && msg.touchedJids.includes(state.activeJid)) {
            const accountId = state.activeAccountId;
            const jid = state.activeJid;
            const token = chatSelectionToken;
            const range = state.messages.length > 80 ? 'all=1' : 'limit=80';
            api(`/api/messages/${encodeURIComponent(jid)}?${range}`, {
              headers: { 'X-Account-Id': accountId },
            }).then((data) => {
              if (token !== chatSelectionToken || accountId !== state.activeAccountId || jid !== state.activeJid) return;
              state.messages = data.messages || [];
              state.hasMore = !!data.hasMore;
              accountMessageCache.set(`${accountId}::${jid}`, {
                messages: state.messages,
                hasMore: state.hasMore,
              });
              renderMessages(false);
            }).catch(() => {});
          }
        }
        return;
      }

      if (msg.type === 'message' && msg.message) {
        const acc = state.accounts.find((a) => a.id === msg.accountId);
        if (acc && typeof msg.totalUnread === 'number') {
          acc.totalUnread = msg.totalUnread;
          if (!msg.message.fromMe) renderAccounts();
        }
        if (msg.accountId === state.activeAccountId) {
          const isOpenChat = msg.message.jid === state.activeJid && !document.hidden;
          if (msg.chat && !msg.message.jid.endsWith('@newsletter')) {
            if (isOpenChat || msg.message.fromMe) {
              msg.chat.unreadCount = 0;
            }
            const idx = state.chats.findIndex((c) => c.id === msg.chat.id);
            if (idx !== -1) state.chats[idx] = msg.chat;
            else state.chats.unshift(msg.chat);
            state.chats.sort((a, b) => (b.lastMessageTime || 0) - (a.lastMessageTime || 0));
            accountChatCache.set(state.activeAccountId, state.chats);
            updateArchiveBadge();
            if (state.activeTab === 'chats' || state.activeTab === 'archived') updateChatListItem(msg.chat);
          }
          if (msg.message.fromMe) consumePendingOutgoing(msg.accountId, msg.message.jid);
          if (msg.message.jid === state.activeJid) {
            const exists = state.messages.findIndex((x) => x.id === msg.message.id);
            if (exists !== -1) state.messages[exists] = msg.message;
            else state.messages.push(msg.message);
            accountMessageCache.set(`${state.activeAccountId}::${state.activeJid}`, {
              messages: state.messages,
              hasMore: state.hasMore,
            });
            appendMessageToView(msg.message);
            if (!msg.message.fromMe) {
              api('/api/read', { method: 'POST', body: { jid: state.activeJid } }).catch(() => {});
            }
          }
        }
        if (msg.isRealtime && !msg.message.fromMe) {
          const mutedSet = new Set(JSON.parse(localStorage.getItem('walite_muted') || '[]'));
          const voiceMutedSet = new Set(
            JSON.parse(localStorage.getItem('walite_muted_group_voice') || '[]')
          );
          const isArchived = !!msg.chat?.archived;
          const until = msg.chat?.muteUntil;
          const isMuted = mutedSet.has(msg.message.jid) || until === -1 || until > Date.now();
          const isVoiceMuted = msg.message.systemKind === 'group_voice_chat' &&
            voiceMutedSet.has(msg.message.jid);
          if (!isArchived && !isMuted && !isVoiceMuted) {
            const m = msg.message;
            const chatName = msg.chat?.name || m.pushName || m.jid.split('@')[0];
            let preview = notifPreview(m);
            if (m.jid.endsWith('@g.us') && m.pushName) preview = `${m.pushName}: ${preview}`;
            showNotification(chatName, preview, msg.accountId, m, msg.accountLabel || '');
          }
        }
        return;
      }

      if (msg.type === 'status_update' && msg.status?.id && msg.accountId === state.activeAccountId) {
        const idx = state.statuses.findIndex((st) => st.id === msg.status.id);
        if (idx !== -1) state.statuses[idx] = msg.status;
        else state.statuses.unshift(msg.status);
        if (activeViewingStatus?.id === msg.status.id) {
          activeViewingStatus = msg.status;
          renderOwnStatusStats(msg.status);
        }
        if (state.activeTab === 'status') renderStatusListFromState();
        return;
      }

      if (msg.type === 'message_update' && msg.message) {
        if (msg.accountId === state.activeAccountId && msg.message.jid === state.activeJid) {
          const idx = state.messages.findIndex((x) => x.id === msg.message.id);
          if (idx !== -1) {
            state.messages[idx] = msg.message;
            accountMessageCache.set(`${state.activeAccountId}::${state.activeJid}`, {
              messages: state.messages,
              hasMore: state.hasMore,
            });
            renderMessages(false);
          }
        }
        return;
      }
      if (msg.type === 'presence' && msg.accountId === state.activeAccountId) {
        const entries = msg.presences || [];
        const typing = entries.filter((entry) =>
          entry.lastKnownPresence === 'composing').length;
        const recording = entries.some((entry) =>
          entry.lastKnownPresence === 'recording');
        const txt = typing > 0
          ? (msg.jid.endsWith('@g.us') && typing > 1
            ? `${typing} orang sedang mengetik` : 'sedang mengetik')
          : recording ? 'merekam audio...' :
            entries.some((entry) => entry.lastKnownPresence === 'available')
              ? 'online' : '';
        state.presenceMap[msg.jid] = txt;
        if (msg.jid === state.activeJid) {
          const sub = $('chatHeaderSub');
          sub.textContent = txt || (msg.jid.endsWith('@g.us') ? 'Grup' : '');
          sub.classList.toggle('is-typing', typing > 0);
        }
        return;
      }


    };

    ws.onclose = () => setTimeout(connectWebSocket, 2000);
  }

  // === Bind Events ===
  function bindEvents() {
    const savedTheme = localStorage.getItem('walite_theme') || 'dark';
    document.documentElement.setAttribute('data-theme', savedTheme);
    applyCustomUi(getSavedUi());

    $('btnToggleTheme').onclick = () => {
      const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      const saved = getSavedUi();
      const currentPreset = cur === 'light' ? PRESETS.carbon : PRESETS.paper;
      const nextPreset = cur === 'light' ? PRESETS.paper : PRESETS.carbon;
      const patch = { theme: cur };
      for (const key of ['accent', 'bubbleOut', 'bubbleIn', 'bgChat']) {
        if (saved[key] && saved[key].toLowerCase() === currentPreset[key].toLowerCase()) {
          patch[key] = nextPreset[key];
        }
      }
      saveAndApplyUi(patch);
    };

    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.onclick = () => switchTab(btn.dataset.tab);
    });
    $('btnAccountSwitcher').onclick = (event) => {
      event.stopPropagation();
      setAccountSwitcherOpen($('accountSwitcherMenu').classList.contains('hidden'));
    };
    document.addEventListener('pointerdown', (event) => {
      if ($('accountSwitcherMenu').classList.contains('hidden')) return;
      if ($('accountSwitcherMenu').contains(event.target)) return;
      if ($('btnAccountSwitcher').contains(event.target)) return;
      closeAccountSwitcher();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closeAccountSwitcher();
    });
    window.addEventListener('resize', closeAccountSwitcher);
    // Auth
    document.querySelectorAll('[data-auth-tab]').forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll('[data-auth-tab]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        $('tabQr').classList.toggle('hidden', btn.dataset.authTab !== 'qr');
        $('tabPair').classList.toggle('hidden', btn.dataset.authTab !== 'pair');
      };
    });
    $('btnWakeAccount').onclick = () => api(`/api/accounts/${encodeURIComponent(state.activeAccountId)}/connect`, { method: 'POST' }).catch((e) => showToast(e.message));
    $('btnRequestPair').onclick = async () => {
      try {
        $('btnRequestPair').disabled = true;
        const data = await api('/api/pair', { method: 'POST', body: { phone: $('pairPhoneInput').value.trim() } });
        $('pairCodeResult').textContent = data.code;

      } catch (err) { showToast(err.message); }
      finally { $('btnRequestPair').disabled = false; }
    };
    $('btnAuthManage').onclick = () => {
      const acc = getActiveAccount();
      if (!acc) return;
      if (confirm(`Hapus akun ${acc.label}?`)) {
        api(`/api/accounts/${encodeURIComponent(acc.id)}`, { method: 'DELETE' }).catch((e) => showToast(e.message));
      }
    };

    // Add Account & New Chat
    $('btnAddAccount').onclick = () => {
      closeAccountSwitcher();
      $('newAccountLabel').value = '';
      $('btnConfirmAddAccount').disabled = false;
      $('btnConfirmAddAccount').textContent = 'Tambah & Login';
      openModal('modalAddAccount');
      $('newAccountLabel').focus();
    };
    const confirmAddAccount = async () => {
      const btn = $('btnConfirmAddAccount');
      if (btn.disabled) return;
      const label = $('newAccountLabel').value.trim()
        || `Akun ${state.accounts.length + 1}`;
      btn.disabled = true;
      btn.textContent = 'Menambahkan...';
      try {
        const data = await api('/api/accounts', {
          method: 'POST',
          body: { label },
        });
        if (Array.isArray(data.accounts)) state.accounts = data.accounts;
        if (data.account?.id && !state.accounts.some((a) => a.id === data.account.id)) {
          state.accounts.push({ ...data.account, status: 'connecting', qr: null });
        }
        renderAccounts();
        closeModals();
        if (data.account?.id) await selectAccount(data.account.id);
        showToast('Akun berhasil ditambahkan. Lanjutkan login dengan QR atau pairing.');
      } catch (err) {
        showToast(`Gagal menambahkan akun: ${err.message}`, 4000);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Tambah & Login';
      }
    };
    $('btnConfirmAddAccount').onclick = confirmAddAccount;
    $('newAccountLabel').onkeydown = (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        confirmAddAccount();
      }
    };
    $('btnNewChat').onclick = () => { $('newChatPhone').value = ''; openModal('modalNewChat'); $('newChatPhone').focus(); };
    $('btnConfirmNewChat').onclick = async () => {
      try {
        const data = await api('/api/new-chat', { method: 'POST', body: { phone: $('newChatPhone').value.trim() } });
        closeModals();
        await loadChats();
        switchTab('chats');
        selectChat(data.jid);
      } catch (err) { showToast(err.message); }
    };
    $('btnSyncAllWa').onclick = async () => {
      const btn = $('btnSyncAllWa');
      btn.disabled = true;
      btn.classList.add('active');
      showToast('Menyinkronkan semua data WhatsApp (kontak, chat, grup, arsip, stiker)...', 3500);
      try {
        const res = await api('/api/sync-all', { method: 'POST', body: { fetchHistory: true } });
        if (Array.isArray(res.chatList)) state.chats = res.chatList;
        state.avatarCache.clear();
        updateArchiveBadge();
        renderListColumn();
        loadWaStickerCollection();
        showToast(`Sinkron selesai: ${res.chats} chat, ${res.contacts} kontak, ${res.groups} grup, ${res.waStickers} stiker WA`, 4500);
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
        btn.classList.remove('active');
      }
    };
    $('btnSleepQuick').onclick = async () => {
      const acc = getActiveAccount();
      if (!acc) return;
      await api(`/api/accounts/${encodeURIComponent(acc.id)}/disconnect`, { method: 'POST' });
      showToast(`${acc.label} masuk mode Sleep`);
    };

    // Chat Filters & Header Actions
    $('chatSearchInput').oninput = renderListColumn;
    const chatFilterPills = document.querySelectorAll('#chatFilterBar .filter-pill');
    chatFilterPills.forEach((pill) => {
      pill.onclick = () => {
        chatFilterPills.forEach((item) => item.classList.remove('active'));
        pill.classList.add('active');
        state.chatFilter = pill.dataset.chatFilter || 'all';
        renderListColumn();
      };
    });
    $('btnLoadOlder').onclick = loadOlderMessages;
    $('btnFetchWaHistory').onclick = async () => {
      if (!state.activeJid) return;
      const btn = $('btnFetchWaHistory');
      btn.disabled = true;
      btn.textContent = 'Menarik riwayat dari WhatsApp...';
      try {
        await api('/api/messages/fetch-older', { method: 'POST', body: { jid: state.activeJid, count: 50 } });
        showToast('Permintaan riwayat lama dikirim ke ponsel Anda. Pesan akan muncul otomatis dalam beberapa detik.');
      } catch (err) {
        showToast(err.message, 4000);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Tarik Riwayat Lama dari WhatsApp';
      }
    };

    // Welcome Quick Actions
    $('btnWelcomeNewChat').onclick = () => { $('newChatPhone').value = ''; openModal('modalNewChat'); $('newChatPhone').focus(); };
    document.querySelectorAll('[data-quick-action]').forEach((btn) => {
      btn.onclick = () => {
        const act = btn.dataset.quickAction;
        if (act === 'newchat') { $('newChatPhone').value = ''; openModal('modalNewChat'); $('newChatPhone').focus(); }
        else switchTab(act);
      };
    });

    // Mood Bubble & Settings Shortcuts
    const savedMood = localStorage.getItem('walite_mood');
    if (savedMood) $('btnEditMood').textContent = savedMood;
    $('btnEditMood').onclick = () => {
      const next = prompt('Tulis mood Anda:', $('btnEditMood').textContent || '');
      if (next !== null && next.trim()) {
        localStorage.setItem('walite_mood', next.trim());
        $('btnEditMood').textContent = next.trim();
      }
    };
    $('btnSettingsGoPlugins').onclick = () => switchTab('plugins');
    $('btnCancelContext').onclick = clearComposerContext;
    $('btnCancelStage').onclick = clearStagedMedia;
    $('btnSendMsg').onclick = sendCurrentInput;
    $('btnQuickSticker').onclick = () => {
      const pop = $('stickerPickerPopover');
      const willOpen = pop.classList.contains('hidden');
      pop.classList.toggle('hidden', !willOpen);
      if (willOpen) renderStickerPicker(stickerPickerTab);
    };
    $('btnCloseStickerPicker').onclick = () => $('stickerPickerPopover').classList.add('hidden');
    $('btnOpenStickerStudio').onclick = () => {
      $('stickerPickerPopover').classList.add('hidden');
      switchTab('tools');
    };
    $('btnStkTabWa').onclick = () => renderStickerPicker('wa');
    $('btnStkTabLocal').onclick = () => renderStickerPicker('local');
    $('btnSyncWaStickersPop').onclick = () => syncWaStickersNow($('btnSyncWaStickersPop'));
    $('btnSyncWaStickers').onclick = () => syncWaStickersNow($('btnSyncWaStickers'));

    $('btnArchiveChat').onclick = async () => {
      if (!state.activeJid) return;
      const chat = state.chats.find((c) => c.id === state.activeJid);
      const next = !chat?.archived;
      try {
        const data = await api('/api/chat/archive', { method: 'POST', body: { jid: state.activeJid, archive: next } });
        state.chats = data.chats || state.chats;
        $('btnArchiveChat').classList.toggle('active', next);
        $('btnArchiveChat').title = next ? 'Keluarkan dari Arsip' : 'Arsipkan Chat';
        $('btnArchiveChat').setAttribute('aria-label', $('btnArchiveChat').title);
        updateArchiveBadge();
        renderListColumn();
        showToast(next ? 'Chat dipindahkan ke Arsip' : 'Chat dikeluarkan dari Arsip');
      } catch (err) { showToast(err.message); }
    };

    $('btnRenameContact').onclick = async () => {
      if (!state.activeJid) return;
      const next = prompt('Beri nama kontak ini:', $('chatHeaderName').textContent || '');
      if (!next || !next.trim()) return;
      try {
        const data = await api('/api/contact/rename', { method: 'POST', body: { jid: state.activeJid, name: next.trim() } });
        state.chats = data.chats || state.chats;
        $('chatHeaderName').textContent = next.trim();
        $('chatHeaderAvatar').textContent = initials(next.trim());
        renderListColumn();
        showToast('Nama kontak diperbarui');
      } catch (err) { showToast(err.message); }
    };

    // Composer Input + Typing + Paste Screenshot + Drag-Drop
    let typingTimer = null;
    $('msgInput').addEventListener('input', updateMentionBox);
    $('msgInput').addEventListener('click', updateMentionBox);
    $('msgInput').addEventListener('blur', closeMentionBox);
    $('msgInput').onkeydown = (e) => {
      if (handleMentionKey(e)) return;
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendCurrentInput();
      } else if (state.activeJid) {
        if (!typingTimer) api('/api/presence', { method: 'POST', body: { jid: state.activeJid, type: 'composing' } }).catch(() => {});
        clearTimeout(typingTimer);
        typingTimer = setTimeout(() => {
          typingTimer = null;
          if (state.activeJid) api('/api/presence', { method: 'POST', body: { jid: state.activeJid, type: 'paused' } }).catch(() => {});
        }, 2500);
      }
    };

    $('btnAttachMedia').onclick = () => $('mediaFileInput').click();
    $('mediaFileInput').onchange = async (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      if (files.length === 1) stageMediaFile(files[0]);
      else for (const f of files) await handleMediaUpload(f);
    };
    $('btnRecordVoice').onclick = toggleVoiceRecording;

    document.addEventListener('paste', (e) => {
      if (!state.activeJid || state.activeTab === 'status' || $('activeChatContainer').classList.contains('hidden')) return;
      const items = Array.from(e.clipboardData?.items || []);
      const mediaItem = items.find((it) => it.kind === 'file' && (it.type.startsWith('image/') || it.type.startsWith('video/') || it.type.startsWith('audio/')));
      if (mediaItem) {
        const file = mediaItem.getAsFile();
        if (file) {
          e.preventDefault();
          stageMediaFile(file);
        }
      }
    });

    const convCol = document.querySelector('.conv-col');
    convCol.addEventListener('dragover', (e) => {
      if (!state.activeJid) return;
      e.preventDefault();
      convCol.classList.add('drag-over');
    });
    convCol.addEventListener('dragleave', () => convCol.classList.remove('drag-over'));
    convCol.addEventListener('drop', async (e) => {
      convCol.classList.remove('drag-over');
      if (!state.activeJid) return;
      e.preventDefault();
      const files = Array.from(e.dataTransfer?.files || []);
      if (files.length === 1) stageMediaFile(files[0]);
      else for (const f of files) await handleMediaUpload(f);
    });

    // Status Tab
    const statusEditorFiles = [];
    let statusEditorIndex = 0;
    let statusEditorRotation = 0;
    let statusEditorEnhanced = false;
    let statusEditorTextOverlay = '';
    let statusEditorHD = false;
    let statusEditorAppend = false;
    const statusEditorHistory = [];
    const statusEditorRedoHistory = [];
    const captureStatusEdit = () => {
      statusEditorHistory.push({
        rotation: statusEditorRotation,
        enhanced: statusEditorEnhanced,
        text: statusEditorTextOverlay,
      });
      if (statusEditorHistory.length > 20) statusEditorHistory.shift();
      statusEditorRedoHistory.length = 0;
    };
    let statusTextColorIndex = 0;
    let statusTextFontIndex = 0;
    const statusTextColors = ['#0F4D3C', '#5269D8', '#D05B70', '#B18A35', '#6A8F54', '#354A59'];
    const statusTextFonts = ['600 34px Inter, sans-serif', 'italic 600 34px Georgia, serif', '700 34px Arial, sans-serif'];
    const openStatusComposer = (mode = 'text') => {
      $('statusCreateMenu').classList.add('hidden');
      $('statusHero').classList.add('hidden');
      $('statusPreviewPanel').classList.add('hidden');
      $('statusViewerCard').classList.add('hidden');
      $('groupStatusComposerWrap').classList.add('hidden');
      $('statusComposerWrap').classList.add('hidden');
      if (mode === 'media' || mode === 'audio') {
        $('statusEditorFileInput').accept = mode === 'audio' ? STATUS_ACCEPT_AUDIO : STATUS_ACCEPT_VISUAL;
        $('statusEditorFileInput').click();
        return;
      }
      $('statusTextEditor').classList.remove('hidden');
      $('statusTextCanvas').focus();
    };
    const showStatusHero = () => {
      $('statusComposerWrap').classList.add('hidden');
      $('statusTextEditor').classList.add('hidden');
      $('statusMediaEditor').classList.add('hidden');
      $('statusDiscardModal').classList.add('hidden');
      $('groupStatusComposerWrap').classList.add('hidden');
      $('statusViewerCard').classList.add('hidden');
      $('statusCreateMenu').classList.add('hidden');
      hideStatusPreview();
      $('statusHero').classList.remove('hidden');
    };
    const openGroupStatusComposer = () => {
      const select = $('groupStatusTarget');
      const groups = state.chats.filter((chat) => chat.id?.endsWith('@g.us'));
      select.replaceChildren();
      for (const group of groups) {
        const option = document.createElement('option');
        option.value = group.id;
        option.textContent = group.name || group.id;
        select.appendChild(option);
      }
      if (!groups.length) {
        const option = document.createElement('option');
        option.value = '';
        option.textContent = 'Tidak ada grup yang tersedia';
        select.appendChild(option);
      }
      hideStatusPreview();
      $('statusHero').classList.add('hidden');
      $('statusComposerWrap').classList.add('hidden');
      $('groupStatusComposerWrap').classList.remove('hidden');
    };

    $('btnRefreshStatus').onclick = () => loadStatuses({ force: true });
    const toggleStatusCreateMenu = (event) => {
      const menu = $('statusCreateMenu');
      const rect = event.currentTarget.getBoundingClientRect();
      menu.style.top = Math.round(rect.bottom + 8) + 'px';
      menu.style.left = Math.round(Math.max(12, Math.min(rect.left, window.innerWidth - 260))) + 'px';
      menu.classList.toggle('hidden');
    };
    $('btnStatusAddTrigger').onclick = toggleStatusCreateMenu;
    $('btnMyStatusRow').onclick = toggleStatusCreateMenu;
    $('statusMenuMedia').onclick = () => openStatusComposer('media');
    $('statusMenuAudio').onclick = () => openStatusComposer('audio');
    $('statusMenuText').onclick = () => openStatusComposer('text');
    document.addEventListener('click', (event) => {
      const menu = $('statusCreateMenu');
      if (menu.classList.contains('hidden')) return;
      if (menu.contains(event.target)) return;
      if (event.target.closest('#btnStatusAddTrigger, #btnMyStatusRow')) return;
      menu.classList.add('hidden');
    });
    $('btnStatusOpenText').onclick = () => openStatusComposer('text');
    $('btnStatusOpenMedia').onclick = () => openStatusComposer('media');
    $('btnCloseStatusComposer').onclick = showStatusHero;
    $('btnStatusOpenGroup').onclick = openGroupStatusComposer;
    $('btnCloseGroupStatusComposer').onclick = showStatusHero;
    $('btnPostGroupStatus').onclick = async () => {
      const jid = $('groupStatusTarget').value;
      const text = $('groupStatusText').value.trim();
      const file = $('groupStatusMedia').files?.[0];
      if (!jid) return showToast('Pilih grup terlebih dahulu.');
      if (!file && !text) return showToast('Isi teks atau pilih media status.');
      if (file && file.size > 64 * 1024 * 1024) {
        return showToast('Ukuran media maksimal 64 MB.');
      }
      const btn = $('btnPostGroupStatus');
      btn.disabled = true;
      btn.textContent = 'Mengunggah...';
      try {
        const kind = file
          ? (file.type.startsWith('video/') ? 'video'
            : file.type.startsWith('audio/') ? 'audio' : 'image')
          : 'text';
        const data = file ? await fileToBase64(file) : undefined;
        await api('/api/group-status', {
          method: 'POST',
          body: {
            jid,
            kind,
            text,
            data,
            mimetype: file?.type,
            caption: $('groupStatusCaption').value.trim() || (file ? text : ''),
          },
        });
        $('groupStatusText').value = '';
        $('groupStatusMedia').value = '';
        $('groupStatusCaption').value = '';
        showToast('Status grup berhasil dipublikasikan.');
        showStatusHero();
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Publikasikan Status Grup';
      }
    };
    $('btnCloseStatusViewer').onclick = closeFullscreenStatusViewer;
    $('btnStatusBack').onclick = closeFullscreenStatusViewer;
    if ($('btnToggleStatusViewers')) {
      $('btnToggleStatusViewers').onclick = (e) => {
        e.stopPropagation();
        const sheet = $('statusViewersSheet');
        if (!sheet) return;
        const willOpen = sheet.classList.contains('hidden');
        sheet.classList.toggle('hidden', !willOpen);
        if (willOpen && activeViewingStatus) {
          renderOwnStatusStats(activeViewingStatus);
          if (!statusPaused) toggleStatusPause(true);
        }
      };
    }
    if ($('btnCloseStatusViewers')) {
      $('btnCloseStatusViewers').onclick = (e) => {
        e.stopPropagation();
        $('statusViewersSheet')?.classList.add('hidden');
      };
    }
    $('statusViewerOverlay').addEventListener('click', (e) => {
      if (e.target === $('statusViewerOverlay') || e.target === $('statusFsBackdrop') || e.target.classList.contains('status-fs-main')) {
        closeFullscreenStatusViewer();
      }
    });
    $('statusViewerBody').addEventListener('click', (e) => {
      if (e.target.closest('button, a, input')) return;
      toggleStatusPause(true);
    });
    $('statusViewerCaption').addEventListener('click', (e) => {
      e.stopPropagation();
      $('statusViewerCaption').classList.toggle('is-expanded');
    });
    $('btnStatusPause').onclick = (e) => {
      e.stopPropagation();
      toggleStatusPause(true);
    };
    $('btnStatusMute').onclick = (e) => {
      e.stopPropagation();
      if (!activeStatusMediaEl) return;
      activeStatusMediaEl.muted = !activeStatusMediaEl.muted;
      updateStatusControlIcons();
      showToast(activeStatusMediaEl.muted ? 'Suara dibisukan' : 'Suara diaktifkan');
    };
    $('btnStatusPrev').onclick = () => navigateStatusGroup(-1);
    $('btnStatusNext').onclick = advanceStatusViewer;
    const syncStatusReplyButtons = () => {
      const hasText = !!$('statusReplyInput').value.trim();
      $('btnStatusReplySend')?.classList.toggle('hidden', !hasText);
      const rxGroup = document.querySelector('#statusReplyBar .status-fs-rx-group');
      if (rxGroup) rxGroup.classList.toggle('hidden', hasText);
    };
    const sendStatusReplyText = async (replyText) => {
      const targetJid = activeViewingStatus?.participant;
      if (!targetJid || !replyText.trim()) return;
      try {
        await api('/api/send', { method: 'POST', body: { jid: targetJid, text: replyText.trim() } });
        $('statusReplyInput').value = '';
        syncStatusReplyButtons();
        showToast('Balasan status terkirim');
      } catch (err) { showToast(err.message); }
    };
    $('statusReplyInput').oninput = syncStatusReplyButtons;
    $('statusReplyInput').onfocus = () => {
      if (!statusPaused) {
        statusPausedByFocus = true;
        setStatusPaused(true, { flash: false });
      }
    };
    $('statusReplyInput').onblur = () => {
      if (statusPausedByFocus) {
        statusPausedByFocus = false;
        setStatusPaused(false, { flash: false });
      }
    };
    $('statusReplyInput').onkeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); sendStatusReplyText($('statusReplyInput').value); }
    };
    if ($('btnStatusReplySend')) {
      $('btnStatusReplySend').onclick = () => sendStatusReplyText($('statusReplyInput').value);
    }
    $('btnStatusEmoji').onclick = () => {
      const rx = prompt('Kirim reaksi emoji ke status ini:', '\u{1F525}');
      if (rx && rx.trim()) sendStatusReplyText(rx.trim());
    };
    $('btnStatusSticker').onclick = () => { closeFullscreenStatusViewer(); switchTab('tools'); };
    $('btnStatusLove').onclick = async () => {
      if (!activeViewingStatus?.id) return;
      const btn = $('btnStatusLove');
      try {
        await api('/api/status/like', {
          method: 'POST',
          body: { msgId: activeViewingStatus.id, participant: activeViewingStatus.participant, emoji: '\u{1F49A}' },
        });
        btn.classList.add('loved');
        showToast('Status disukai');
      } catch (err) { showToast(err.message); }
    };
    $('btnStatusRepost').onclick = async () => {
      if (!activeViewingStatus?.id) return;
      if (!confirm('Repost status ini ke Status Anda?')) return;
      const btn = $('btnStatusRepost');
      btn.disabled = true;
      showToast('Merepost status...');
      try {
        await api('/api/status/repost', { method: 'POST', body: { msgId: activeViewingStatus.id } });
        showToast('Status berhasil direpost ke Status Anda');
        loadStatuses({ force: true });
      } catch (err) { showToast(err.message); }
      finally { btn.disabled = false; }
    };
    document.querySelectorAll('.status-fs-rx').forEach((b) => {
      b.onclick = () => sendStatusReplyText(b.dataset.statusRx);
    });
    document.addEventListener('keydown', (e) => {
      if ($('statusViewerOverlay').classList.contains('hidden')) return;
      if (document.activeElement === $('statusReplyInput')) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); navigateStatusGroup(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); advanceStatusViewer(); }
      else if (e.code === 'Space') { e.preventDefault(); toggleStatusPause(true); }
      else if (e.key.toLowerCase() === 'm' && activeStatusMediaEl) {
        e.preventDefault();
        activeStatusMediaEl.muted = !activeStatusMediaEl.muted;
        updateStatusControlIcons();
        showToast(activeStatusMediaEl.muted ? 'Suara dibisukan' : 'Suara diaktifkan');
      }
    });
    $('btnDeleteStatus').onclick = async () => {
      if (!activeViewingStatus?.id) return;
      if (!confirm('Hapus status ini dari WhatsApp?')) return;
      try {
        await api('/api/status/delete', { method: 'POST', body: { msgId: activeViewingStatus.id } });
        activeViewingStatus = null;
        closeFullscreenStatusViewer();
        loadStatuses({ force: true });
        showToast('Status dihapus');
      } catch (err) { showToast(err.message); }
    };
    document.querySelectorAll('[data-status-tab]').forEach((btn) => {
      btn.onclick = () => openStatusComposer(btn.dataset.statusTab);
    });
    $('statusTextInput').oninput = (e) => {
      $('statusPreviewText').textContent = e.target.value.trim() || 'Pratinjau status teks Anda akan tampil di sini';
    };
    $('statusBgColor').oninput = (e) => {
      $('statusPreviewCard').style.background = e.target.value;
    };
    $('btnPostStatus').onclick = async () => {
      const text = $('statusTextInput').value.trim();
      if (!text) return showToast('Tulis isi status terlebih dahulu.');
      try {
        await api('/api/status/text', { method: 'POST', body: { text, backgroundColor: $('statusBgColor').value } });
        $('statusTextInput').value = '';
        $('statusPreviewText').textContent = 'Pratinjau status teks Anda akan tampil di sini';
        showToast('Status teks dipublikasikan');
        loadStatuses({ force: true });
      } catch (err) { showToast(err.message); }
    };
    const statusMediaInput = $('statusMediaInput');
    const statusMediaDropzone = $('statusMediaDropzone');
    const updateStatusMediaSelection = (file) => {
      const selected = $('statusMediaSelected');
      if (!file) {
        selected.classList.add('hidden');
        $('statusMediaSelectedName').textContent = '';
        $('statusMediaSelectedMeta').textContent = '';
        $('statusMediaSelectedIcon').textContent = '';
        return;
      }
      const kind = file.type.startsWith('video/') ? 'VIDEO'
        : file.type.startsWith('audio/') ? 'AUDIO'
          : file.type.startsWith('image/') ? 'FOTO' : 'FILE';
      const size = file.size >= 1024 * 1024
        ? (file.size / 1024 / 1024).toFixed(2) + ' MB'
        : (file.size / 1024).toFixed(1) + ' KB';
      $('statusMediaSelectedName').textContent = file.name;
      $('statusMediaSelectedMeta').textContent = kind + ' \u00B7 ' + size;
      $('statusMediaSelectedIcon').textContent =
        kind === 'VIDEO' ? 'VID' : kind === 'AUDIO' ? 'AUD' : kind === 'FOTO' ? 'IMG' : 'FILE';
      selected.classList.remove('hidden');
    };
    statusMediaInput.onchange = () => updateStatusMediaSelection(statusMediaInput.files?.[0]);
    $('btnClearStatusMedia').onclick = () => {
      statusMediaInput.value = '';
      updateStatusMediaSelection(null);
      statusMediaInput.click();
    };
    ['dragenter', 'dragover'].forEach((type) => {
      statusMediaDropzone.addEventListener(type, (e) => {
        e.preventDefault();
        statusMediaDropzone.classList.add('is-dragover');
      });
    });
    ['dragleave', 'drop'].forEach((type) => {
      statusMediaDropzone.addEventListener(type, (e) => {
        e.preventDefault();
        statusMediaDropzone.classList.remove('is-dragover');
      });
    });
    statusMediaDropzone.addEventListener('drop', (e) => {
      const file = e.dataTransfer?.files?.[0];
      if (!file) return;
      const transfer = new DataTransfer();
      transfer.items.add(file);
      statusMediaInput.files = transfer.files;
      updateStatusMediaSelection(file);
    });
    $('btnPostStatusMedia').onclick = async () => {
      const f = $('statusMediaInput').files?.[0];
      if (!f) return showToast('Pilih file foto, video, atau audio.');
      if (f.size > 64 * 1024 * 1024) return showToast('Ukuran maksimal 64 MB.');
      const kind = f.type.startsWith('video/') ? 'video' : f.type.startsWith('audio/') ? 'audio' : 'image';
      const btn = $('btnPostStatusMedia');
      btn.disabled = true;
      btn.textContent = 'Mengunggah...';
      try {
        const data = await fileToBase64(f);
        await api('/api/status/media', {
          method: 'POST',
          body: { kind, data, mimetype: f.type, caption: $('statusMediaCaption').value.trim(), ptt: kind === 'audio' },
        });
        statusMediaInput.value = '';
        updateStatusMediaSelection(null);
        statusMediaCaption.value = '';
        showToast('Status media dipublikasikan');
        loadStatuses({ force: true });
      } catch (err) { showToast(err.message); }
      finally { btn.disabled = false; btn.textContent = 'Unggah Status Media'; }
    };


    const statusEmojiList = ['\u{1F60A}', '\u{1F602}', '\u{2764}\u{FE0F}', '\u{1F525}', '\u{1F44D}', '\u{1F389}', '\u{1F4AF}', '\u{1F60D}', '\u{1F914}', '\u{1F622}', '\u{1F64F}', '\u{1F973}', '\u{1F4AA}', '\u{1F31F}', '\u{1F4A5}', '\u{1F609}', '\u{1F618}', '\u{1F923}', '\u{1F62D}', '\u{1F929}', '\u{1F680}', '\u{2705}', '\u{1F49A}', '\u{1F90D}', '\u{1F60E}', '\u{1F644}', '\u{1F4A1}', '\u{1F308}', '\u{1F37B}', '\u{1F3B6}'];
    let statusEmojiTarget = null;
    const insertStatusEmoji = (target, emoji) => {
      const start = target.selectionStart ?? target.value.length;
      const end = target.selectionEnd ?? start;
      target.value = target.value.slice(0, start) + emoji + target.value.slice(end);
      target.dispatchEvent(new Event('input', { bubbles: true }));
      target.focus();
      target.setSelectionRange(start + emoji.length, start + emoji.length);
      $('statusEmojiPicker').classList.add('hidden');
    };
    const toggleStatusEmojiPicker = (target) => {
      const picker = $('statusEmojiPicker');
      statusEmojiTarget = target;
      if (!picker.classList.contains('hidden')) return picker.classList.add('hidden');
      picker.replaceChildren(...statusEmojiList.map((emoji) => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'status-emoji-item';
        item.textContent = emoji;
        return item;
      }));
      document.body.appendChild(picker);
      picker.classList.remove('hidden');
    };
    const statusEditorInput = $('statusEditorFileInput');
    const renderStatusEditor = () => {
      const preview = $('statusEditorPreview');
      const file = statusEditorFiles[statusEditorIndex];
      if (!file) return;
      preview.replaceChildren();
      if (statusFileKind(file) === 'audio') {
        renderStatusAudioPreview(preview, file);
      } else {
        const url = URL.createObjectURL(file);
        let media;
        if (file.type.startsWith('video/')) {
          media = document.createElement('video');
          media.controls = true;
          media.playsInline = true;
        } else {
          media = document.createElement('img');
          media.alt = 'Pratinjau status';
        }
        media.addEventListener(file.type.startsWith('video/') ? 'loadeddata' : 'load',
          () => URL.revokeObjectURL(url), { once: true });
        media.src = url;
        media.className = 'status-editor-media';
        media.style.transform = 'rotate(' + statusEditorRotation + 'deg)';
        media.style.filter = statusEditorEnhanced ? 'saturate(1.18) contrast(1.06)' : 'none';
        preview.appendChild(media);
      }
      if (statusEditorTextOverlay) {
        const overlay = document.createElement('div');
        overlay.className = 'status-editor-text-overlay';
        overlay.textContent = statusEditorTextOverlay;
        preview.appendChild(overlay);
      }
      const thumbs = $('statusEditorThumbnails');
      thumbs.replaceChildren();
      statusEditorFiles.forEach((item, index) => {
        const thumb = document.createElement('button');
        thumb.type = 'button';
        thumb.className = 'status-editor-thumb' + (index === statusEditorIndex ? ' active' : '');
        if (statusFileKind(item) === 'audio') {
          thumb.classList.add('is-audio');
          thumb.innerHTML = STATUS_AUDIO_THUMB_SVG;
        } else {
          const thumbUrl = URL.createObjectURL(item);
          const thumbMedia = document.createElement(item.type.startsWith('video/') ? 'video' : 'img');
          thumbMedia.src = thumbUrl;
          thumbMedia.muted = true;
          thumbMedia.addEventListener(item.type.startsWith('video/') ? 'loadeddata' : 'load',
            () => URL.revokeObjectURL(thumbUrl), { once: true });
          thumb.appendChild(thumbMedia);
        }
        thumb.title = item.name;
        thumb.onclick = () => {
          statusEditorIndex = index;
          statusEditorRotation = 0;
          statusEditorEnhanced = false;
          statusEditorTextOverlay = '';
          statusEditorHistory.length = 0;
          statusEditorRedoHistory.length = 0;
          renderStatusEditor();
        };
        thumbs.appendChild(thumb);
      });
      $('statusMediaUndo').disabled = statusEditorHistory.length === 0;
      $('statusMediaRedo').disabled = statusEditorRedoHistory.length === 0;
      const audioMode = statusFileKind(file) === 'audio';
      document.querySelectorAll('[data-media-action]').forEach((btn) => {
        btn.disabled = audioMode && btn.dataset.mediaAction !== 'emoji';
      });
      $('statusEditorCaption').closest('.status-editor-caption-wrap')?.classList.toggle('hidden', audioMode);
    };
    const openStatusMediaEditor = (files) => {
      const valid = files.filter((file) => statusFileKind(file));
      if (!valid.length) return showToast('Pilih foto, video, atau audio (MP3, M4A, WAV, OGG) yang didukung.');
      if (valid.some((file) => file.size > 64 * 1024 * 1024)) {
        return showToast('Setiap file maksimal 64 MB.');
      }
      statusEditorFiles.splice(0, statusEditorFiles.length, ...valid);
      statusEditorIndex = 0;
      statusEditorRotation = 0;
      statusEditorEnhanced = false;
      statusEditorTextOverlay = '';
      statusEditorHistory.length = 0;
      statusEditorRedoHistory.length = 0;
      $('statusEditorCaption').value = '';
      $('statusMediaEditor').classList.remove('hidden');
      $('statusHero').classList.add('hidden');
      renderStatusEditor();
    };
    statusEditorInput.onchange = () => {
      const files = Array.from(statusEditorInput.files || []);
      statusEditorInput.value = '';
      if (!files.length) return;
      const valid = files.filter((file) => statusFileKind(file));
      if (!valid.length) {
        statusEditorAppend = false;
        return showToast('Pilih foto, video, atau audio (MP3, M4A, WAV, OGG) yang didukung.');
      }
      if (valid.some((file) => file.size > 64 * 1024 * 1024)) {
        statusEditorAppend = false;
        return showToast('Setiap file maksimal 64 MB.');
      }
      if (statusEditorAppend && statusEditorFiles.length) {
        statusEditorAppend = false;
        const previousLength = statusEditorFiles.length;
        statusEditorFiles.push(...valid);
        statusEditorIndex = previousLength;
        renderStatusEditor();
        return;
      }
      statusEditorAppend = false;
      openStatusMediaEditor(valid);
    };
    statusEditorInput.addEventListener('cancel', () => {
      statusEditorAppend = false;
      if ($('statusMediaEditor').classList.contains('hidden')) showStatusHero();
    });
    $('statusEditorAdd').onclick = () => {
      statusEditorInput.accept = STATUS_ACCEPT_ALL;
      statusEditorInput.click();
    };
    $('statusMediaClose').onclick = () => {
      if (statusEditorFiles.length || $('statusEditorCaption').value.trim()) {
        $('statusDiscardModal').classList.remove('hidden');
      } else {
        showStatusHero();
      }
    };
    $('statusDiscardConfirm').onclick = () => {
      statusEditorFiles.length = 0;
      $('statusEditorCaption').value = '';
      $('statusTextCanvas').value = '';
      $('statusTextPublish').disabled = true;
      statusEditorHistory.length = 0;
      statusEditorRedoHistory.length = 0;
      $('statusTextEditor').classList.add('hidden');
      $('statusMediaEditor').classList.add('hidden');
      $('statusDiscardModal').classList.add('hidden');
      showStatusHero();
    };
    $('statusMediaUndo').onclick = () => {
      if (!statusEditorHistory.length) return;
      statusEditorRedoHistory.push({
        rotation: statusEditorRotation,
        enhanced: statusEditorEnhanced,
        text: statusEditorTextOverlay,
      });
      const previous = statusEditorHistory.pop();
      statusEditorRotation = previous.rotation;
      statusEditorEnhanced = previous.enhanced;
      statusEditorTextOverlay = previous.text;
      renderStatusEditor();
    };
    $('statusMediaRedo').onclick = () => {
      if (!statusEditorRedoHistory.length) return;
      statusEditorHistory.push({
        rotation: statusEditorRotation,
        enhanced: statusEditorEnhanced,
        text: statusEditorTextOverlay,
      });
      const next = statusEditorRedoHistory.pop();
      statusEditorRotation = next.rotation;
      statusEditorEnhanced = next.enhanced;
      statusEditorTextOverlay = next.text;
      renderStatusEditor();
    };
    document.querySelectorAll('[data-media-action]').forEach((button) => {
      button.onclick = () => {
        const action = button.dataset.mediaAction;
        if (['rotate', 'enhance', 'text'].includes(action)) captureStatusEdit();
        if (action === 'rotate') statusEditorRotation = (statusEditorRotation + 90) % 360;
        if (action === 'enhance') statusEditorEnhanced = !statusEditorEnhanced;
        if (action === 'text') statusEditorTextOverlay = prompt('Teks pada media:', statusEditorTextOverlay) || '';
        if (action === 'emoji') toggleStatusEmojiPicker($('statusEditorCaption'));
        if (action === 'hd') {
          statusEditorHD = !statusEditorHD;
          button.classList.toggle('active', statusEditorHD);
        }
        renderStatusEditor();
      };
    });
    $('statusMediaDuplicate').onclick = () => {
      const file = statusEditorFiles[statusEditorIndex];
      if (!file) return;
      statusEditorFiles.splice(statusEditorIndex + 1, 0, file);
      statusEditorIndex += 1;
      renderStatusEditor();
    };
    $('statusMediaDownload').onclick = () => {
      const file = statusEditorFiles[statusEditorIndex];
      if (!file) return;
      const url = URL.createObjectURL(file);
      const link = document.createElement('a');
      link.href = url;
      link.download = file.name;
      link.click();
      URL.revokeObjectURL(url);
    };
    $('statusEditorEmoji').onclick = () => toggleStatusEmojiPicker($('statusEditorCaption'));
    $('statusEditorPrivacy').onclick = () => showToast('Pengaturan privasi status mengikuti pengaturan WhatsApp.');
    $('statusTextPrivacy').onclick = () => showToast('Pengaturan privasi status mengikuti pengaturan WhatsApp.');
    const buildEditedStatusFile = async (file, index) => {
      if (!file.type.startsWith('image/') || index !== statusEditorIndex) return file;
      if (!statusEditorRotation && !statusEditorEnhanced && !statusEditorTextOverlay && !statusEditorHD) return file;
      const source = URL.createObjectURL(file);
      const image = new Image();
      await new Promise((resolve, reject) => {
        image.onload = resolve;
        image.onerror = reject;
        image.src = source;
      });
      URL.revokeObjectURL(source);
      const rotated = Math.abs(statusEditorRotation % 180) === 90;
      const canvas = document.createElement('canvas');
      canvas.width = rotated ? image.naturalHeight : image.naturalWidth;
      canvas.height = rotated ? image.naturalWidth : image.naturalHeight;
      const context = canvas.getContext('2d');
      context.translate(canvas.width / 2, canvas.height / 2);
      context.rotate(statusEditorRotation * Math.PI / 180);
      context.filter = statusEditorEnhanced ? 'saturate(1.18) contrast(1.06)' : 'none';
      context.drawImage(image, -image.naturalWidth / 2, -image.naturalHeight / 2);
      if (statusEditorTextOverlay) {
        context.filter = 'none';
        context.font = 'bold ' + Math.max(28, canvas.width * .055) + 'px sans-serif';
        context.textAlign = 'center';
        context.fillStyle = '#fff';
        context.shadowColor = '#000';
        context.shadowBlur = 8;
        context.fillText(statusEditorTextOverlay, 0, 0, canvas.width * .82);
      }
      const blob = await new Promise((resolve) => canvas.toBlob(resolve,
        'image/jpeg', statusEditorHD ? .98 : .84));
      if (!blob) return file;
      return new File([blob], file.name.replace(/\.[^.]+$/, '') + '-edited.jpg',
        { type: 'image/jpeg' });
    };
    $('statusMediaPublish').onclick = async () => {
      if (!statusEditorFiles.length) return;
      const button = $('statusMediaPublish');
      button.disabled = true;
      let completed = 0;
      try {
        for (let index = 0; index < statusEditorFiles.length; index += 1) {
          const file = statusEditorFiles[index];
          const kind = statusFileKind(file);
          const uploadFile = kind === 'audio'
            ? await buildStatusAudioUpload(file)
            : await buildEditedStatusFile(file, index);
          await api('/api/status/media', {
            method: 'POST',
            body: {
              kind,
              data: await fileToBase64(uploadFile),
              mimetype: uploadFile.type || (kind === 'audio' ? 'audio/mpeg' : ''),
              caption: kind !== 'audio' && index === 0 ? $('statusEditorCaption').value.trim() : '',
              ptt: kind === 'audio',
            },
          });
          completed += 1;
        }
        statusEditorFiles.length = 0;
        $('statusEditorCaption').value = '';
        showToast('Status media berhasil dipublikasikan');
        showStatusHero();
        loadStatuses({ force: true });
      } catch (err) {
        if (completed) {
          statusEditorFiles.splice(0, completed);
          statusEditorIndex = 0;
          renderStatusEditor();
        }
        showToast(err.message);
      } finally {
        button.disabled = false;
      }
    };
    $('statusTextClose').onclick = () => {
      if ($('statusTextCanvas').value.trim()) $('statusDiscardModal').classList.remove('hidden');
      else showStatusHero();
    };
    $('statusTextCanvas').oninput = (event) => {
      const input = event.target;
      input.style.fontSize = Math.max(20, Math.min(48, 48 - input.value.length * .035)) + 'px';
      $('statusTextPublish').disabled = !input.value.trim();
    };
    $('statusTextEmoji').onclick = () => toggleStatusEmojiPicker($('statusTextCanvas'));
    $('statusTextColor').onclick = () => {
      statusTextColorIndex = (statusTextColorIndex + 1) % statusTextColors.length;
      $('statusTextEditor').style.background = statusTextColors[statusTextColorIndex];
    };
    $('statusTextPublish').onclick = async () => {
      const text = $('statusTextCanvas').value.trim();
      if (!text) return;
      const button = $('statusTextPublish');
      button.disabled = true;
      try {
        await api('/api/status/text', {
          method: 'POST',
          body: { text, backgroundColor: statusTextColors[statusTextColorIndex] },
        });
        $('statusTextCanvas').value = '';
        $('statusTextEditor').classList.add('hidden');
        $('statusHero').classList.remove('hidden');
        showToast('Status teks dipublikasikan');
        loadStatuses({ force: true });
      } catch (err) {
        showToast(err.message);
      } finally {
        button.disabled = !$('statusTextCanvas').value.trim();
      }
    };


    $('btnRefreshCommunities').onclick = loadCommunities;

    // Tools Studio Sub-tabs
    document.querySelectorAll('[data-tools-tab]').forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll('[data-tools-tab]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        const t = btn.dataset.toolsTab;
        $('toolsTabSticker').classList.toggle('hidden', t !== 'sticker');
        $('toolsTabAudio').classList.toggle('hidden', t !== 'audiosticker');
        $('toolsTabCollection').classList.toggle('hidden', t !== 'collection');
        $('toolsTabSchedule').classList.toggle('hidden', t !== 'schedule');
        if (t === 'collection') loadStickerCollection();
        if (t === 'schedule') {
          const def = new Date(Date.now() + 5 * 60 * 1000);
          $('scheduleTime').value = new Date(def.getTime() - def.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
          loadSchedules();
        }
      };
    });

    $('btnPickStickerImg').onclick = () => $('stickerFileInput').click();
    $('stickerFileInput').onchange = (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (!f) return;
      const img = new Image();
      img.onload = () => { state.stickerImageObj = img; drawStickerCanvas(); };
      img.src = URL.createObjectURL(f);
    };
    $('stickerMode').onchange = drawStickerCanvas;
    for (const [id] of stickerSettingsFields) {
      const input = $(id);
      input.addEventListener('input', scheduleStickerSettingsSave);
      input.addEventListener('change', scheduleStickerSettingsSave);
      input.addEventListener('blur', persistStickerSettingsNow);
    }
    $('btnSendNewSticker').onclick = async () => {
      const targetJid = $('toolsTargetChat').value || state.activeJid;
      if (!targetJid) return showToast('Pilih chat tujuan dulu.');
      if (!state.stickerImageObj) return showToast('Pilih gambar dulu.');
      const accountId = state.activeAccountId;
      const pending = showPendingOutgoing(accountId, targetJid, 'Mengirim stiker\u2026');
      try {
        await persistStickerSettingsNow();
        const result = await api('/api/send-sticker', {
          method: 'POST',
          body: {
            jid: targetJid,
            data: $('stickerCanvas').toDataURL('image/webp', 0.9),
            packname: $('stickerPackname').value.trim() || 'WA Lite',
            author: $('stickerAuthor').value.trim() || 'WA Lite',
            saveToCollection: $('stickerSaveCheck').checked,
          },
        });
        settlePendingOutgoing(pending, result.message);
        showToast('Stiker terkirim');
      } catch (err) {
        removePendingOutgoing(pending);
        showToast(err.message);
      }
    };


    bindGroupMenu();
    $('btnFindInChat').onclick = openChatFind;
    $('btnFindClose').onclick = closeChatFind;
    $('chatFindInput').oninput = runChatFind;
    $('btnExportChat').onclick = () => exportChat(state.activeJid, $('chatHeaderName').textContent);
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f'
        && state.activeJid && state.activeTab === 'chats') {
        e.preventDefault();
        openChatFind();
      } else if (e.key === 'Escape' && !$('chatFindBar').classList.contains('hidden')) {
        closeChatFind();
      }
    });

    const base64Blob = (data, type) =>
      new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type });

    async function createStickerOnly(button, isAudio, download) {
      const prefix = isAudio ? 'audioStk' : 'sticker';
      const payload = {
        packname: $(`${prefix}Packname`).value.trim() || 'WA Lite',
        author: $(`${prefix}Author`).value.trim() || 'WA Lite',
        saveToCollection: !download,
      };
      button.disabled = true;
      try {
        if (!isAudio) {
          if (!state.stickerImageObj) return showToast('Pilih gambar dulu.');
          payload.data = $('stickerCanvas').toDataURL('image/webp', 0.9);
        } else if ($('audioStkMode').value === 'video') {
          const video = $('audioStkVideoInput').files?.[0];
          if (!video) return showToast('Pilih file video dulu.');
          if (video.size > 18 * 1024 * 1024) return showToast('Video maksimal 18 MB.');
          payload.videoData = await fileToBase64(video);
        } else {
          const image = $('audioStkImageInput').files?.[0];
          const audio = $('audioStkAudioInput').files?.[0];
          if (!image || !audio) return showToast('Pilih foto dan file audio.');
          if (image.size + audio.size > 18 * 1024 * 1024) return showToast('Total file maksimal 18 MB.');
          payload.imageData = await fileToBase64(image);
          payload.audioData = await fileToBase64(audio);
        }
        await persistStickerSettingsNow();
        const result = await api('/api/stickers/create', { method: 'POST', body: payload });
        if (download) {
          const name = `stiker-${Date.now()}`;
          triggerDownload(base64Blob(result.webp, 'image/webp'), `${name}.webp`);
          if (result.ogg) triggerDownload(base64Blob(result.ogg, 'audio/ogg'), `${name}.ogg`);
          showToast('Stiker disimpan ke folder Unduhan');
        } else {
          showToast('Stiker disimpan ke koleksi lokal');
          loadStickerCollection();
        }
      } catch (err) {
        showToast(err.message);
      } finally {
        button.disabled = false;
      }
    }
    for (const [id, isAudio, download] of [
      ['btnSaveNewSticker', false, false],
      ['btnDownloadNewSticker', false, true],
      ['btnSaveAudioSticker', true, false],
      ['btnDownloadAudioSticker', true, true],
    ]) {
      $(id).onclick = () => createStickerOnly($(id), isAudio, download);
    }

    $('audioStkMode').onchange = () => {
      const isVid = $('audioStkMode').value === 'video';
      $('audioStkVideoBox').classList.toggle('hidden', !isVid);
      $('audioStkComboBox').classList.toggle('hidden', isVid);
    };
    $('btnSendAudioSticker').onclick = async () => {
      const targetJid = $('toolsTargetChat').value || state.activeJid;
      if (!targetJid) return showToast('Pilih chat tujuan dulu.');
      const mode = $('audioStkMode').value;
      const btn = $('btnSendAudioSticker');
      const payload = {
        jid: targetJid,
        packname: $('audioStkPackname').value.trim() || 'WA Lite',
        author: $('audioStkAuthor').value.trim() || 'WA Lite',
      };
      let pending = null;
      try {
        if (mode === 'video') {
          const vf = $('audioStkVideoInput').files?.[0];
          if (!vf) return showToast('Pilih file video dulu.');
          if (vf.size > 18 * 1024 * 1024) return showToast('Video maksimal 18 MB.');
          pending = showPendingOutgoing(state.activeAccountId, targetJid, 'Mengirim audio stiker\u2026');
          payload.videoData = await fileToBase64(vf);
        } else {
          const imf = $('audioStkImageInput').files?.[0];
          const auf = $('audioStkAudioInput').files?.[0];
          if (!imf || !auf) return showToast('Pilih foto dan file audio.');
          if (imf.size + auf.size > 18 * 1024 * 1024) return showToast('Total file maksimal 18 MB.');
          pending = showPendingOutgoing(state.activeAccountId, targetJid, 'Mengirim audio stiker\u2026');
          payload.imageData = await fileToBase64(imf);
          payload.audioData = await fileToBase64(auf);
        }
        btn.disabled = true;
        btn.textContent = 'Memproses ffmpeg...';
        await persistStickerSettingsNow();
        await api('/api/send-audio-sticker', { method: 'POST', body: payload });
        showToast('Audio Stiker terkirim');
      } catch (err) {
        removePendingOutgoing(pending);
        showToast(err.message);
      }
      finally { btn.disabled = false; btn.textContent = 'Buat & Kirim Audio Stiker'; }
    };

    $('btnConfirmSchedule').onclick = async () => {
      const targetJid = $('toolsTargetChat').value || state.activeJid;
      const text = $('scheduleText').value.trim();
      const val = $('scheduleTime').value;
      if (!targetJid || !text || !val) return showToast('Lengkapi chat tujuan, pesan, dan waktu.');
      try {
        await api('/api/schedules', { method: 'POST', body: { jid: targetJid, text, sendAt: new Date(val).getTime() } });
        $('scheduleText').value = '';
        showToast('Jadwal disimpan');
        loadSchedules();
      } catch (err) { showToast(err.message); }
    };

    // Plugins Tab
    $('btnReloadPlugins').onclick = async () => {
      try {
        await api('/api/plugins/reload', { method: 'POST' });
        loadPluginsList();
        showToast('Plugin dimuat ulang');
      } catch (err) { showToast(err.message); }
    };

    // Settings Tab
    document.querySelectorAll('[data-set-tab]').forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll('[data-set-tab]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        const t = btn.dataset.setTab;
        $('setTabAppearance').classList.toggle('hidden', t !== 'appearance');
        $('setTabAccount').classList.toggle('hidden', t !== 'account');
        $('setTabPrivacy').classList.toggle('hidden', t !== 'privacy');
        if (t === 'account') loadMyProfile();
        if (t === 'privacy') loadPrivacySettings();
      };
    });

    // Privacy Controls Wiring
    const updateWaPrivacy = async (key, value) => {
      try {
        await api('/api/privacy', { method: 'POST', body: { key, value } });
        showToast('Pengaturan privasi diperbarui');
      } catch (err) { showToast(err.message); }
    };
    $('btnRefreshPrivacy').onclick = loadPrivacySettings;
    $('privLastSeen').onchange = (e) => updateWaPrivacy('last', e.target.value);
    $('privOnline').onchange = (e) => updateWaPrivacy('online', e.target.value);
    $('privProfilePic').onchange = (e) => updateWaPrivacy('profile', e.target.value);
    $('privAbout').onchange = (e) => updateWaPrivacy('status', e.target.value);
    $('privGroups').onchange = (e) => updateWaPrivacy('groupadd', e.target.value);
    $('privDisappearing').onchange = (e) => updateWaPrivacy('disappearing', Number(e.target.value));
    $('privReadReceipts').onchange = (e) => updateWaPrivacy('readreceipts', e.target.checked ? 'all' : 'none');

    const saveLocalPriv = (patch) => {
      const cur = JSON.parse(localStorage.getItem('walite_local_priv') || '{}');
      localStorage.setItem('walite_local_priv', JSON.stringify({ ...cur, ...patch }));
      showToast('Pengaturan privasi disimpan');
    };
    $('privBlockUnknown').onchange = (e) => saveLocalPriv({ blockUnknown: e.target.checked });
    $('privDisableLinkPreview').onchange = (e) => {
      saveLocalPriv({ disableLinkPreview: e.target.checked });
      messageRowCache.clear();
      renderMessages(false);
    };

    // App Lock PIN dinonaktifkan & dibersihkan otomatis
    localStorage.removeItem('walite_app_pin');
    $('appLockOverlay')?.classList.add('hidden');
    const checkInitialLock = () => {
      localStorage.removeItem('walite_app_pin');
      $('appLockOverlay')?.classList.add('hidden');
    };
    checkInitialLock();
    $('btnSetAppLock')?.addEventListener('click', () => {
      localStorage.removeItem('walite_app_pin');
      loadPrivacySettings();
      showToast('Fitur kunci PIN sudah dinonaktifkan');
    });
    $('btnRemoveAppLock')?.addEventListener('click', () => {
      localStorage.removeItem('walite_app_pin');
      $('appLockPinInput').value = '';
      $('appLockOverlay')?.classList.add('hidden');
      loadPrivacySettings();
      showToast('PIN kunci aplikasi dihapus');
    });
    $('btnLockNow')?.addEventListener('click', () => {
      localStorage.removeItem('walite_app_pin');
      $('appLockOverlay')?.classList.add('hidden');
    });
    const tryUnlock = () => {
      localStorage.removeItem('walite_app_pin');
      $('appLockOverlay')?.classList.add('hidden');
      $('appLockPinInput').value = '';
    };
    $('btnUnlockApp').onclick = tryUnlock;
    $('appLockPinInput').onkeydown = (e) => { if (e.key === 'Enter') tryUnlock(); };
    document.querySelectorAll('[data-preset]').forEach((btn) => {
      btn.onclick = () => {
        const p = PRESETS[btn.dataset.preset];
        if (!p) return;
        saveAndApplyUi(p);
        syncSettingsInputs();
        showToast(`Preset ${btn.textContent} diterapkan`);
      };
    });
    $('uiAccent').oninput = (e) => { $('uiAccentHex').textContent = e.target.value; saveAndApplyUi({ accent: e.target.value }); };
    $('uiBubbleOut').oninput = (e) => { $('uiBubbleOutHex').textContent = e.target.value; saveAndApplyUi({ bubbleOut: e.target.value }); };
    $('uiBubbleIn').oninput = (e) => { $('uiBubbleInHex').textContent = e.target.value; saveAndApplyUi({ bubbleIn: e.target.value }); };
    $('uiBgChat').oninput = (e) => { $('uiBgChatHex').textContent = e.target.value; saveAndApplyUi({ bgChat: e.target.value }); };
    $('uiFontSize').oninput = (e) => { $('uiFontSizeVal').textContent = e.target.value; saveAndApplyUi({ fontSize: Number(e.target.value) }); };
    $('uiSidebarWidth').oninput = (e) => { $('uiSidebarVal').textContent = e.target.value; saveAndApplyUi({ sidebarWidth: Number(e.target.value) }); };
    $('uiBubbleRadius').oninput = (e) => { $('uiRadiusVal').textContent = e.target.value; saveAndApplyUi({ bubbleRadius: Number(e.target.value) }); };
    $('uiCompactMode').onchange = (e) => saveAndApplyUi({ compact: e.target.checked });
    $('uiCustomCss').oninput = (e) => saveAndApplyUi({ customCss: e.target.value });
    $('btnPickWallpaper').onclick = () => $('uiWallpaperFile').click();
    $('uiWallpaperFile').onchange = async (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (!f) return;
      if (f.size > 3 * 1024 * 1024) return showToast('Wallpaper maksimal 3 MB.');
      saveAndApplyUi({ wallpaper: await fileToBase64(f) });
      showToast('Wallpaper diterapkan');
    };
    $('btnClearWallpaper').onclick = () => { saveAndApplyUi({ wallpaper: '' }); showToast('Wallpaper dihapus'); };
    $('btnExportTheme').onclick = () => triggerDownload(new Blob([JSON.stringify(getSavedUi(), null, 2)], { type: 'application/json' }), 'wa-lite-theme.json');
    $('btnImportTheme').onclick = () => $('uiImportFile').click();
    $('uiImportFile').onchange = async (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (!f) return;
      try {
        const parsed = JSON.parse(await f.text());
        localStorage.setItem(UI_KEY, JSON.stringify(parsed));
        applyCustomUi(parsed);
        syncSettingsInputs();
        showToast('Tema diimpor');
      } catch { showToast('File JSON tidak valid.'); }
    };
    $('btnResetTheme').onclick = () => {
      localStorage.removeItem(UI_KEY);
      applyCustomUi({ theme: 'dark', accent: '', bubbleOut: '', bubbleIn: '', bgChat: '', fontSize: '', sidebarWidth: '', bubbleRadius: '', wallpaper: '', customCss: '', compact: false });
      syncSettingsInputs();
      showToast('Tampilan dikembalikan ke default');
    };

    // Account & Edit Profile Controls inside Settings
    $('btnRefreshProfile').onclick = loadMyProfile;
    $('btnPickProfilePic').onclick = () => $('profilePicInput').click();
    $('profilePicInput').onchange = async (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (!f) return;
      if (f.size > 5 * 1024 * 1024) return showToast('Foto profil maksimal 5 MB.');
      showToast('Mengunggah foto profil...');
      try {
        await api('/api/profile/picture', { method: 'POST', body: { data: await fileToBase64(f) } });
        state.avatarCache.clear();
        refreshOwnProfileAvatar();
        showToast('Foto profil diperbarui');
      } catch (err) { showToast(err.message); }
    };
    $('btnRemoveProfilePic').onclick = async () => {
      if (!confirm('Hapus foto profil WhatsApp Anda?')) return;
      try {
        await api('/api/profile/picture', { method: 'DELETE' });
        state.avatarCache.clear();
        refreshOwnProfileAvatar();
        showToast('Foto profil dihapus');
      } catch (err) { showToast(err.message); }
    };
    $('btnEditProfileAbout').onclick = () => {
      $('profileAboutEditRow').classList.toggle('hidden');
      if (!$('profileAboutEditRow').classList.contains('hidden')) $('profileAboutInput').focus();
    };
    $('btnSaveProfileAbout').onclick = async () => {
      try {
        const val = $('profileAboutInput').value.trim();
        await api('/api/profile/about', { method: 'POST', body: { about: val } });
        $('profileAboutDisplay').textContent = val || 'Belum ada info';
        $('profileAboutEditRow').classList.add('hidden');
        showToast('About diperbarui');
      } catch (err) { showToast(err.message); }
    };
    $('btnEditProfileName').onclick = () => {
      $('profileNameEditRow').classList.toggle('hidden');
      if (!$('profileNameEditRow').classList.contains('hidden')) $('profileNameInput').focus();
    };
    $('btnSaveProfileName').onclick = async () => {
      try {
        const val = $('profileNameInput').value.trim();
        if (!val) return showToast('Nama tidak boleh kosong.');
        await api('/api/profile/name', { method: 'POST', body: { name: val } });
        $('profileNameDisplay').textContent = val;
        $('settingsProfileHeading').textContent = val;
        $('profileNameEditRow').classList.add('hidden');
        showToast('Nama WhatsApp diperbarui');
      } catch (err) { showToast(err.message); }
    };
    $('btnCopyMyPhone').onclick = async () => {
      const ph = $('profilePhoneDisplay').textContent || '';
      if (!ph || ph === '-') return;
      await navigator.clipboard.writeText(ph);
      showToast('Nomor telepon disalin');
    };

    $('btnSaveAccountLabel').onclick = async () => {
      const acc = getActiveAccount();
      if (!acc) return;
      try {
        await api(`/api/accounts/${encodeURIComponent(acc.id)}`, { method: 'PATCH', body: { label: $('editAccountLabel').value.trim() } });
        showToast('Label disimpan');
      } catch (err) { showToast(err.message); }
    };
    $('btnManageConnectToggle').onclick = async () => {
      const acc = getActiveAccount();
      if (!acc) return;
      const action = acc.status === 'sleeping' ? 'connect' : 'disconnect';
      await api(`/api/accounts/${encodeURIComponent(acc.id)}/${action}`, { method: 'POST' });
    };
    $('btnManageLogout').onclick = async () => {
      const acc = getActiveAccount();
      if (!acc || !confirm(`Logout dari ${acc.label}?`)) return;
      await api(`/api/accounts/${encodeURIComponent(acc.id)}/logout`, { method: 'POST' });
      showToast('Berhasil logout');
    };
    $('btnManageDelete').onclick = async () => {
      const acc = getActiveAccount();
      if (!acc || !confirm(`Hapus akun ${acc.label} beserta sesi lokalnya?`)) return;
      await api(`/api/accounts/${encodeURIComponent(acc.id)}`, { method: 'DELETE' });
      showToast('Akun dihapus');
    };

    // Poll, Forward, Group, Call, Modals
    $('btnOpenPoll').onclick = () => { $('pollQuestion').value = ''; $('pollOptions').value = ''; openModal('modalPoll'); };
    $('btnConfirmSendPoll').onclick = async () => {
      if (!state.activeJid) return;
      const values = $('pollOptions').value.split('\n').map((s) => s.trim()).filter(Boolean);
      try {
        await api('/api/poll', {
          method: 'POST',
          body: { jid: state.activeJid, name: $('pollQuestion').value.trim(), values, selectableCount: $('pollMultiSelect').checked ? values.length : 1 },
        });
        closeModals();
        showToast('Polling terkirim');
      } catch (err) { showToast(err.message); }
    };
    $('forwardSearch').oninput = renderForwardList;
    $('btnGroupInfo').onclick = openGroupModal;
  $('btnUnfollowChannel').onclick = () => {
    unfollowChannel(state.activeJid, $('chatHeaderName').textContent);
  };
    $('contactHeroAvatar').onclick = () => openPhotoViewer(currentContactInfo?.pnJid || currentContactInfo?.jid);
  $('groupHeroAvatar').onclick = () => openPhotoViewer(state.activeJid);
  $('btnContactInfo').onclick = () => { if (state.activeJid) openContactModal(state.activeJid); };
    document.querySelector('.conv-header-left').style.cursor = 'pointer';
    document.querySelector('.conv-header-left').onclick = () => {
      if (!state.activeJid) return;
      if (state.activeJid.endsWith('@g.us')) openGroupModal();
      else if (!state.activeJid.endsWith('@newsletter')) openContactModal(state.activeJid);
    };

    // Contact Info Drawer Wiring
    $('btnContactEditName').onclick = async () => {
      if (!currentContactInfo?.jid) return;
      const next = prompt('Ubah nama kontak:', currentContactInfo.name || '');
      if (!next || !next.trim()) return;
      try {
        const data = await api('/api/contact/rename', { method: 'POST', body: { jid: currentContactInfo.jid, name: next.trim() } });
      contactCache.clear();
        state.chats = data.chats || state.chats;
        $('contactHeroName').textContent = next.trim();
        renderListColumn();
        showToast('Nama kontak diperbarui');
      } catch (err) { showToast(err.message); }
    };
    $('btnContactSendMessage').onclick = () => {
      if (!currentContactInfo) return;
      const target = currentContactInfo.pnJid || currentContactInfo.jid;
      const name = currentContactInfo.name || null;
      closeModals();
      switchTab('chats');
      selectChat(target, name);
    };
    $('btnContactMediaDocs').onclick = () => showToast(`Ada ${$('contactMediaCount').textContent} media/tautan/dok di cache.`);
    $('btnContactStarred').onclick = () => showToast(`Ada ${$('contactStarredCount').textContent} pesan berbintang.`);
    $('chkContactMute').onchange = (e) => {
      if (!currentContactInfo?.jid) return;
      const s = new Set(JSON.parse(localStorage.getItem('walite_muted') || '[]'));
      if (e.target.checked) s.add(currentContactInfo.jid);
      else s.delete(currentContactInfo.jid);
      localStorage.setItem('walite_muted', JSON.stringify(Array.from(s)));
      showToast(e.target.checked ? 'Notifikasi disenyapkan' : 'Notifikasi diaktifkan');
    };
    $('btnContactEphemeral').onclick = () => showToast('Pesan sementara untuk chat pribadi belum didukung oleh engine WA Lite.');
    $('btnContactRestricted').onclick = () => showToast('Fitur pembatasan chat belum didukung oleh engine WA Lite.');
    $('btnContactTheme').onclick = () => { closeModals(); switchTab('settings'); };
    $('btnContactEncryption').onclick = () => alert('Enkripsi End-to-End\\n\\nWhatsApp menggunakan enkripsi end-to-end untuk pesan pribadi.');

    $('btnContactFav').onclick = async () => {
      const jid = currentContactInfo?.jid;
      if (!jid) return;
      const chat = state.chats.find((item) => item.id === jid || item.id === currentContactInfo?.pnJid);
      const targetJid = chat?.id || jid;
      const favorite = !chat?.favorite;
      try {
        const data = await api('/api/chat/favorite', { method: 'POST', body: { jid: targetJid, favorite } });
        state.chats = data.chats || state.chats;
        $('contactFavLabel').textContent = favorite ? 'Hapus dari favorit' : 'Tambah ke favorit';
        renderListColumn();
        showToast(favorite ? 'Ditambahkan ke favorit' : 'Dihapus dari favorit');
      } catch (err) { showToast(err.message); }
    };
    $('btnContactAddList').onclick = async () => {
      const jid = currentContactInfo?.jid;
      if (!jid) return;
      const chat = state.chats.find((item) => item.id === jid || item.id === currentContactInfo?.pnJid);
      const targetJid = chat?.id || jid;
      const listName = prompt('Nama daftar:');
      if (!listName?.trim()) return;
      try {
        const data = await api('/api/chat/list', { method: 'POST', body: { jid: targetJid, listName: listName.trim() } });
        state.chats = data.chats || state.chats;
        renderListColumn();
        showToast(`Kontak ditambahkan ke daftar ${listName.trim()}`);
      } catch (err) { showToast(err.message); }
    };
    $('btnContactExport').onclick = () => {
      const jid = currentContactInfo?.jid;
      if (!jid) return;
      const chat = state.chats.find((item) => item.id === jid || item.id === currentContactInfo?.pnJid);
      exportChat(chat?.id || jid, currentContactInfo.name || 'kontak');
    };
    $('btnContactClear').onclick = () => {
      if (!confirm('Bersihkan tampilan obrolan ini?')) return;
      state.messages = [];
      renderMessages(false);
      closeModals();
      showToast('Obrolan dibersihkan');
    };
    $('btnContactBlock').onclick = async () => {
      if (!currentContactInfo?.jid || !confirm(`Blokir ${currentContactInfo.name}?`)) return;
      try {
        await api('/api/contact/block', { method: 'POST', body: { jid: currentContactInfo.jid, block: true } });
        showToast(`${currentContactInfo.name} diblokir`);
        closeModals();
      } catch (err) { showToast(err.message); }
    };
    $('btnContactReport').onclick = () => {
      showToast('Pelaporan kontak belum tersedia di WA Lite.');
    };
    $('btnContactDelete').onclick = () => {
      if (!confirm('Hapus obrolan ini dari tampilan?')) return;
      state.messages = [];
      renderMessages(false);
      closeModals();
      showToast('Obrolan dihapus dari layar');
    };
    $('btnToggleEditSubject').onclick = () => {
      $('groupSubjectEditRow').classList.toggle('hidden');
      $('groupSubjectInput').focus();
    };
    $('btnToggleEditDesc').onclick = () => {
      $('groupDescEditRow').classList.toggle('hidden');
      $('groupDescInput').focus();
    };
    $('btnCancelEditDesc').onclick = () => $('groupDescEditRow').classList.add('hidden');
    $('btnExpandGroupDesc').onclick = () => {
      const clamped = $('groupDescDisplay').classList.toggle('clamped');
      $('btnExpandGroupDesc').textContent = clamped ? 'Baca selengkapnya' : 'Sembunyikan';
    };
    const showGroupSearch = () => {
      $('groupMemberSearchWrap').classList.remove('hidden');
      $('groupMemberSearch').focus();
    };
    $('btnFocusGroupSearch').onclick = showGroupSearch;
    $('btnToggleMemberSearch').onclick = () => {
      $('groupMemberSearchWrap').classList.toggle('hidden');
      if (!$('groupMemberSearchWrap').classList.contains('hidden')) $('groupMemberSearch').focus();
    };
    $('groupMemberSearch').oninput = renderGroupMembers;
    $('btnToggleAddMember').onclick = () => {
      $('groupAddMemberRow').classList.toggle('hidden');
      if (!$('groupAddMemberRow').classList.contains('hidden')) $('groupAddPhone').focus();
    };
    $('btnSaveGroupSubject').onclick = () => {
      const val = $('groupSubjectInput').value.trim();
      if (!val) return;
      api(`/api/group/${encodeURIComponent(state.activeJid)}/subject`, { method: 'POST', body: { subject: val } })
        .then(() => {
          $('groupSubjectDisplay').textContent = val;
          $('chatHeaderName').textContent = val;
          $('groupSubjectEditRow').classList.add('hidden');
          showToast('Subjek grup diubah');
        })
        .catch((e) => showToast(e.message));
    };
    $('btnSaveGroupDesc').onclick = () => {
      const val = $('groupDescInput').value;
      api(`/api/group/${encodeURIComponent(state.activeJid)}/description`, { method: 'POST', body: { description: val } })
        .then(() => {
          $('groupDescDisplay').textContent = val.trim() || 'Tambahkan deskripsi grup';
          $('groupDescEditRow').classList.add('hidden');
          showToast('Deskripsi grup diubah');
        })
        .catch((e) => showToast(e.message));
    };
    const copyGroupInvite = async () => {
      try {
        const data = await api(`/api/group/${encodeURIComponent(state.activeJid)}/invite`);
        await navigator.clipboard.writeText(data.link);
        showToast('Link undangan grup disalin');
      } catch (err) { showToast(err.message); }
    };
    $('btnCopyGroupInvite').onclick = copyGroupInvite;
    $('btnCopyGroupInviteRow').onclick = copyGroupInvite;

    // Extended Group Info Actions
    $('btnGroupMediaDocs').onclick = () => {
      const items = state.messages.filter((m) => m.hasMedia || /https?:\/\//i.test(m.text || ''));
      showToast(`Ditemukan ${items.length} media, tautan, atau dokumen di cache chat ini.`);
    };
    $('btnGroupStarred').onclick = () => {
      const starred = getStarredSet();
      const items = state.messages.filter((m) => starred.has(m.id));
      showToast(`Ada ${items.length} pesan berbintang di grup ini.`);
    };
    $('btnGroupPermissions').onclick = () => $('groupPermBox').classList.toggle('hidden');
    $('chkGroupAnnounce').onchange = async (e) => {
      try {
        await api(`/api/group/${encodeURIComponent(state.activeJid)}/setting`, {
          method: 'POST',
          body: { setting: e.target.checked ? 'announcement' : 'not_announcement' },
        });
        showToast('Izin kirim pesan grup diperbarui');
      } catch (err) { e.target.checked = !e.target.checked; showToast(err.message); }
    };
    $('chkGroupLocked').onchange = async (e) => {
      try {
        await api(`/api/group/${encodeURIComponent(state.activeJid)}/setting`, {
          method: 'POST',
          body: { setting: e.target.checked ? 'locked' : 'unlocked' },
        });
        showToast('Izin edit info grup diperbarui');
      } catch (err) { e.target.checked = !e.target.checked; showToast(err.message); }
    };
    $('btnGroupNotif').onclick = () => {
      const s = new Set(JSON.parse(localStorage.getItem('walite_muted') || '[]'));
      if (s.has(state.activeJid)) s.delete(state.activeJid);
      else s.add(state.activeJid);
      localStorage.setItem('walite_muted', JSON.stringify(Array.from(s)));
      $('groupNotifStatus').textContent = s.has(state.activeJid) ? 'Dibisukan' : 'Aktif';
      showToast(s.has(state.activeJid) ? 'Notifikasi grup dibisukan' : 'Notifikasi grup diaktifkan');
    };
    $('btnGroupVoiceNotif').onclick = () => {
      const s = new Set(JSON.parse(localStorage.getItem('walite_muted_group_voice') || '[]'));
      if (s.has(state.activeJid)) s.delete(state.activeJid);
      else s.add(state.activeJid);
      localStorage.setItem('walite_muted_group_voice', JSON.stringify(Array.from(s)));
      const muted = s.has(state.activeJid);
      $('groupVoiceNotifStatus').textContent = muted ? 'Dibisukan' : 'Aktif';
      showToast(muted ? 'Notifikasi voice chat dibisukan' : 'Notifikasi voice chat diaktifkan');
    };
    $('btnGroupTheme').onclick = () => { closeModals(); switchTab('settings'); };
    $('btnGroupEphemeral').onclick = async () => {
      const cur = currentGroupInfo?.ephemeralDuration || 0;
      const next = cur === 0 ? 604800 : 0; // Toggle 7 days <-> Off
      try {
        await api(`/api/group/${encodeURIComponent(state.activeJid)}/ephemeral`, {
          method: 'POST',
          body: { seconds: next },
        });
        if (currentGroupInfo) currentGroupInfo.ephemeralDuration = next;
        $('groupEphemeralVal').textContent = formatEphemeralLabel(next);
        showToast(`Pesan sementara: ${formatEphemeralLabel(next)}`);
      } catch (err) { showToast(err.message); }
    };
    $('btnGroupPrivacy').onclick = () => showToast('Pengaturan privasi tingkat lanjut belum didukung oleh engine WA Lite.');
    $('btnGroupEncryption').onclick = () => {
      alert('Enkripsi End-to-End\n\nPesan dan panggilan di grup ini diamankan dengan enkripsi end-to-end protokol Signal. Tidak seorang pun di luar obrolan ini, termasuk WhatsApp, yang dapat membaca atau mendengarkannya.');
    };
    $('btnGroupAddCommunity').onclick = () => { closeModals(); switchTab('communities'); };
    $('btnGroupSimilar').onclick = () => showToast('Pembuatan grup serupa belum tersedia di WA Lite.');
    $('btnGroupFav').onclick = async () => {
      if (!state.activeJid) return;
      const chat = state.chats.find((item) => item.id === state.activeJid);
      const favorite = !chat?.favorite;
      try {
        const data = await api('/api/chat/favorite', { method: 'POST', body: { jid: state.activeJid, favorite } });
        state.chats = data.chats || state.chats;
        $('groupFavLabel').textContent = favorite ? 'Hapus dari favorit' : 'Tambah ke favorit';
        renderListColumn();
        showToast(favorite ? 'Ditambahkan ke favorit' : 'Dihapus dari favorit');
      } catch (err) { showToast(err.message); }
    };
    $('btnGroupAddList').onclick = async () => {
      if (!state.activeJid) return;
      const listName = prompt('Nama daftar:');
      if (!listName?.trim()) return;
      try {
        const data = await api('/api/chat/list', { method: 'POST', body: { jid: state.activeJid, listName: listName.trim() } });
        state.chats = data.chats || state.chats;
        renderListColumn();
        showToast(`Grup ditambahkan ke daftar ${listName.trim()}`);
      } catch (err) { showToast(err.message); }
    };
    $('btnGroupClearChat').onclick = () => {
      if (!confirm('Bersihkan tampilan obrolan ini di layar?')) return;
      state.messages = [];
      renderMessages(false);
      closeModals();
      showToast('Obrolan dibersihkan');
    };
    $('btnGroupLeave').onclick = async () => {
      if (!confirm('Keluar dari grup ini?')) return;
      try {
        await api(`/api/group/${encodeURIComponent(state.activeJid)}/leave`, { method: 'POST' });
        closeModals();
        showToast('Anda keluar dari grup');
      } catch (err) { showToast(err.message); }
    };
    $('btnGroupReport').onclick = () => {
      showToast('Pelaporan grup belum tersedia di WA Lite.');
    };

    // Floating Message Context Menu Wiring
    $('msgContextOverlay').onclick = (e) => {
      if (e.target === $('msgContextOverlay')) closeMsgContextMenu();
    };
    document.querySelectorAll('.ctx-rx-btn').forEach((b) => {
      b.onclick = async () => {
        const m = contextTargetMsg;
        closeMsgContextMenu();
        if (!m) return;
        let emoji = b.dataset.rx;
        if (b.classList.contains('ctx-rx-more') || !emoji) {
          const custom = prompt('Masukkan emoji reaksi:', '\u{2764}\u{FE0F}');
          if (!custom || !custom.trim()) return;
          emoji = custom.trim();
        }
        try {
          await api('/api/react', { method: 'POST', body: { jid: m.jid, msgId: m.id, emoji } });
        } catch (err) { showToast(err.message); }
      };
    });
    document.querySelectorAll('#msgContextOverlay .ctx-item').forEach((item) => {
      item.onclick = async () => {
        const m = contextTargetMsg;
        const act = item.dataset.ctx;
        closeMsgContextMenu();
        if (!m) return;
        if (act === 'info') {
          const who = m.fromMe ? 'Anda' : (m.senderName || m.pushName || m.participant || m.jid);
          showToast(`Pengirim: ${who} \u00B7 ${new Date(m.timestamp).toLocaleString(window.WA_LOCALE || 'id-ID')}`, 4000);
        } else if (act === 'reply') {
          setReplyContext(m);
        } else if (act === 'react') {
          const rx = prompt('Masukkan emoji reaksi:', '\u{2764}\u{FE0F}');
          if (rx) api('/api/react', { method: 'POST', body: { jid: m.jid, msgId: m.id, emoji: rx.trim() } }).catch((e) => showToast(e.message));
        } else if (act === 'forward') {
          openForwardModal(m);
        } else if (act === 'edit') {
          setEditContext(m);
        } else if (act === 'pin') {
          showToast('Sematan pesan belum didukung oleh engine WA Lite.');
        } else if (act === 'star') {
          const starred = toggleStarredMsg(m.id);
          showToast(starred ? 'Pesan diberi bintang' : 'Bintang pesan dihapus');
        } else if (act === 'favorite') {
          showToast('Favorit pesan belum didukung oleh engine WA Lite.');
        } else if (act === 'delete') {
          deleteMsg(m);
        }
      };
    });

    // Chat List Right-Click Context Menu Wiring
    $('chatContextOverlay').onclick = (e) => {
      if (e.target === $('chatContextOverlay')) closeChatContextMenu();
    };
    $('chatContextOverlay').oncontextmenu = (e) => {
      e.preventDefault();
      if (e.target === $('chatContextOverlay')) closeChatContextMenu();
    };
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (!$('chatContextOverlay').classList.contains('hidden')) closeChatContextMenu();
        if (!$('msgContextOverlay').classList.contains('hidden')) closeMsgContextMenu();
      }
    });

    const muteWrap = $('chatCtxMuteWrap');
    const listWrap = $('chatCtxListWrap');
    muteWrap.onmouseenter = () => {
      $('chatCtxMuteSub').classList.remove('hidden');
      $('chatCtxListSub').classList.add('hidden');
    };
    muteWrap.onmouseleave = () => $('chatCtxMuteSub').classList.add('hidden');
    listWrap.onmouseenter = () => {
      $('chatCtxListSub').classList.remove('hidden');
      $('chatCtxMuteSub').classList.add('hidden');
    };
    listWrap.onmouseleave = () => $('chatCtxListSub').classList.add('hidden');

    document.querySelectorAll('#chatCtxMuteSub [data-mute-dur]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const chat = contextTargetChat;
        const dur = Number(btn.dataset.muteDur);
        closeChatContextMenu();
        if (!chat) return;
        try {
          const data = await api('/api/chat/mute', {
            method: 'POST',
            body: { jid: chat.id, durationMs: dur === 0 ? null : dur },
          });
          state.chats = data.chats || state.chats;
          renderListColumn();
          showToast(dur === 0 ? 'Notifikasi dibunyikan kembali' : 'Notifikasi chat disenyapkan');
        } catch (err) { showToast(err.message); }
      };
    });

    document.querySelectorAll('#chatContextOverlay [data-chat-ctx]').forEach((btn) => {
      btn.onclick = async (e) => {
        const act = btn.dataset.chatCtx;
        if (act === 'mute-toggle') {
          e.stopPropagation();
          $('chatCtxMuteSub').classList.toggle('hidden');
          $('chatCtxListSub').classList.add('hidden');
          return;
        }
        if (act === 'list-toggle') {
          e.stopPropagation();
          $('chatCtxListSub').classList.toggle('hidden');
          $('chatCtxMuteSub').classList.add('hidden');
          return;
        }
        const chat = contextTargetChat;
        closeChatContextMenu();
        if (!chat) return;

        try {
          if (act === 'archive') {
            const next = !chat.archived;
            const data = await api('/api/chat/archive', { method: 'POST', body: { jid: chat.id, archive: next } });
            state.chats = data.chats || state.chats;
            if (state.activeJid === chat.id) {
              $('btnArchiveChat').classList.toggle('active', next);
              $('btnArchiveChat').title = next ? 'Keluarkan dari Arsip' : 'Arsipkan Chat';
              $('btnArchiveChat').setAttribute('aria-label', $('btnArchiveChat').title);
            }
            updateArchiveBadge();
            renderListColumn();
            showToast(next ? 'Chat diarsipkan' : 'Chat dikeluarkan dari arsip');
          } else if (act === 'pin') {
            const next = !chat.pinned;
            const data = await api('/api/chat/pin', { method: 'POST', body: { jid: chat.id, pin: next } });
            state.chats = data.chats || state.chats;
            renderListColumn();
            showToast(next ? 'Chat disematkan' : 'Sematan chat dilepas');
          } else if (act === 'unread') {
            const next = !(chat.unreadCount > 0);
            const data = await api('/api/chat/unread', { method: 'POST', body: { jid: chat.id, unread: next } });
            state.chats = data.chats || state.chats;
            renderListColumn();
            showToast(next ? 'Ditandai belum dibaca' : 'Ditandai sudah dibaca');
          } else if (act === 'favorite') {
            const next = !chat.favorite;
            const data = await api('/api/chat/favorite', { method: 'POST', body: { jid: chat.id, favorite: next } });
            state.chats = data.chats || state.chats;
            renderListColumn();
            showToast(next ? 'Ditambahkan ke favorit' : 'Dihapus dari favorit');
          } else if (act === 'block') {
            const isGroup = chat.isGroup || chat.id.endsWith('@g.us');
            if (isGroup) {
              if (!confirm(`Keluar dari grup "${chat.name || chat.id}"?`)) return;
              await api(`/api/group/${encodeURIComponent(chat.id)}/leave`, { method: 'POST' });
              showToast('Keluar dari grup');
            } else {
              if (!confirm(`Blokir kontak "${chat.name || chat.id}"?`)) return;
              await api('/api/contact/block', { method: 'POST', body: { jid: chat.id, block: true } });
              showToast('Kontak diblokir');
            }
          } else if (act === 'clear') {
            if (!confirm(`Bersihkan semua pesan di obrolan "${chat.name || chat.id}"?`)) return;
            const data = await api('/api/chat/clear', { method: 'POST', body: { jid: chat.id } });
            state.chats = data.chats || state.chats;
            if (state.activeJid === chat.id) {
              state.messages = [];
              renderMessages(false);
            }
            renderListColumn();
            showToast('Obrolan dibersihkan');
          } else if (act === 'delete') {
            if (!confirm(`Hapus obrolan "${chat.name || chat.id}" secara permanen?`)) return;
            const data = await api('/api/chat/delete', { method: 'POST', body: { jid: chat.id } });
            state.chats = data.chats || state.chats;
            if (state.activeJid === chat.id) {
              state.activeJid = null;
              state.messages = [];
              $('activeChatContainer').classList.add('hidden');
              $('emptyChatState').classList.remove('hidden');
            }
            updateArchiveBadge();
            renderListColumn();
            showToast('Obrolan dihapus');
          }
        } catch (err) {
          showToast(err.message);
        }
      };
    });
    $('btnAddGroupMember').onclick = async () => {
      const phone = $('groupAddPhone').value.trim();
      if (!phone) return;
      try {
        await api(`/api/group/${encodeURIComponent(state.activeJid)}/participants`, { method: 'POST', body: { participants: [phone], action: 'add' } });
        $('groupAddPhone').value = '';
        showToast('Anggota ditambahkan');
        openGroupModal();
      } catch (err) { showToast(err.message); }
    };
    document.querySelectorAll('.modal-close').forEach((b) => (b.onclick = closeModals));
    $('modalBackdrop').onclick = (e) => { if (e.target === $('modalBackdrop')) closeModals(); };
  }

  async function init() {
    bindEvents();
    try {
      const data = await api('/api/accounts');
      state.accounts = data.accounts || [];
      if (state.accounts.length) {
        await selectAccount(state.accounts[0].id);
      }
      const savedTab = localStorage.getItem('walite_active_tab');
      if (savedTab && savedTab !== 'chats' && savedTab !== 'status') {
        await switchTab(savedTab);
      } else {
        await switchTab('chats');
      }
    } catch {}
    connectWebSocket();
  }

  // Jembatan untuk public/gallery.js (tab Media).
  window.waBridge = {
    state, api, showToast, getStarredSet, toggleStarredMsg, openForwardModal,
    triggerDownload, mediaDownloadName,
    forgetMessages(accountId, items) {
      const gone = new Set(items.map((it) => `${it.jid}::${it.id}`));
      for (const { jid } of items) accountMessageCache.delete(`${accountId}::${jid}`);
      if (accountId === state.activeAccountId && state.activeJid) {
        const before = state.messages.length;
        state.messages = state.messages.filter((m) => !gone.has(`${m.jid}::${m.id}`));
        if (state.messages.length !== before) renderMessages(false);
      }
    },
  };

  init();
})();

