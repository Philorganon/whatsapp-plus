/* ==========================================================================
   WhatsApp Lite — Progressive UI/UX Enhancements (Zero-Dependency)
   Complements app.js with message grouping, emoji-only sizing, custom voice
   player, auto-contrast Custom UI, live appearance preview, dynamic popovers,
   connection banner, single-panel responsive mode, keyboard shortcuts, and ARIA.
   ========================================================================== */
(() => {
  'use strict';

  const doc = document;
  const root = doc.documentElement;
  root.lang = 'id';

  /* ------------------------------------------------------------------------
     1. Theme Transition, System Preference Fallback & Auto-Contrast
     ------------------------------------------------------------------------ */
  function parseColorRgb(str) {
    if (!str) return null;
    const s = str.trim();
    const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (hex) {
      let h = hex[1];
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
    }
    const rgb = s.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    return rgb ? [+rgb[1], +rgb[2], +rgb[3]] : null;
  }

  function relLuminance([r, g, b]) {
    const toLin = (c) => {
      const v = c / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
  }

  function contrastRatio(rgb1, rgb2) {
    const l1 = relLuminance(rgb1);
    const l2 = relLuminance(rgb2);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }

  let syncingContrast = false;

  function setIfChanged(style, prop, value) {
    if (value) {
      if (style.getPropertyValue(prop) !== value) style.setProperty(prop, value);
    } else if (style.getPropertyValue(prop)) {
      style.removeProperty(prop);
    }
  }

  function syncContrastVars() {
    if (syncingContrast) return;
    syncingContrast = true;
    try {
      const style = root.style;
      const accent = style.getPropertyValue('--accent');
      const accentRgb = parseColorRgb(accent);
      if (accentRgb) {
        const lum = relLuminance(accentRgb);
        setIfChanged(style, '--on-accent', lum > 0.36 ? '#04140C' : '#FFFFFF');
        setIfChanged(style, '--accent-soft', `rgba(${accentRgb[0]}, ${accentRgb[1]}, ${accentRgb[2]}, 0.14)`);
        setIfChanged(style, '--bg-active', `rgba(${accentRgb[0]}, ${accentRgb[1]}, ${accentRgb[2]}, 0.12)`);
      } else {
        setIfChanged(style, '--on-accent', '');
        setIfChanged(style, '--accent-soft', '');
        setIfChanged(style, '--bg-active', '');
      }

      const bubbleOut = style.getPropertyValue('--bubble-out');
      const bubbleRgb = parseColorRgb(bubbleOut);
      if (bubbleRgb) {
        const lum = relLuminance(bubbleRgb);
        setIfChanged(style, '--on-bubble-out', lum > 0.42 ? '#0C2418' : '#E8F6EF');
      } else {
        setIfChanged(style, '--on-bubble-out', '');
      }

      syncPresetHighlight();
    } finally {
      syncingContrast = false;
    }
  }

  function syncPresetHighlight() {
    const theme = root.getAttribute('data-theme') || 'dark';
    doc.querySelectorAll('.preset-chip[data-preset]').forEach((btn) => {
      const isActive = (btn.dataset.preset === 'paper' && theme === 'light') ||
                       (btn.dataset.preset === 'carbon' && theme !== 'light');
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-pressed', String(isActive));
    });
  }

  let themeSwitchTimer = 0;
  new MutationObserver((mutations) => {
    let styleChanged = false;
    for (const m of mutations) {
      if (m.attributeName === 'data-theme') {
        root.classList.add('theme-switching');
        clearTimeout(themeSwitchTimer);
        themeSwitchTimer = setTimeout(() => root.classList.remove('theme-switching'), 250);
        syncPresetHighlight();
      } else if (m.attributeName === 'style' && !syncingContrast) {
        styleChanged = true;
      }
    }
    if (styleChanged) syncContrastVars();
  }).observe(root, { attributes: true, attributeFilter: ['data-theme', 'style'] });

  try {
    const hasSavedTheme = !!localStorage.getItem('walite_theme') || !!localStorage.getItem('walite_custom_ui_v2');
    if (!hasSavedTheme && window.matchMedia('(prefers-color-scheme: light)').matches) {
      root.setAttribute('data-theme', 'light');
    }
  } catch { /* ignore storage restrictions */ }

  /* ------------------------------------------------------------------------
     2. Message Grouping (.grp-*), Emoji-Only Sizing, dir="auto", Voice Player
     ------------------------------------------------------------------------ */
  const EMOJI_ONLY_RE = /^(?:(?:\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*)\s*){1,3}$/u;

  function countEmojis(str) {
    const m = str.match(/\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*/gu);
    return m ? m.length : 0;
  }

  function parseMsgMinutes(row) {
    const meta = row.querySelector('.msg-meta');
    if (!meta) return null;
    const m = meta.textContent.match(/(\d{1,2})[:.](\d{2})/);
    return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : null;
  }

  function getSenderKey(row) {
    if (row.classList.contains('system')) return null;
    const dir = row.classList.contains('out') ? 'out' : row.classList.contains('in') ? 'in' : null;
    if (!dir) return null;
    const senderEl = row.querySelector('.msg-sender-name') || row.querySelector('.msg-sender');
    const name = senderEl ? senderEl.textContent.trim() : '';
    return dir + ':' + name;
  }

  function formatSec(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '0:00';
    const s = Math.floor(sec);
    const m = Math.floor(s / 60);
    return m + ':' + String(s % 60).padStart(2, '0');
  }

  let activeAudio = null;
  const SVG_PLAY = '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4" fill="currentColor" stroke="none"/></svg>';
  const SVG_PAUSE = '<svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/><rect x="14" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/></svg>';

  function enhanceAudioElement(audio) {
    if (audio.dataset.vpBound) return;
    audio.dataset.vpBound = '1';
    audio.classList.add('voice-native-hidden');

    const wrap = doc.createElement('div');
    wrap.className = 'voice-player';

    const playBtn = doc.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'voice-play-btn';
    playBtn.setAttribute('aria-label', 'Putar audio');
    playBtn.innerHTML = SVG_PLAY;

    const track = doc.createElement('div');
    track.className = 'voice-track';
    track.setAttribute('role', 'slider');
    track.setAttribute('aria-label', 'Progres audio');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    track.setAttribute('aria-valuenow', '0');
    track.tabIndex = 0;

    const BAR_COUNT = 28;
    const bars = [];
    for (let i = 0; i < BAR_COUNT; i++) {
      const b = doc.createElement('span');
      b.className = 'voice-bar';
      track.appendChild(b);
      bars.push(b);
    }

    const timeEl = doc.createElement('span');
    timeEl.className = 'voice-time';
    timeEl.textContent = '0:00';

    const speedBtn = doc.createElement('button');
    speedBtn.type = 'button';
    speedBtn.className = 'voice-speed';
    speedBtn.textContent = '1x';
    speedBtn.setAttribute('aria-label', 'Kecepatan putar');

    const speeds = [1, 1.5, 2];
    let speedIdx = 0;

    function updateProgress() {
      const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
      const cur = Number.isFinite(audio.currentTime) && audio.currentTime > 0 ? audio.currentTime : 0;
      const ratio = dur > 0 ? Math.min(1, cur / dur) : 0;
      const lit = Math.round(ratio * BAR_COUNT);
      for (let i = 0; i < BAR_COUNT; i++) {
        bars[i].classList.toggle('is-played', i < lit);
      }
      track.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
      timeEl.textContent = audio.paused && cur === 0 ? formatSec(dur) : formatSec(cur);
    }

    playBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (audio.paused) {
        if (activeAudio && activeAudio !== audio) activeAudio.pause();
        activeAudio = audio;
        audio.play().catch(() => {});
      } else {
        audio.pause();
      }
    });

    speedBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      speedIdx = (speedIdx + 1) % speeds.length;
      audio.playbackRate = speeds[speedIdx];
      speedBtn.textContent = speeds[speedIdx] + 'x';
    });

    function seekFromClientX(clientX) {
      const rect = track.getBoundingClientRect();
      if (!rect.width || !Number.isFinite(audio.duration)) return;
      const pct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      audio.currentTime = pct * audio.duration;
      updateProgress();
    }

    track.addEventListener('click', (e) => { e.stopPropagation(); seekFromClientX(e.clientX); });
    track.addEventListener('keydown', (e) => {
      if (!Number.isFinite(audio.duration)) return;
      if (e.key === 'ArrowRight') { audio.currentTime = Math.min(audio.duration, audio.currentTime + 5); e.preventDefault(); }
      if (e.key === 'ArrowLeft') { audio.currentTime = Math.max(0, audio.currentTime - 5); e.preventDefault(); }
    });

    audio.addEventListener('play', () => { playBtn.innerHTML = SVG_PAUSE; playBtn.setAttribute('aria-label', 'Jeda audio'); });
    audio.addEventListener('pause', () => { playBtn.innerHTML = SVG_PLAY; playBtn.setAttribute('aria-label', 'Putar audio'); });
    audio.addEventListener('ended', () => { playBtn.innerHTML = SVG_PLAY; playBtn.setAttribute('aria-label', 'Putar audio'); updateProgress(); });
    audio.addEventListener('loadedmetadata', updateProgress);
    audio.addEventListener('timeupdate', updateProgress);

    wrap.append(playBtn, track, timeEl, speedBtn);
    audio.insertAdjacentElement('afterend', wrap);
    updateProgress();
  }

  let prevMsgCount = 0;
  let animBudgetTs = 0;
  let animBudgetCount = 0;

  function processMessagesList(list) {
    const rows = Array.from(list.children).filter((el) => el.classList.contains('msg-row'));
    const keys = rows.map(getSenderKey);
    const mins = rows.map(parseMsgMinutes);

    const addedCount = rows.length - prevMsgCount;
    const shouldAnimateLast = prevMsgCount > 0 && addedCount > 0 && addedCount <= 2;
    prevMsgCount = rows.length;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      row.classList.remove('grp-single', 'grp-start', 'grp-mid', 'grp-end');
      const bubble = row.querySelector('.msg-bubble');
      const txt = row.querySelector('.msg-text');

      if (txt) {
        if (!txt.hasAttribute('dir')) txt.setAttribute('dir', 'auto');
        if (bubble && !bubble.classList.contains('sticker-bubble') && !bubble.querySelector('.media-box, .msg-quoted, .poll-card, .msg-rich-card, .msg-notice-card, .msg-view-once')) {
          const rawText = txt.textContent.trim();
          if (rawText && EMOJI_ONLY_RE.test(rawText)) {
            bubble.classList.add('emoji-only');
            bubble.dataset.emojiCount = String(countEmojis(rawText));
          } else {
            bubble.classList.remove('emoji-only');
            delete bubble.dataset.emojiCount;
          }
        }
      }

      if (shouldAnimateLast && i >= rows.length - addedCount && !row.dataset.seenOnce) {
        const now = Date.now();
        if (now - animBudgetTs > 1000) { animBudgetTs = now; animBudgetCount = 0; }
        if (animBudgetCount < 3) {
          row.classList.add('msg-animate-in');
          animBudgetCount++;
        }
      }
      row.dataset.seenOnce = '1';

      const key = keys[i];
      if (!key) continue;

      const samePrev = i > 0 && keys[i - 1] === key &&
        (mins[i] === null || mins[i - 1] === null || Math.abs(mins[i] - mins[i - 1]) <= 5);
      const sameNext = i < rows.length - 1 && keys[i + 1] === key &&
        (mins[i] === null || mins[i + 1] === null || Math.abs(mins[i + 1] - mins[i]) <= 5);

      if (samePrev && sameNext) row.classList.add('grp-mid');
      else if (samePrev) row.classList.add('grp-end');
      else if (sameNext) row.classList.add('grp-start');
      else row.classList.add('grp-single');
    }

    list.querySelectorAll('.media-box audio:not([data-vp-bound])').forEach(enhanceAudioElement);
  }

  /* ------------------------------------------------------------------------
     3. Search Clear Buttons, Slider Fill Track, Status Menu Anchor & Live Preview
     ------------------------------------------------------------------------ */
  function setupSearchClearButtons() {
    doc.querySelectorAll('.search-wrap').forEach((wrap) => {
      const input = wrap.querySelector('.search-input');
      if (!input || wrap.querySelector('.search-clear-btn')) return;
      const clearBtn = doc.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'search-clear-btn hidden';
      clearBtn.setAttribute('aria-label', 'Hapus pencarian');
      clearBtn.innerHTML = '<svg class="ico-xs" viewBox="0 0 24 24" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
      const sync = () => clearBtn.classList.toggle('hidden', !input.value);
      clearBtn.addEventListener('click', () => {
        input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
        sync();
      });
      input.addEventListener('input', sync);
      wrap.appendChild(clearBtn);
      sync();
    });
  }

  function setupRangeSliderFill() {
    const updateFill = (slider) => {
      const min = parseFloat(slider.min) || 0;
      const max = parseFloat(slider.max) || 100;
      const val = parseFloat(slider.value) || 0;
      const pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
      slider.style.setProperty('--fill', `${Math.max(0, Math.min(100, pct))}%`);
    };
    const sliders = doc.querySelectorAll('.range-slider');
    sliders.forEach((s) => {
      updateFill(s);
      s.addEventListener('input', () => updateFill(s));
      s.addEventListener('change', () => updateFill(s));
    });
    /* Sync after preset/reset/settings-tab clicks */
    doc.addEventListener('click', (e) => {
      if (e.target.closest('.preset-chip, #btnResetTheme, #btnImportTheme, [data-tab="settings"], [data-set-tab="appearance"], #btnToggleTheme')) {
        setTimeout(() => sliders.forEach(updateFill), 50);
      }
    });
  }
  function setupStatusMenuAnchor() {
    const trigger = doc.getElementById('btnStatusAddTrigger');
    if (!trigger) return;
    const positionMenu = () => {
      const menu = doc.querySelector('.status-create-menu:not(.hidden)');
      if (!menu) return;
      const r = trigger.getBoundingClientRect();
      const mw = menu.offsetWidth || 260;
      const left = Math.max(12, Math.min(window.innerWidth - mw - 12, r.right - mw));
      const top = Math.min(window.innerHeight - (menu.offsetHeight || 200) - 12, r.bottom + 8);
      menu.style.left = `${Math.round(left)}px`;
      menu.style.right = 'auto';
      menu.style.top = `${Math.round(top)}px`;
    };
    trigger.addEventListener('click', () => requestAnimationFrame(positionMenu));
    window.addEventListener('resize', positionMenu, { passive: true });
  }

  function setupSettingsAppearanceEnhancements() {
    const tab = doc.getElementById('setTabAppearance');
    const accentInput = doc.getElementById('uiAccent');
    if (!tab || !accentInput) return;

    /* Live Mini Conversation Preview */
    if (!tab.querySelector('.settings-live-preview')) {
      const preview = doc.createElement('div');
      preview.className = 'settings-live-preview';
      preview.setAttribute('aria-hidden', 'true');
      preview.innerHTML = `
        <div class="settings-preview-head">
          <span>Pratinjau langsung</span>
          <span>Carbon / Paper</span>
        </div>
        <div class="settings-preview-canvas">
          <div class="msg-row in grp-single">
            <div class="msg-bubble">
              <div class="msg-text">Tampilan bubble masuk &amp; latar chat diperbarui seketika.</div>
              <div class="msg-meta">10.41</div>
            </div>
          </div>
          <div class="msg-row out grp-single">
            <div class="msg-bubble">
              <div class="msg-text">Mantap, kontras teks dan sudut bubble ikut menyesuaikan.</div>
              <div class="msg-meta">10.42</div>
            </div>
          </div>
        </div>
        <div class="settings-preview-composer">
          <div class="settings-preview-pill">Ketik pesan</div>
          <div class="settings-preview-send">
            <svg class="ico-xs" viewBox="0 0 24 24"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
          </div>
        </div>
      `;
      const heading = tab.firstElementChild;
      if (heading) heading.insertAdjacentElement('afterend', preview);
    }

    /* 7 Quick Accent Swatches + Contrast Hint */
    const accentContainer = accentInput.closest('div');
    if (accentContainer && !accentContainer.querySelector('.accent-swatch-row')) {
      const swatches = [
        { name: 'Hijau', hex: '#2BD38A' },
        { name: 'Teal', hex: '#14B8A6' },
        { name: 'Biru', hex: '#3B82F6' },
        { name: 'Ungu', hex: '#8B5CF6' },
        { name: 'Merah muda', hex: '#EC4899' },
        { name: 'Jingga', hex: '#F97316' },
        { name: 'Abu', hex: '#64748B' },
      ];
      const row = doc.createElement('div');
      row.className = 'accent-swatch-row';
      row.setAttribute('role', 'group');
      row.setAttribute('aria-label', 'Preset warna aksen cepat');

      const warnEl = doc.createElement('div');
      warnEl.className = 'hint hidden';
      warnEl.style.color = 'var(--warn)';
      warnEl.textContent = 'Kontras warna aksen rendah terhadap permukaan aktif.';

      const checkAccentContrast = () => {
        const rgb = parseColorRgb(accentInput.value);
        const bgRgb = root.getAttribute('data-theme') === 'light' ? [255, 255, 255] : [17, 27, 33];
        if (rgb) {
          warnEl.classList.toggle('hidden', contrastRatio(rgb, bgRgb) >= 3.0);
        }
        row.querySelectorAll('.accent-swatch').forEach((b) => {
          b.classList.toggle('active', b.dataset.hex.toLowerCase() === accentInput.value.toLowerCase());
        });
      };

      swatches.forEach((sw) => {
        const b = doc.createElement('button');
        b.type = 'button';
        b.className = 'accent-swatch';
        b.style.background = sw.hex;
        b.dataset.hex = sw.hex;
        b.setAttribute('aria-label', `Warna aksen ${sw.name}`);
        b.setAttribute('data-tooltip', sw.name);
        b.addEventListener('click', () => {
          accentInput.value = sw.hex;
          accentInput.dispatchEvent(new Event('input', { bubbles: true }));
          accentInput.dispatchEvent(new Event('change', { bubbles: true }));
          checkAccentContrast();
        });
        row.appendChild(b);
      });

      accentInput.addEventListener('input', checkAccentContrast);
      doc.addEventListener('click', (e) => {
        if (e.target.closest('.preset-chip, #btnResetTheme, #btnImportTheme')) {
          setTimeout(checkAccentContrast, 50);
        }
      });
      accentContainer.append(row, warnEl);
      checkAccentContrast();
    }
  }
  /* ------------------------------------------------------------------------
     4. Connection Banner, Scroll FAB, Responsive Shell & Docked Drawer
     ------------------------------------------------------------------------ */
  function setupConnectionBanner() {
    const workspace = doc.querySelector('.workspace');
    if (!workspace || doc.getElementById('connStatusBanner')) return;
    const banner = doc.createElement('div');
    banner.id = 'connStatusBanner';
    banner.className = 'conn-banner hidden';
    banner.setAttribute('role', 'status');
    banner.setAttribute('aria-live', 'polite');
    workspace.prepend(banner);

    let hideTimer = 0;
    const show = (text, cls, autoHideMs = 0) => {
      clearTimeout(hideTimer);
      banner.className = `conn-banner ${cls}`;
      banner.textContent = text;
      if (autoHideMs > 0) {
        hideTimer = setTimeout(() => banner.classList.add('hidden'), autoHideMs);
      }
    };

    window.addEventListener('offline', () => show('Tidak terhubung ke jaringan. Memeriksa koneksi…', 'is-danger'));
    window.addEventListener('online', () => show('Terhubung kembali', 'is-ok', 2200));
  }

  function setupScrollFeatures() {
    doc.querySelectorAll('.list-scroll').forEach((scroller) => {
      const header = scroller.closest('.list-col')?.querySelector('.col-header');
      if (!header) return;
      scroller.addEventListener('scroll', () => {
        header.classList.toggle('is-scrolled', scroller.scrollTop > 2);
      }, { passive: true });
    });

    const convCol = doc.querySelector('.conv-col');
    const msgScroll = doc.querySelector('.messages-scroll');
    if (convCol && msgScroll && !convCol.querySelector('.scroll-bottom-fab')) {
      const fab = doc.createElement('button');
      fab.type = 'button';
      fab.className = 'scroll-bottom-fab hidden';
      fab.setAttribute('aria-label', 'Turun ke pesan terbaru');
      fab.setAttribute('data-tooltip', 'Pesan terbaru');
      fab.innerHTML = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>';
      fab.addEventListener('click', () => {
        msgScroll.scrollTo({ top: msgScroll.scrollHeight, behavior: 'smooth' });
      });
      convCol.appendChild(fab);

      const syncFab = () => {
        const dist = msgScroll.scrollHeight - msgScroll.scrollTop - msgScroll.clientHeight;
        fab.classList.toggle('hidden', dist <= 400);
      };
      msgScroll.addEventListener('scroll', syncFab, { passive: true });
      new MutationObserver(syncFab).observe(msgScroll, { childList: true, subtree: true });
    }
  }

  function setupResponsiveShell() {
    const shell = doc.querySelector('.app-shell');
    if (!shell) return;
    shell.classList.add('single-panel-ready');

    /* Sync aria-current on rail tabs */
    const syncNavAria = () => {
      doc.querySelectorAll('.rail .nav-btn').forEach((btn) => {
        if (btn.classList.contains('active')) btn.setAttribute('aria-current', 'page');
        else btn.removeAttribute('aria-current');
      });
    };
    const rail = doc.querySelector('.rail');
    if (rail) {
      new MutationObserver(syncNavAria).observe(rail, { attributes: true, subtree: true, attributeFilter: ['class'] });
      syncNavAria();
    }

    const convHeaderLeft = doc.querySelector('.conv-header-left');
    if (convHeaderLeft && !convHeaderLeft.querySelector('.conv-back-btn')) {
      const backBtn = doc.createElement('button');
      backBtn.type = 'button';
      backBtn.className = 'icon-btn conv-back-btn';
      backBtn.setAttribute('aria-label', 'Kembali ke daftar chat');
      backBtn.innerHTML = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>';
      backBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        shell.classList.remove('has-chat');
      });
      convHeaderLeft.prepend(backBtn);
    }

    const syncChatState = () => {
      const activeConv = doc.querySelector('.conv-active:not(.hidden)');
      shell.classList.toggle('has-chat', !!activeConv);
    };

    const convActive = doc.querySelector('.conv-active');
    if (convActive) {
      new MutationObserver(syncChatState).observe(convActive, { attributes: true, attributeFilter: ['class'] });
      syncChatState();
    }

    doc.addEventListener('click', (e) => {
      if (e.target.closest('.chat-item') && !e.target.closest('.chat-item-chevron')) {
        requestAnimationFrame(syncChatState);
      }
    });
    const syncDrawerState = () => {
      const openDrawer = Array.from(doc.querySelectorAll('.group-drawer')).some((el) => {
        const backdrop = el.closest('.modal-backdrop');
        const hiddenSelf = el.classList.contains('hidden');
        const hiddenBackdrop = backdrop ? backdrop.classList.contains('hidden') : false;
        return !hiddenSelf && !hiddenBackdrop;
      });
      shell.classList.toggle('drawer-open', openDrawer);
    };
    const modalBackdrop = doc.getElementById('modalBackdrop');
    if (modalBackdrop) {
      new MutationObserver(syncDrawerState).observe(modalBackdrop, { attributes: true, subtree: true, attributeFilter: ['class'] });
    }
    syncDrawerState();
  }
  /* ------------------------------------------------------------------------
     5. Keyboard Shortcuts, Shortcuts Modal, Dialog Focus Trap & Tooltips
     ------------------------------------------------------------------------ */
  function isVisible(el) {
    return !!(el && !el.classList.contains('hidden') && el.offsetParent !== null);
  }

  function isEditableTarget(el) {
    return !!(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable));
  }

  function openShortcutsModal() {
    let backdrop = doc.getElementById('shortcutsHelpModal');
    if (!backdrop) {
      backdrop = doc.createElement('div');
      backdrop.id = 'shortcutsHelpModal';
      backdrop.className = 'modal-backdrop';
      backdrop.setAttribute('role', 'dialog');
      backdrop.setAttribute('aria-modal', 'true');
      backdrop.setAttribute('aria-labelledby', 'shortcutsHelpTitle');
      backdrop.innerHTML = `
        <div class="modal">
          <div class="modal-head">
            <h3 id="shortcutsHelpTitle">Pintasan keyboard</h3>
            <button type="button" class="icon-btn" aria-label="Tutup">
              <svg class="ico-sm" viewBox="0 0 24 24" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </button>
          </div>
          <div class="modal-body shortcuts-list">
            <div class="shortcut-row"><span>Cari chat</span><kbd>Ctrl+K</kbd></div>
            <div class="shortcut-row"><span>Mulai chat baru</span><kbd>Ctrl+N</kbd></div>
            <div class="shortcut-row"><span>Buka Pengaturan</span><kbd>Ctrl+,</kbd></div>
            <div class="shortcut-row"><span>Pindah tab navigasi</span><kbd>Alt+1..5</kbd></div>
            <div class="shortcut-row"><span>Navigasi daftar chat</span><kbd>↑ / ↓</kbd></div>
            <div class="shortcut-row"><span>Tutup menu / modal / drawer</span><kbd>Esc</kbd></div>
            <div class="shortcut-row"><span>Tampilkan bantuan ini</span><kbd>?</kbd></div>
          </div>
        </div>
      `;
      const close = () => backdrop.classList.add('hidden');
      backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
      backdrop.querySelector('.icon-btn').addEventListener('click', close);
      doc.body.appendChild(backdrop);
    }
    backdrop.classList.remove('hidden');
  }

  function clickVisibleClose(container) {
    if (!container) return false;
    const btn = container.querySelector('[aria-label*="Tutup" i], [title*="Tutup" i], .modal-close, .status-tool-close, .status-text-close, .modal-head .icon-btn, .group-drawer-head .icon-btn');
    if (btn) { btn.click(); return true; }
    container.classList.add('hidden');
    return true;
  }

  function setupKeyboardAndFocus() {
    let lastFocusedBeforeModal = null;

    /* Let '+' reaction button trigger custom reaction handler instead of sending literal emoji */
    const moreRxBtn = doc.querySelector('.ctx-rx-more');
    if (moreRxBtn) {
      moreRxBtn.addEventListener('click', (e) => {
        const reactItem = doc.querySelector('#msgContextOverlay .ctx-item[data-ctx="react"]');
        if (reactItem) {
          e.stopImmediatePropagation();
          e.preventDefault();
          reactItem.click();
        }
      }, true);
    }

    doc.addEventListener('keydown', (e) => {
      const mod = e.ctrlKey || e.metaKey;

      if (mod && !e.shiftKey && e.key.toLowerCase() === 'k') {
        const search = Array.from(doc.querySelectorAll('.search-input')).find(isVisible);
        if (search) { e.preventDefault(); search.focus(); search.select(); }
        return;
      }

      if (mod && !e.shiftKey && e.key.toLowerCase() === 'n') {
        const btn = Array.from(doc.querySelectorAll('.new-chat-fab')).find(isVisible);
        if (btn) { e.preventDefault(); btn.click(); }
        return;
      }

      if (mod && e.key === ',') {
        const setBtn = doc.getElementById('railProfileBtn') || doc.querySelector('.rail-bottom .nav-btn');
        if (setBtn) { e.preventDefault(); setBtn.click(); }
        return;
      }

      if (e.altKey && !mod && e.key >= '1' && e.key <= '5') {
        const navBtns = doc.querySelectorAll('.rail-nav .rail-btn');
        const idx = parseInt(e.key, 10) - 1;
        if (navBtns[idx]) { e.preventDefault(); navBtns[idx].click(); }
        return;
      }

      if (e.key === '?' && !mod && !e.altKey && !isEditableTarget(e.target)) {
        e.preventDefault();
        openShortcutsModal();
        return;
      }

      if (e.key === 'Escape') {
        const layers = [
          '#shortcutsHelpModal:not(.hidden)',
          '.msg-ctx-overlay:not(.hidden)',
          '.chat-ctx-popup:not(.hidden)',
          '.sticker-picker-popover:not(.hidden)',
          '.status-create-menu:not(.hidden)',
          '.status-emoji-picker:not(.hidden)',
          '.status-discard-backdrop:not(.hidden)',
          '.modal-backdrop:not(.hidden)',
          '.status-fs-overlay:not(.hidden)',
        ];
        for (const sel of layers) {
          const el = doc.querySelector(sel);
          if (el) {
            e.preventDefault();
            if (sel.includes('ctx')) {
              el.click();
              el.classList.add('hidden');
            } else if (sel.includes('create-menu') || sel.includes('emoji-picker')) {
              el.classList.add('hidden');
            } else {
              clickVisibleClose(el);
            }
            if (lastFocusedBeforeModal && doc.contains(lastFocusedBeforeModal)) {
              lastFocusedBeforeModal.focus();
              lastFocusedBeforeModal = null;
            }
            return;
          }
        }
      }

      if (e.key === 'Tab') {
        const modal = doc.querySelector('#shortcutsHelpModal:not(.hidden) .modal, .modal-backdrop:not(.hidden) .modal:not(.hidden)');
        if (modal) {
          const focusables = Array.from(modal.querySelectorAll('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')).filter(isVisible);
          if (focusables.length) {
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            if (e.shiftKey && doc.activeElement === first) { e.preventDefault(); last.focus(); }
            else if (!e.shiftKey && doc.activeElement === last) { e.preventDefault(); first.focus(); }
          }
        }
      }
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && (e.target.matches('.search-input') || e.target.closest('.chat-item'))) {
        const listCol = e.target.closest('.list-col');
        const items = listCol ? Array.from(listCol.querySelectorAll('.chat-item')).filter(isVisible) : [];
        if (!items.length) return;
        const cur = e.target.closest('.chat-item');
        const idx = cur ? items.indexOf(cur) : -1;
        const nextIdx = e.key === 'ArrowDown' ? Math.min(items.length - 1, idx + 1) : Math.max(0, idx - 1);
        const target = items[nextIdx];
        if (target) {
          e.preventDefault();
          if (!target.hasAttribute('tabindex')) target.tabIndex = 0;
          target.focus();
        }
      } else if (e.key === 'Enter' && e.target.classList?.contains('chat-item')) {
        e.preventDefault();
        e.target.click();
      }
    });

    const modalBackdrop = doc.getElementById('modalBackdrop');
    if (modalBackdrop) {
      let activeModalEl = null;
      new MutationObserver(() => {
        const modal = modalBackdrop.classList.contains('hidden')
          ? null
          : modalBackdrop.querySelector('.modal:not(.hidden)');
        if (modal && modal !== activeModalEl) {
          activeModalEl = modal;
          lastFocusedBeforeModal = doc.activeElement;
          const first = Array.from(modal.querySelectorAll('input:not([type="hidden"]):not(:disabled), button:not(:disabled)')).find(isVisible);
          if (first) first.focus();
        } else if (!modal) {
          activeModalEl = null;
        }
      }).observe(modalBackdrop, { attributes: true, subtree: true, attributeFilter: ['class'] });
    }
  }

  function setupTooltipsAndAria() {
    const tip = doc.createElement('div');
    tip.className = 'tooltip hidden';
    tip.setAttribute('role', 'tooltip');
    doc.body.appendChild(tip);

    const SHORTCUT_MAP = {
      btnNewChat: 'Ctrl+N',
      railProfileBtn: 'Ctrl+,',
    };

    let showTimer = 0;
    let activeTarget = null;

    function hydrateAria(rootNode) {
      rootNode.querySelectorAll('.rail-btn, .rail-account, .rail-profile-btn, .icon-btn, .new-chat-fab').forEach((el) => {
        const t = el.getAttribute('title');
        if (t) {
          if (!el.getAttribute('aria-label')) el.setAttribute('aria-label', t);
          el.setAttribute('data-tooltip', t);
          el.removeAttribute('title');
        }
        if (el.id && SHORTCUT_MAP[el.id]) el.setAttribute('data-shortcut', SHORTCUT_MAP[el.id]);
      });
    }

    function refreshDynamicTitle(el) {
      const t = el.getAttribute('title');
      if (t) {
        el.setAttribute('aria-label', t);
        el.setAttribute('data-tooltip', t);
        el.removeAttribute('title');
      }
    }

    function hideTip() {
      clearTimeout(showTimer);
      activeTarget = null;
      tip.classList.add('hidden');
    }

    function showTip(target) {
      refreshDynamicTitle(target);
      const text = target.getAttribute('data-tooltip') || target.getAttribute('aria-label');
      if (!text) return;
      const shortcut = target.getAttribute('data-shortcut');
      tip.textContent = text;
      if (shortcut) {
        const kbd = doc.createElement('kbd');
        kbd.textContent = shortcut;
        tip.appendChild(kbd);
      }
      tip.classList.remove('hidden');
      const r = target.getBoundingClientRect();
      const tr = tip.getBoundingClientRect();
      let left = r.left + r.width / 2 - tr.width / 2;
      let top = r.bottom + 8;
      if (top + tr.height > window.innerHeight - 8) top = r.top - tr.height - 8;
      // Tooltip rail diletakkan di kanan agar tidak menutupi tombol lain.
      if (window.innerWidth >= 760 && target.closest('.rail-nav, .rail-bottom')) {
        left = r.right + 10;
        top = r.top + r.height / 2 - tr.height / 2;
      }
      left = Math.max(8, Math.min(window.innerWidth - tr.width - 8, left));
      tip.style.left = `${Math.round(left)}px`;
      tip.style.top = `${Math.round(top)}px`;
    }

    doc.addEventListener('pointerover', (e) => {
      const target = e.target.closest('[data-tooltip], [title], .rail-btn, .rail-profile-btn, .icon-btn, .new-chat-fab');
      if (!target || target === activeTarget) return;
      if (!target.matches('[data-tooltip], .rail-btn, .rail-profile-btn, .icon-btn, .new-chat-fab')) return;
      refreshDynamicTitle(target);
      hideTip();
      activeTarget = target;
      showTimer = setTimeout(() => showTip(target), 500);
    });
    doc.addEventListener('pointerout', (e) => {
      if (activeTarget && !activeTarget.contains(e.relatedTarget)) hideTip();
    });
    doc.addEventListener('pointerdown', hideTip, { passive: true });
    doc.addEventListener('scroll', hideTip, { capture: true, passive: true });

    hydrateAria(doc);
    new MutationObserver((muts) => {
      for (const m of muts) {
        for (const n of m.addedNodes) {
          if (n.nodeType === 1) hydrateAria(n);
        }
      }
    }).observe(doc.body, { childList: true, subtree: true });
  }
  /* ------------------------------------------------------------------------
     6. Bootstrap
     ------------------------------------------------------------------------ */
  function init() {
    syncContrastVars();
    setupSearchClearButtons();
    setupRangeSliderFill();
    setupStatusMenuAnchor();
    setupSettingsAppearanceEnhancements();
    setupConnectionBanner();
    setupScrollFeatures();
    setupResponsiveShell();
    setupKeyboardAndFocus();
    setupTooltipsAndAria();

    let rafId = 0;
    const msgList = doc.querySelector('.messages-list');
    if (msgList) {
      const schedule = () => {
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          processMessagesList(msgList);
        });
      };
      new MutationObserver(schedule).observe(msgList, { childList: true, subtree: true });
      processMessagesList(msgList);
    }
  }

  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();

// Klik kanan bawaan browser dimatikan, kecuali di kolom ketik atau saat teks diseleksi (salin/tempel).
document.addEventListener('contextmenu', (e) => {
  const typing = e.target.closest?.('input, textarea, [contenteditable="true"]');
  if (!typing && !String(window.getSelection())) e.preventDefault();
});

// Tahan klik pada stiker untuk memperbesar; lepas untuk menutup.
(() => {
  let timer = null;
  let overlay = null;
  let start = null;
  let swallowClick = false;

  function stickerAt(target) {
    const host = target.closest?.('.msg-sticker, .stk-pick-item, .stk-card img');
    if (!host) return null;
    return host.tagName === 'IMG' ? host : host.querySelector('img');
  }

  function end() {
    clearTimeout(timer);
    timer = null;
    if (!overlay) return;
    overlay.remove();
    overlay = null;
    // Klik yang menyusul setelah dilepas tidak boleh mengirim stiker atau membuka info.
    setTimeout(() => { swallowClick = false; }, 50);
  }

  document.addEventListener('pointerdown', (e) => {
    const img = e.button === 0 && stickerAt(e.target);
    if (!img) return;
    end();
    swallowClick = false;
    start = { x: e.clientX, y: e.clientY };
    timer = setTimeout(() => {
      overlay = document.createElement('div');
      overlay.className = 'sticker-peek';
      const big = document.createElement('img');
      big.src = img.currentSrc || img.src;
      big.alt = 'Pratinjau stiker';
      overlay.appendChild(big);
      document.body.appendChild(overlay);
      swallowClick = true;
    }, 300);
  }, true);

  document.addEventListener('pointermove', (e) => {
    // Menggeser sebelum pratinjau muncul berarti sedang menggulir, bukan menahan.
    if (timer && !overlay && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) end();
  }, true);
  for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, end, true);
  window.addEventListener('blur', end);
  document.addEventListener('dragstart', (e) => { if (stickerAt(e.target)) e.preventDefault(); }, true);
  window.addEventListener('click', (e) => {
    if (!swallowClick) return;
    swallowClick = false;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
})();

// Stiker WA yang gagal dimuat: coba sekali lagi, lalu sembunyikan (tidak dihapus dari akun).
document.addEventListener('error', (e) => {
  const img = e.target;
  if (img.tagName !== 'IMG' || !img.src.includes('/api/wa-stickers/')) return;
  if (!img.dataset.retried) {
    img.dataset.retried = '1';
    setTimeout(() => { img.src += '&retry=1'; }, 1500);
    return;
  }
  img.closest('.stk-pick-item, .stk-card')?.remove();
}, true);
