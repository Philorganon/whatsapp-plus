import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  downloadContentFromMessage,
  makeCacheableSignalKeyStore,
  normalizeMessageContent,
  Browsers,
  ALL_WA_PATCH_NAMES,
} from '@whiskeysockets/baileys';
import { addExifToWebp } from './sticker.js';
import { deserializeMediaPointer, extractViewOncePayload, extractQuotedViewOnce } from './store.js';
import {
  patchAudioStickerProto,
  captureAudioStickerFromMessage,
  lookupAudioSticker,
  lookupAudioStickerById,
  downloadAudioFromObj,
  buildAudioStickerAssets,
  convertBufferToOggOpus,
  relayAudioSticker,
} from './audio-sticker.js';
patchAudioStickerProto();

export function applyGroupMetadataUpdates(store, updates) {
  if (!Array.isArray(updates)) return false;
  let changed = false;
  for (const update of updates) {
    if (!update?.id || !update.subject) continue;
    store.upsertChat({ id: update.id, name: update.subject });
    changed = true;
  }
  return changed;
}

const silentLogger = pino({ level: 'silent' });
const MAX_MEDIA_CACHE_ITEMS = 25;

function getHistoryAnchor(store, jid, list) {
  const oldest = list[0];
  if (!oldest?.id) return null;
  const raw = store.getRawMessage(jid, oldest.id);
  const key = raw?.key || {
    remoteJid: jid,
    id: oldest.id,
    fromMe: !!oldest.fromMe,
    ...(oldest.participant ? { participant: oldest.participant } : {}),
  };
  return {
    key,
    timestamp: Math.floor((oldest.timestamp || Date.now()) / 1000),
  };
}

let cachedWaVersion = null;
async function getWaVersion() {
  if (cachedWaVersion) return cachedWaVersion;
  try {
    const { version } = await fetchLatestBaileysVersion();
    cachedWaVersion = version;
    return version;
  } catch {
    return [2, 3000, 1015901307];
  }
}

export class WhatsAppEngine {
  constructor(accountId, authRootDir, store, onEvent, groupTools = null) {
    this.accountId = accountId;
    this.authDir = path.join(authRootDir, accountId);
    this.store = store;
    this.onEvent = onEvent;
    this.groupTools = groupTools;

    this.sock = null;
    this.status = 'sleeping'; // sleeping | connecting | qr | connected | logged_out
    this.qr = null;
    this.qrDataUrl = null;
    this.user = null;
    this.reconnectTimer = null;
    this.manualDisconnect = false;
    this.mediaCache = new Map();
    this.mediaDiskDir = path.join(
      this.store?.dataDir || path.resolve(process.cwd(), 'data'),
      'media-cache',
      accountId
    );
    this.avatarCache = new Map(); // jid -> { url, ts }
    const baseDataDir = this.store?.dataDir || path.resolve(process.cwd(), 'data');
    this.viewOnceDir = path.join(baseDataDir, 'viewonce', accountId);
    this.viewOnceDebugPath = path.join(baseDataDir, 'viewonce-debug.jsonl');
    this.viewOnceInFlight = new Map();
    this.viewOnceStatus = new Map();
    this.groupUpdateSeen = new Map();
  }

  emit(type, payload = {}) {
    if (type === 'message' && payload.chat && !payload.chat.id?.endsWith('@newsletter')) {
      payload = { ...payload, chat: this.store.withPreview(payload.chat) };
    }
    if (this.onEvent) {
      this.onEvent({ type, accountId: this.accountId, ...payload });
    }
  }

  getState() {
    return {
      accountId: this.accountId,
      status: this.status,
      qr: this.qrDataUrl,
      user: this.user,
      totalUnread: this.store.getTotalUnread(),
    };
  }

  async connect() {
    if (this.sock && (this.status === 'connecting' || this.status === 'connected' || this.status === 'qr')) {
      return;
    }
    this.manualDisconnect = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    fs.mkdirSync(this.authDir, { recursive: true });
    this.status = 'connecting';
    this.qr = null;
    this.qrDataUrl = null;
    this.emit('state', { state: this.getState() });

    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    const version = await getWaVersion();

    const sock = makeWASocket({
      version,
      logger: silentLogger,
      printQRInTerminal: false,
      browser: Browsers.ubuntu('Chrome'),
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, silentLogger),
      },
      markOnlineOnConnect: false,
      syncFullHistory: !(this.store.messages?.size > 0),
      shouldSyncHistoryMessage: () => true,
      generateHighQualityLinkPreview: false,
      getMessage: async (key) => {
        if (!key?.remoteJid || !key?.id) return undefined;
        return this.store.getRawMessage(key.remoteJid, key.id)?.message || undefined;
      },
    });

    this.sock = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      if (this.sock !== sock) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.qr = qr;
        try {
          this.qrDataUrl = await QRCode.toDataURL(qr, { width: 260, margin: 1 });
        } catch {
          this.qrDataUrl = null;
        }
        this.status = 'qr';
        this.emit('state', { state: this.getState() });
      }

      if (connection === 'open') {
        this.status = 'connected';
        this.qr = null;
        this.qrDataUrl = null;
        this.user = sock.user
          ? {
              id: sock.user.id,
              name: sock.user.name || '',
              phone: sock.user.id.split(':')[0].split('@')[0],
            }
          : null;
        if (sock.user) {
          this.store.setOwnIdentity(sock.user.id, sock.user.lid, sock.user.name || '');
        }
        this.emit('state', { state: this.getState() });
        this.syncWaStickers().catch(() => {});
        this.syncGroupNames().catch(() => {});
        this.syncLidMappings().catch(() => {});
        if (this.store.contacts.size < 10) {
          this.resyncContacts().catch(() => {});
        }
        setTimeout(() => {
          this.prefetchRecentInBackground().catch(() => {});
        }, 2000);
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        this.sock = null;

        if (this.manualDisconnect) {
          this.status = 'sleeping';
          this.qr = null;
          this.qrDataUrl = null;
          this.emit('state', { state: this.getState() });
          return;
        }

        if (isLoggedOut) {
          this.status = 'logged_out';
          this.user = null;
          this.qr = null;
          this.qrDataUrl = null;
          this.wipeAuthDir();
          this.emit('state', { state: this.getState() });
          return;
        }

        this.status = 'connecting';
        this.emit('state', { state: this.getState() });
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          if (!this.manualDisconnect) {
            this.connect().catch(() => {});
          }
        }, 3000);
      }
    });

    sock.ev.on('messaging-history.set', ({ chats, contacts, messages, lidPnMappings, favoriteStickers, recentStickers }) => {
      const touchedJids = new Set();
      if (Array.isArray(lidPnMappings)) {
        for (const m of lidPnMappings) {
          if (m?.lid && m?.pn) this.store.mapLidToPn(m.lid, m.pn);
        }
      }
      if (Array.isArray(favoriteStickers)) {
        for (const st of favoriteStickers) {
          this.store.upsertWaSticker({ ...st, isFavorite: true, source: 'favorite' });
        }
      }
      if (Array.isArray(recentStickers)) {
        for (const st of recentStickers) {
          this.store.upsertWaSticker({ ...st, isFavorite: false, source: 'recent' });
        }
      }
      if (Array.isArray(contacts)) {
        for (const c of contacts) this.store.upsertContact(c);
      }
      if (Array.isArray(chats)) {
        for (const ch of chats) this.store.upsertChat(ch);
      }
      if (Array.isArray(messages)) {
        for (const m of messages) {
          if (m?.key?.remoteJid) touchedJids.add(m.key.remoteJid);
          this.store.addMessage(m, { incrementUnread: false });
          this.handleIncomingViewOnce(m, false);
        }
      }
      this.emit('chats_sync', {
        chats: this.store.getChats(),
        totalUnread: this.store.getTotalUnread(),
        touchedJids: Array.from(touchedJids),
      });
      this.syncGroupNames().catch(() => {});
      this.syncLidMappings().catch(() => {});
      this.store.scanMessagesForStickers();
    });

    // Sync favorite/saved stickers from WhatsApp App State (stickerAction)
    sock.ev.on('stickers.sync', (items) => {
      if (!Array.isArray(items)) return;
      let changed = false;
      for (const st of items) {
        if (this.store.upsertWaSticker({ ...st, source: st.isFavorite ? 'favorite' : 'wa' })) {
          changed = true;
        }
      }
      if (changed) {
        this.emit('wa_stickers_sync', { stickers: this.store.getWaStickers() });
      }
    });

    // Baileys v7 native LID <-> PN mapping updates (handles array, single pair, or map)
    sock.ev.on('lid-mapping.update', (mapping) => {
      if (!mapping) return;
      if (Array.isArray(mapping)) {
        for (const item of mapping) {
          if (item?.lid && item?.pn) this.store.mapLidToPn(item.lid, item.pn);
        }
      } else if (typeof mapping === 'object') {
        if (mapping.lid && mapping.pn) {
          this.store.mapLidToPn(mapping.lid, mapping.pn);
        } else {
          for (const [k, v] of Object.entries(mapping)) {
            if (typeof v === 'string') {
              if (k.endsWith('@lid')) this.store.mapLidToPn(k, v);
              else if (v.endsWith('@lid')) this.store.mapLidToPn(v, k);
            }
          }
        }
      }
      this.emit('chats_sync', { chats: this.store.getChats(), totalUnread: this.store.getTotalUnread() });
    });

    sock.ev.on('chats.upsert', (chats) => {
      for (const ch of chats) this.store.upsertChat(ch);
      this.emit('chats_sync', { chats: this.store.getChats(), totalUnread: this.store.getTotalUnread() });
    });

    sock.ev.on('chats.update', (updates) => {
      for (const u of updates) {
        if (u?.id && u.unreadCount === 0) {
          this.store.markChatRead(u.id);
        }
        this.store.upsertChat(u);
      }
      this.emit('chats_sync', { chats: this.store.getChats(), totalUnread: this.store.getTotalUnread() });
    });

    sock.ev.on('message-receipt.update', (updates) => {
      let changed = false;
      for (const u of updates) {
        const jid = u?.key?.remoteJid;
        if (!jid) continue;
        if (jid === 'status@broadcast') {
          const tsSec = Number(u?.receipt?.readTimestamp || u?.receipt?.playedTimestamp || 0);
          if (tsSec > 0 && u?.key?.id) {
            const viewerJid = u?.receipt?.userJid || u?.key?.participant;
            const updated = this.store.recordStatusView(u.key.id, viewerJid, tsSec * 1000);
            if (updated) this.emit('status_update', { status: updated });
          }
          continue;
        }
        // If read on another linked device (Android / WhatsApp Web), clear unread locally
        if (u?.receipt?.readTimestamp || u?.receipt?.playedTimestamp) {
          if (!u.key.fromMe) {
            this.store.markChatRead(jid);
            changed = true;
          }
        }
      }
      if (changed) {
        this.emit('chats_sync', { chats: this.store.getChats(), totalUnread: this.store.getTotalUnread() });
      }
    });

    sock.ev.on('messages.reaction', (reactions) => {
      for (const item of reactions || []) {
        const key = item?.key;
        const reaction = item?.reaction;
        if (key?.remoteJid !== 'status@broadcast' || !key?.id) continue;
        const liker = reaction?.key?.participantAlt || reaction?.key?.participant || reaction?.key?.remoteJid;
        const updated = this.store.recordStatusLike(key.id, liker, reaction?.text || '');
        if (updated) this.emit('status_update', { status: updated });
      }
    });

    sock.ev.on('contacts.upsert', (contacts) => {
      for (const c of contacts) this.store.upsertContact(c);
      this.emit('chats_sync', { chats: this.store.getChats(), totalUnread: this.store.getTotalUnread() });
    });

    sock.ev.on('contacts.update', (contacts) => {
      for (const c of contacts) this.store.upsertContact(c);
      this.emit('chats_sync', { chats: this.store.getChats(), totalUnread: this.store.getTotalUnread() });
    });

    sock.ev.on('groups.upsert', (groups) => {
      for (const g of groups) {
        if (g?.id && g?.subject) this.store.upsertChat({ id: g.id, name: g.subject });
      }
      this.emit('chats_sync', { chats: this.store.getChats(), totalUnread: this.store.getTotalUnread() });
    });



    sock.ev.on('messages.upsert', ({ messages, type }) => {
      const isRealtime = type === 'notify';
      for (const m of messages) {
        captureAudioStickerFromMessage(m.message, m.key?.id);
        const jid = m.key?.remoteJid;
        const res = this.store.addMessage(m, {
          incrementUnread: isRealtime,
          captureDeleted: this.groupTools?.enabled('antidelete', jid) || false,
          captureEdited: this.groupTools?.enabled('antiedit', jid) || false,
        });
        this.handleIncomingViewOnce(m, isRealtime);

        if (!res) continue;
        if (res.kind === 'message') {
          this.emit('message', {
            message: this.store.enrichMessage(res.message),
            chat: res.chat,
            isRealtime,
            totalUnread: this.store.getTotalUnread(),
          });
          if (
            res.message.hasMedia &&
            !res.message.viewOnce &&
            ['sticker', 'image', 'video', 'audio'].includes(res.message.type)
          ) {
            this.enqueueMediaPrefetch(res.message.jid, res.message.id);
          }
        } else if (res.kind === 'status') {
          this.emit('status_update', { status: res.status });
        } else if (res.kind === 'update') {
          this.emit('message_update', { message: res.message });
        }
      }
    });

    sock.ev.on('messages.update', (updates) => {
      for (const item of updates || []) {
        const jid = item.key?.remoteJid;
        const msgId = item.key?.id;
        const content = item.update?.message?.editedMessage?.message;
        if (!jid || !msgId || !content) continue;
        const captureEdited = this.groupTools?.enabled('antiedit', jid) || false;
        const updated = this.store.applyMessageContent(
          jid, msgId, content, captureEdited
        );
        if (updated) {
          this.emit('message_update', {
            message: this.store.enrichMessage(updated),
          });
        }
      }
    });
    sock.ev.on('group-participants.update', ({ id, author, participants, action }) => {
      if (!id || !Array.isArray(participants) || !participants.length) return;
      const resolveP = (p) => {
        if (!p) return null;
        if (typeof p === 'object') {
          if (p.lid && p.phoneNumber) this.store.mapLidToPn(p.lid, p.phoneNumber);
          const target = p.phoneNumber || p.id || p.lid;
          return target ? (this.store.isOwnJid(target) ? 'Anda' : this.store.resolveName(target)) : null;
        }
        return this.store.isOwnJid(p) ? 'Anda' : this.store.resolveName(p);
      };

      const actorName = author ? resolveP(author) : null;
      const names = participants.map(resolveP).filter(Boolean);
      const listStr = names.join(', ') || 'Anggota';

      let text = null;
      if (action === 'add') {
        text = actorName && actorName !== listStr
          ? `${actorName} menambahkan ${listStr}`
          : `${listStr} bergabung ke grup`;
      } else if (action === 'remove') {
        const isSelfLeave = author && participants.length === 1 && resolveP(participants[0]) === actorName;
        text = isSelfLeave
          ? `${listStr} keluar dari grup`
          : (actorName ? `${actorName} mengeluarkan ${listStr}` : `${listStr} dikeluarkan dari grup`);
      } else if (action === 'leave') {
        text = `${listStr} keluar dari grup`;
      } else if (action === 'promote') {
        text = actorName ? `${actorName} menjadikan ${listStr} admin grup` : `${listStr} sekarang menjadi admin grup`;
      } else if (action === 'demote') {
        text = actorName ? `${actorName} mencabut status admin ${listStr}` : `${listStr} bukan lagi admin grup`;
      }

      if (text) {
        const res = this.store.addSystemMessage(id, text);
        if (res?.kind === 'message') {
          this.emit('message', {
            message: res.message,
            chat: res.chat,
            isRealtime: true,
            totalUnread: this.store.getTotalUnread(),
          });
        }
      }
      this.emit('chats_sync', {
        chats: this.store.getChats(),
        totalUnread: this.store.getTotalUnread(),
      });
    });

    sock.ev.on('groups.update', (updates) => {
      if (this.sock !== sock) return;
      if (applyGroupMetadataUpdates(this.store, updates)) {
        this.emit('chats_sync', {
          chats: this.store.getChats(),
          totalUnread: this.store.getTotalUnread(),
        });
      }
    });

    sock.ev.on('presence.update', ({ id, presences }) => {
      if (!id || !presences) return;
      const entries = Object.entries(presences).map(([participant, info]) => ({
        participant,
        lastKnownPresence: info?.lastKnownPresence || 'unavailable',
      }));
      this.emit('presence', { jid: id, presences: entries });
    });

  }

  async resyncContacts() {
    if (!this.sock || this.status !== 'connected') return;
    if (typeof this.sock.resyncAppState !== 'function') return;
    try {
      await this.sock.resyncAppState(ALL_WA_PATCH_NAMES, true);
      this.emit('chats_sync', { chats: this.store.getChats(), totalUnread: this.store.getTotalUnread() });
    } catch {}
  }

  async syncGroupNames() {
    if (!this.sock || this.status !== 'connected') return;
    try {
      const groups = await this.sock.groupFetchAllParticipating();
      if (groups && typeof groups === 'object') {
        for (const g of Object.values(groups)) {
          if (g?.id && g?.subject) {
            this.store.upsertChat({ id: g.id, name: g.subject });
            if (g.isCommunity || g.isCommunityAnnounce || g.linkedParent) {
              this.store.upsertCommunity(g);
            }
          }
          // Harvest LID <-> Phone Number mappings from all group participants (Baileys v7)
          if (Array.isArray(g?.participants)) {
            for (const p of g.participants) {
              if (!p) continue;
              if (p.id?.endsWith('@lid') && p.phoneNumber) {
                this.store.mapLidToPn(p.id, p.phoneNumber);
              } else if (p.lid?.endsWith('@lid') && (p.phoneNumber || p.id?.endsWith('@s.whatsapp.net'))) {
                this.store.mapLidToPn(p.lid, p.phoneNumber || p.id);
              }
            }
          }
        }
        this.emit('chats_sync', { chats: this.store.getChats(), totalUnread: this.store.getTotalUnread() });
      }
    } catch {}
  }

  async syncAllData({ fetchHistory = true } = {}) {
    const sock = this.requireSocket();

    if (typeof sock.resyncAppState === 'function') {
      try {
        if (sock.authState?.keys?.set) {
          const resetMap = {};
          for (const name of ALL_WA_PATCH_NAMES) resetMap[name] = null;
          await sock.authState.keys.set({ 'app-state-sync-version': resetMap });
        }
        await sock.resyncAppState(ALL_WA_PATCH_NAMES, true);
      } catch {}
    }

    await this.syncGroupNames();
    await this.syncLidMappings();

    let historyRequested = 0;
    let historyFailed = 0;
    if (fetchHistory && typeof sock.fetchMessageHistory === 'function') {
      const recentChats = this.store.getChats().slice(0, 50);
      for (const ch of recentChats) {
        const list = this.store.messages.get(ch.id) || [];
        if (list.length >= 30 || list.length === 0) continue;
        const anchor = getHistoryAnchor(this.store, ch.id, list);
        if (!anchor) continue;
        try {
          await sock.fetchMessageHistory(30, anchor.key, anchor.timestamp);
          historyRequested++;
          await new Promise((resolve) => setTimeout(resolve, 200));
        } catch {
          historyFailed++;
        }
      }
    }

    this.store.scanMessagesForStickers();
    await Promise.allSettled([
      this.getMyProfile(),
      this.getPrivacySettings(),
    ]);

    this.store.saveNow();
    const chats = this.store.getChats();
    const stickers = this.store.getWaStickers();
    this.emit('chats_sync', { chats, totalUnread: this.store.getTotalUnread() });
    this.emit('wa_stickers_sync', { stickers });

    let totalMessages = 0;
    for (const list of this.store.messages.values()) totalMessages += list.length;

    return {
      ok: true,
      chats: chats.length,
      archivedChats: chats.filter((chat) => chat.archived).length,
      groups: chats.filter((chat) => chat.isGroup || chat.id.endsWith('@g.us')).length,
      contacts: this.store.contacts.size,
      communities: this.store.communities.size,
      channels: this.store.channels.size,
      statuses: this.store.getStatuses().length,
      waStickers: stickers.length,
      favoriteStickers: stickers.filter((sticker) => sticker.isFavorite).length,
      lidMappings: this.store.lidToPn.size,
      totalMessages,
      historyRequested,
      historyFailed,
    };
  }

  async syncWaStickers() {
    this.store.scanMessagesForStickers();
    if (this.sock && this.status === 'connected' && typeof this.sock.resyncAppState === 'function') {
      try {
        if (this.sock.authState?.keys?.set) {
          await this.sock.authState.keys.set({
            'app-state-sync-version': {
              regular_high: null,
              regular_low: null,
            },
          });
        }
        await this.sock.resyncAppState(['regular_high', 'regular_low'], true);
      } catch {}
    }
    const stickers = this.store.getWaStickers();
    this.emit('wa_stickers_sync', { stickers });
    return stickers;
  }

  getWaStickerCachePath(id) {
    const dir = path.join(this.store.dataDir, 'wa-stickers-cache');
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `${String(id).replace(/[^a-zA-Z0-9_-]/g, '')}.webp`);
  }

  async removeWaSticker(id) {
    const rec = this.store.getWaStickerRaw(id);
    if (!rec) throw new Error('Stiker tidak ditemukan.');
    let synced = false;
    if (rec.isFavorite && rec.fileSha256) {
      const sock = this.requireSocket();
      const bytes = (value) => (value ? Buffer.from(value, 'base64') : undefined);
      await sock.appPatch({
        syncAction: {
          stickerAction: {
            url: rec.url || undefined,
            directPath: rec.directPath || undefined,
            mediaKey: bytes(rec.mediaKey),
            fileEncSha256: bytes(rec.fileEncSha256),
            mimetype: rec.mimetype,
            isFavorite: false,
            isLottie: !!rec.isLottie,
          },
          timestamp: Date.now(),
        },
        index: ['favoriteSticker', rec.fileSha256],
        type: 'regular_low',
        apiVersion: 7,
        operation: 0,
      });
      synced = true;
    }
    this.store.removeWaSticker(id);
    try { fs.unlinkSync(this.getWaStickerCachePath(id)); } catch {}
    this.emit('wa_stickers_sync', { stickers: this.store.getWaStickers() });
    return { synced };
  }

  async unfollowChannel(jid) {
    if (!String(jid || '').endsWith('@newsletter')) {
      throw new Error('ID saluran tidak valid.');
    }
    const sock = this.requireSocket();
    await sock.newsletterUnfollow(jid);
    this.store.removeChannel(jid);
  }

  async downloadWaSticker(id) {
    const raw = this.store.getWaStickerRaw(id);
    if (!raw) throw new Error('Stiker tidak ditemukan.');
    const cacheFile = this.getWaStickerCachePath(id);
    if (fs.existsSync(cacheFile)) {
      return { buffer: fs.readFileSync(cacheFile), mimetype: raw.mimetype || 'image/webp' };
    }
    const basePtr = {
      mediaKey: raw.mediaKey ? Buffer.from(raw.mediaKey, 'base64') : undefined,
      fileSha256: raw.fileSha256 ? Buffer.from(raw.fileSha256, 'base64') : undefined,
      fileEncSha256: raw.fileEncSha256 ? Buffer.from(raw.fileEncSha256, 'base64') : undefined,
      mimetype: raw.mimetype || 'image/webp',
    };
    const sources = [];
    if (raw.url) sources.push({ ...basePtr, url: raw.url });
    if (raw.directPath) sources.push({ ...basePtr, directPath: raw.directPath });
    let buffer = null;
    let lastError = null;
    for (const source of sources) {
      try {
        const stream = await downloadContentFromMessage(source, 'sticker');
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        const candidate = Buffer.concat(chunks);
        if (candidate.length) {
          buffer = candidate;
          break;
        }
      } catch (error) {
        lastError = error;
      }
    }
    // Tautan server sudah mati: pakai stiker yang sama dari obrolan bila ada.
    if (!buffer?.length && raw.fileSha256) {
      search: for (const [jid, list] of this.store.messages) {
        for (const m of list) {
          if (m.type !== 'sticker' || m.mediaPtr?.fileSha256 !== raw.fileSha256) continue;
          try {
            buffer = (await this.downloadMedia(jid, m.id)).buffer;
            break search;
          } catch {}
        }
      }
    }
    if (!buffer?.length) throw lastError || new Error('Gagal mengunduh stiker dari server WhatsApp.');
    try { fs.writeFileSync(cacheFile, buffer); } catch {}
    return { buffer, mimetype: raw.mimetype || 'image/webp' };
  }
  async refreshWaStickerAudioPointer(audioObj, stickerRaw) {
    if (!this.sock || typeof this.sock.updateMediaMessage !== 'function') return null;
    const sha = audioObj?.fileSha256
      ? Buffer.isBuffer(audioObj.fileSha256)
        ? audioObj.fileSha256.toString('base64')
        : String(audioObj.fileSha256)
      : null;
    const targets = [];
    for (const [jid, messages] of this.store.messages.entries()) {
      for (const message of messages) {
        if (message.type !== 'sticker' || !message.audioPtr) continue;
        const matches = (sha && message.audioPtr.fileSha256 === sha) ||
          (audioObj.directPath && message.audioPtr.directPath === audioObj.directPath);
        if (matches) targets.push({ jid, message });
      }
    }
    targets.sort((a, b) => Number(a.message.fromMe) - Number(b.message.fromMe));
    const target = targets[0];
    if (!target) return null;
    const waMessage = {
      key: {
        remoteJid: target.jid,
        id: target.message.id,
        fromMe: !!target.message.fromMe,
        ...(target.message.participant ? { participant: target.message.participant } : {}),
      },
      message: { audioMessage: { ...audioObj } },
    };
    let timeoutId;
    try {
      await Promise.race([
        this.sock.updateMediaMessage(waMessage),
        new Promise((_, reject) => {
          timeoutId = setTimeout(() => reject(new Error('Permintaan pemulihan audio melewati batas waktu.')), 10000);
        }),
      ]);
    } finally {
      clearTimeout(timeoutId);
    }
    const refreshed = waMessage.message.audioMessage;
    if (!refreshed?.mediaKey || (!refreshed.url && !refreshed.directPath)) return null;
    const audio = await downloadAudioFromObj(refreshed);
    if (!audio?.length) return null;
    const toBase64 = (value) => value == null
      ? null
      : typeof value === 'string' ? value : Buffer.from(value).toString('base64');
    const pointer = {
      url: refreshed.url || null,
      directPath: refreshed.directPath || null,
      mediaKey: toBase64(refreshed.mediaKey),
      fileSha256: toBase64(refreshed.fileSha256),
      fileEncSha256: toBase64(refreshed.fileEncSha256),
      mimetype: refreshed.mimetype || 'audio/ogg; codecs=opus',
      seconds: Number(refreshed.seconds || 10) || 10,
    };
    target.message.audioPtr = pointer;
    target.message.hasAudio = true;
    this.store.upsertWaSticker({ ...stickerRaw, audioPtr: pointer, hasAudio: true });
    this.store.scheduleSave();
    return { audioObj: refreshed, audio };
  }

  async downloadWaStickerAudio(id) {
    const raw = this.store.getWaStickerRaw(id);
    if (!raw) throw new Error('Stiker tidak ditemukan.');
    const audioCandidates = [
      raw.audioPtr ? deserializeMediaPointer(raw.audioPtr) : null,
      raw.fileSha256 ? lookupAudioSticker(raw.fileSha256) : null,
    ].filter(Boolean);
    let audioObj = null;
    let audio = null;
    let lastError = null;
    for (const candidate of audioCandidates) {
      try {
        audio = await downloadAudioFromObj(candidate, { throwOnError: true });
        if (audio?.length) {
          audioObj = candidate;
          break;
        }
      } catch (error) {
        lastError = error;
      }
      try {
        const refreshed = await this.refreshWaStickerAudioPointer(candidate, raw);
        if (refreshed?.audio?.length) {
          audioObj = refreshed.audioObj;
          audio = refreshed.audio;
          break;
        }
      } catch (error) {
        lastError = error;
        if (/Failed to re-upload media \([23]\)/.test(error?.message || '')) {
          this.store.markWaStickerAudioUnavailable(id);
          this.emit('wa_stickers_sync', { stickers: this.store.getWaStickers() });
        }
      }
    }
    if (!audio && !audioCandidates.length) {
      try {
        const { buffer } = await this.downloadWaSticker(id);
        const sha = createHash('sha256').update(buffer).digest('base64');
        const fallback = lookupAudioSticker(sha);
        if (fallback) {
          audioObj = fallback;
          audio = await downloadAudioFromObj(fallback, { throwOnError: true });
        }
      } catch (error) {
        lastError = error;
      }
    }
    if (!audio?.length) {
      const detail = lastError?.message ? ` ${lastError.message}` : '';
      throw new Error(`Audio stiker gagal diunduh dari WhatsApp.${detail}`);
    }
    if (audio.subarray(0, 4).toString('ascii') === 'OggS') return audio;
    return convertBufferToOggOpus(audio, Math.min(Number(audioObj?.seconds) || 30, 30));
  }



  async sendWaSticker(jid, id, quotedMsgId = null) {
    const sock = this.requireSocket();
    const raw = this.store.getWaStickerRaw(id);
    const { buffer } = await this.downloadWaSticker(id);

    // Check if this WA sticker carries an audio track (from StickerAction.audio, chat audioPtr, or registry by sha256)
    const computedSha = createHash('sha256').update(buffer).digest('base64');
    const audioObj =
      (raw?.audioPtr ? deserializeMediaPointer(raw.audioPtr) : null) ||
      (raw?.fileSha256 ? lookupAudioSticker(raw.fileSha256) : null) ||
      lookupAudioSticker(computedSha);

    if (audioObj) {
      const oggBuf = await downloadAudioFromObj(audioObj);
      if (oggBuf && oggBuf.length) {
        const quoted = quotedMsgId ? this.store.getRawMessage(jid, quotedMsgId) : null;
        const { sentMsgId, prepared } = await relayAudioSticker(sock, jid, buffer, oggBuf, {
          seconds: raw?.audioPtr?.seconds || audioObj.seconds || 10,
          quoted,
          skipExif: true,
        });
        const synthetic = {
          key: { remoteJid: jid, fromMe: true, id: sentMsgId },
          messageTimestamp: Math.floor(Date.now() / 1000),
          message: { audioStickerMessage: { message: prepared } },
        };
        const res = this.store.addMessage(synthetic, { incrementUnread: false });
        if (res?.kind === 'message') {
          const enriched = this.store.enrichMessage(res.message);
          this.emit('message', {
            message: enriched,
            chat: res.chat,
            isRealtime: false,
            totalUnread: this.store.getTotalUnread(),
          });
          return enriched;
        }
        return { id: sentMsgId };
      }
    }

    return await this.sendMedia(jid, {
      kind: 'sticker',
      buffer,
      mimetype: 'image/webp',
      replyToId: quotedMsgId,
    });
  }

  async archiveChat(jid, archive = true) {
    const sock = this.requireSocket();
    const { messages } = this.store.getMessages(jid, 1);
    const last = messages[0] ? this.store.getRawMessage(jid, messages[0].id) : null;
    try {
      await sock.chatModify(
        {
          archive: !!archive,
          lastMessages: last ? [{ key: last.key, messageTimestamp: last.messageTimestamp }] : [],
        },
        jid
      );
    } catch {
      // Fallback to local archive state if WA rejects empty lastMessages
    }
    const chat = this.store.setChatArchived(jid, !!archive);
    this.emit('chats_sync', { chats: this.store.getChats(), totalUnread: this.store.getTotalUnread() });
    return chat;
  }

  async pinChat(jid, pin = true) {
    const sock = this.requireSocket();
    try {
      await sock.chatModify({ pin: !!pin }, jid);
    } catch {}
    const chat = this.store.setChatPinned(jid, !!pin);
    this.emit('chats_sync', { chats: this.store.getChats(), totalUnread: this.store.getTotalUnread() });
    return chat;
  }

  async setDisappearing(jid, seconds) {
    const sock = this.requireSocket();
    const value = Number(seconds) || 0;
    if (![0, 86400, 604800, 7776000].includes(value)) throw new Error('Durasi tidak valid.');
    if (jid.endsWith('@g.us')) await sock.groupToggleEphemeral(jid, value);
    else await sock.sendMessage(jid, { disappearingMessagesInChat: value || false });
    this.store.setChatEphemeral(jid, value);
  }

  async muteChat(jid, durationMs = null) {
    const sock = this.requireSocket();
    let muteUntil = 0;
    let waMute = null;
    if (durationMs === -1) {
      muteUntil = -1;
      waMute = -1;
    } else if (durationMs && Number(durationMs) > 0) {
      muteUntil = Date.now() + Number(durationMs);
      waMute = Number(durationMs);
    }
    try {
      await sock.chatModify({ mute: waMute }, jid);
    } catch {}
    const chat = this.store.setChatMuted(jid, muteUntil);
    this.emit('chats_sync', { chats: this.store.getChats(), totalUnread: this.store.getTotalUnread() });
    return chat;
  }

  async markChatUnread(jid, unread = true) {
    const sock = this.requireSocket();
    const { messages } = this.store.getMessages(jid, 1);
    const last = messages[0] ? this.store.getRawMessage(jid, messages[0].id) : null;
    try {
      await sock.chatModify(
        {
          markRead: !unread,
          lastMessages: last ? [{ key: last.key, messageTimestamp: last.messageTimestamp }] : [],
        },
        jid
      );
    } catch {}
    const chat = this.store.setChatUnread(jid, !!unread);
    this.emit('chats_sync', { chats: this.store.getChats(), totalUnread: this.store.getTotalUnread() });
    return chat;
  }

  async clearChat(jid) {
    const sock = this.requireSocket();
    const { messages } = this.store.getMessages(jid, 1);
    const last = messages[0] ? this.store.getRawMessage(jid, messages[0].id) : null;
    try {
      if (last) {
        await sock.chatModify(
          {
            clear: true,
            lastMessages: [{ key: last.key, messageTimestamp: last.messageTimestamp }],
          },
          jid
        );
      }
    } catch {}
    const chat = this.store.clearChatMessages(jid);
    this.emit('chats_sync', { chats: this.store.getChats(), totalUnread: this.store.getTotalUnread() });
    return chat;
  }

  async deleteChat(jid) {
    const sock = this.requireSocket();
    const { messages } = this.store.getMessages(jid, 1);
    const last = messages[0] ? this.store.getRawMessage(jid, messages[0].id) : null;
    try {
      if (last) {
        await sock.chatModify(
          {
            delete: true,
            lastMessages: [{ key: last.key, messageTimestamp: last.messageTimestamp }],
          },
          jid
        );
      }
    } catch {}
    this.store.deleteChat(jid);
    this.emit('chats_sync', { chats: this.store.getChats(), totalUnread: this.store.getTotalUnread() });
    return true;
  }

  getStatusJidList() {
    const set = new Set();
    if (this.sock?.user?.id) {
      const own = `${this.sock.user.id.split(':')[0].split('@')[0]}@s.whatsapp.net`;
      set.add(own);
    }
    for (const c of this.store.contacts.keys()) {
      if (c.endsWith('@s.whatsapp.net') && c !== '0@s.whatsapp.net' && c !== '13135550002@s.whatsapp.net') {
        set.add(c);
      }
    }
    for (const pn of this.store.lidToPn.values()) {
      if (pn.endsWith('@s.whatsapp.net')) set.add(pn);
    }
    for (const ch of this.store.chats.keys()) {
      if (ch.endsWith('@s.whatsapp.net') && ch !== '0@s.whatsapp.net' && ch !== '13135550002@s.whatsapp.net') {
        set.add(ch);
      }
    }
    return Array.from(set).slice(0, 500);
  }

  async postTextStatus(text, backgroundColor = '#144d37') {
    const sock = this.requireSocket();
    const statusJidList = this.getStatusJidList();
    const sent = await sock.sendMessage(
      'status@broadcast',
      { text: String(text).trim() },
      { backgroundColor, font: 1, statusJidList, broadcast: true }
    );
    if (sent) {
      this.store.addMessage(sent, { incrementUnread: false });
    }
    return { ok: true, recipients: statusJidList.length };
  }

  async postMediaStatus({ kind, buffer, mimetype, caption = '', ptt = true, backgroundColor = '#144d37' }) {
    const sock = this.requireSocket();
    const statusJidList = this.getStatusJidList();
    let content;
    const opts = { statusJidList, broadcast: true };

    if (kind === 'image') {
      content = { image: buffer, caption, mimetype: mimetype || 'image/jpeg' };
    } else if (kind === 'video') {
      content = { video: buffer, caption, mimetype: mimetype || 'video/mp4' };
    } else if (kind === 'audio') {
      // WhatsApp Voice Status requires OGG/Opus (max 300s / 5 min) + ptt: true + backgroundColor
      const oggBuf = await convertBufferToOggOpus(buffer, 300);
      content = { audio: oggBuf, mimetype: 'audio/ogg; codecs=opus', ptt: true };
      opts.backgroundColor = backgroundColor || '#144d37';
    } else {
      throw new Error('Status media hanya mendukung Foto, Video, atau Audio.');
    }

    const sent = await sock.sendMessage('status@broadcast', content, opts);
    if (sent) {
      this.store.addMessage(sent, { incrementUnread: false });
    }
    return { ok: true, recipients: statusJidList.length };
  }

  async postGroupStatus(jid, { kind = 'text', text = '', buffer, mimetype, caption = '' } = {}) {
    const sock = this.requireSocket();
    if (!String(jid || '').endsWith('@g.us')) {
      throw new Error('Status grup hanya bisa dikirim ke grup WhatsApp.');
    }

    let content;
    if (kind === 'text') {
      const value = String(text || '').trim();
      if (!value) throw new Error('Teks status grup wajib diisi.');
      content = { text: value };
    } else if (kind === 'image') {
      if (!buffer?.length) throw new Error('Foto status grup wajib dipilih.');
      content = { image: buffer, caption, mimetype: mimetype || 'image/jpeg' };
    } else if (kind === 'video') {
      if (!buffer?.length) throw new Error('Video status grup wajib dipilih.');
      content = { video: buffer, caption, mimetype: mimetype || 'video/mp4' };
    } else if (kind === 'audio') {
      if (!buffer?.length) throw new Error('Audio status grup wajib dipilih.');
      content = {
        audio: await convertBufferToOggOpus(buffer, 300),
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
      };
    } else {
      throw new Error('Status grup hanya mendukung teks, foto, video, atau audio.');
    }

    const sent = await sock.sendMessage(jid, content, { groupStatus: true });
    if (sent) this.store.addMessage(sent, { incrementUnread: false });
    return { ok: true, jid, message: sent || null };
  }
  async deleteStatus(msgId) {
    const sock = this.requireSocket();
    const raw = this.store.getRawMessage('status@broadcast', msgId);
    const ownJid = sock.user?.id ? `${sock.user.id.split(':')[0].split('@')[0]}@s.whatsapp.net` : undefined;
    const key = raw?.key || {
      remoteJid: 'status@broadcast',
      id: msgId,
      fromMe: true,
      participant: ownJid,
    };
    await sock.sendMessage(
      'status@broadcast',
      { delete: key },
      { statusJidList: this.getStatusJidList(), broadcast: true }
    );
    this.store.removeStatus(msgId);
    return { ok: true };
  }

  async likeStatus(msgId, participant, emoji = '💚') {
    const sock = this.requireSocket();
    const raw = this.store.getRawMessage('status@broadcast', msgId);
    const meta = (this.store.statuses || []).find((s) => s.id === msgId);
    const baseKey = raw?.key || meta?.rawKey || null;
    const rawParticipant = baseKey?.participant || meta?.participant || participant;
    const targetPn = rawParticipant?.endsWith('@lid')
      ? (this.store.lidToPn.get(rawParticipant) || rawParticipant)
      : rawParticipant;

    const key = {
      remoteJid: 'status@broadcast',
      id: baseKey?.id || msgId,
      fromMe: !!baseKey?.fromMe,
      participant: baseKey?.participant || targetPn || rawParticipant,
    };

    try {
      await sock.readMessages([key]);
    } catch {}

    const ownPn = this.getOwnJid();
    const statusJidList = Array.from(new Set([targetPn || key.participant, ownPn].filter(Boolean)));

    await sock.sendMessage(
      'status@broadcast',
      {
        react: {
          text: emoji || '💚',
          key,
        },
      },
      { statusJidList }
    );
    return { ok: true, statusJidList, key };
  }

  async repostStatus(msgId) {
    const meta = (this.store.statuses || []).find((s) => s.id === msgId);
    if (!meta) throw new Error('Status tidak ditemukan.');
    if (meta.hasMedia) {
      const item = await this.downloadMedia('status@broadcast', msgId);
      return await this.postMediaStatus({
        kind: meta.type === 'video' ? 'video' : meta.type === 'audio' ? 'audio' : 'image',
        buffer: item.buffer,
        mimetype: item.mimetype,
        caption: meta.caption || '',
        ptt: meta.type === 'audio',
      });
    }
    return await this.postTextStatus(meta.text || '', '#144d37');
  }

  async syncLidMappings() {
    const lidStore = this.sock?.signalRepository?.lidMapping;
    if (!lidStore) return;
    const missingLids = [];
    for (const chat of this.store.chats.values()) {
      if (chat.id?.endsWith('@lid') && !this.store.lidToPn.has(chat.id)) {
        missingLids.push(chat.id);
      }
    }
    if (!missingLids.length) return;
    let updated = false;
    try {
      if (typeof lidStore.getPNsForLIDs === 'function') {
        const pairs = await lidStore.getPNsForLIDs(missingLids);
        if (Array.isArray(pairs)) {
          for (const item of pairs) {
            if (item?.lid && item?.pn) {
              this.store.mapLidToPn(item.lid, item.pn);
              updated = true;
            }
          }
        }
      } else if (typeof lidStore.getPNForLID === 'function') {
        for (const lid of missingLids) {
          const pn = await lidStore.getPNForLID(lid);
          if (pn) {
            this.store.mapLidToPn(lid, pn);
            updated = true;
          }
        }
      }
    } catch {}
    if (updated) {
      this.emit('chats_sync', { chats: this.store.getChats(), totalUnread: this.store.getTotalUnread() });
    }
  }

  getParticipatingGroupsCached() {
    const c = this.groupsCache;
    if (c && c.sock === this.sock && Date.now() - c.ts < 120000) return c.promise;
    const promise = this.sock.groupFetchAllParticipating();
    this.groupsCache = { sock: this.sock, ts: Date.now(), promise };
    promise.catch(() => { this.groupsCache = null; });
    return promise;
  }

  async getAvatarUrl(jid, full = false) {
    if (!jid || !this.sock || this.status !== 'connected') return null;
    const cacheKey = full ? `${jid}#full` : jid;
    const cached = this.avatarCache.get(cacheKey);
    const ttl = cached?.url ? 15 * 60 * 1000 : 20 * 1000;
    if (cached && Date.now() - cached.ts < ttl) return cached.url;

    const targets = [jid];
    if (jid.endsWith('@lid')) {
      let pnJid = this.store.lidToPn?.get(jid) || null;
      if (!pnJid) {
        try {
          pnJid = await this.sock.signalRepository?.lidMapping?.getPNForLID?.(jid);
        } catch {}
      }
      if (pnJid) {
        const normalized = String(pnJid).includes('@')
          ? String(pnJid)
          : `${String(pnJid).split(':')[0]}@s.whatsapp.net`;
        if (!targets.includes(normalized)) targets.unshift(normalized);
      }
    }

    let url = null;
    for (const target of targets) {
      for (const type of full ? ['image', 'preview'] : ['preview', 'image']) {
        try {
          url = await this.sock.profilePictureUrl(target, type, 10000);
        } catch {
          url = null;
        }
        if (url) break;
      }
      if (url) break;
    }

    this.avatarCache.set(cacheKey, { url, ts: Date.now() });
    if (this.avatarCache.size > 250) {
      const oldest = this.avatarCache.keys().next().value;
      if (oldest) this.avatarCache.delete(oldest);
    }
    return url;
  }

  async fetchOlderHistory(jid, count = 50) {
    const sock = this.requireSocket();
    if (typeof sock.fetchMessageHistory !== 'function') {
      throw new Error('Fungsi tarik riwayat lama tidak tersedia di sesi ini.');
    }
    const list = this.store.messages.get(jid) || [];
    const anchor = getHistoryAnchor(this.store, jid, list);
    if (!anchor) {
      throw new Error('Belum ada pesan acuan di chat ini. Kirim atau terima pesan baru, lalu coba lagi.');
    }
    await sock.fetchMessageHistory(
      Math.min(100, Math.max(10, Number(count) || 50)),
      anchor.key,
      anchor.timestamp
    );
    return { ok: true };
  }

  disconnect() {
    this.manualDisconnect = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sock) {
      try {
        this.sock.end(new Error('Manual sleep disconnect'));
      } catch {}
      this.sock = null;
    }
    this.status = 'sleeping';
    this.qr = null;
    this.qrDataUrl = null;
    this.mediaCache.clear();
    this.emit('state', { state: this.getState() });
  }

  wipeAuthDir() {
    if (fs.existsSync(this.authDir)) {
      try {
        fs.rmSync(this.authDir, { recursive: true, force: true });
      } catch {}
    }
  }

  async logout() {
    this.manualDisconnect = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sock) {
      try {
        await this.sock.logout();
      } catch {}
      try {
        this.sock.end(new Error('Logout'));
      } catch {}
      this.sock = null;
    }
    this.wipeAuthDir();
    this.wipeViewOnceDir();
    this.store.clearDisk();
    this.mediaCache.clear();
    this.user = null;
    this.qr = null;
    this.qrDataUrl = null;
    this.status = 'logged_out';
    this.emit('state', { state: this.getState() });
  }

  requireSocket() {
    if (!this.sock || this.status !== 'connected') {
      throw new Error('Akun WhatsApp belum terhubung.');
    }
    return this.sock;
  }
  async requestPairingCode(phoneNumber) {
    const cleaned = String(phoneNumber || '').replace(/[^0-9]/g, '');
    if (cleaned.length < 8) {
      throw new Error('Nomor HP tidak valid. Gunakan format kode negara, misal 628123456789.');
    }
    if (!this.sock) {
      await this.connect();
      await new Promise((r) => setTimeout(r, 1200));
    }
    if (!this.sock) throw new Error('Socket belum siap, coba beberapa detik lagi.');
    if (this.sock.authState?.creds?.registered) {
      throw new Error('Akun ini sudah login.');
    }
    const code = await this.sock.requestPairingCode(cleaned);
    return code;
  }

  buildSendOptions(jid, replyToId) {
    const options = { ...(this.buildQuotedOption(jid, replyToId) || {}) };
    const seconds = this.store.chats.get(jid)?.ephemeral;
    if (seconds) options.ephemeralExpiration = seconds;
    return options;
  }

  buildQuotedOption(jid, replyToId) {
    if (!replyToId) return undefined;
    const raw = this.store.getRawMessage(jid, replyToId);
    return raw ? { quoted: raw } : undefined;
  }

  async sendText(jid, text, replyToId = null, mentions = []) {
    const sock = this.requireSocket();
    const opts = this.buildSendOptions(jid, replyToId);
    const content = { text: String(text) };
    if (mentions.length) content.mentions = mentions;
    const sent = await sock.sendMessage(jid, content, opts);
    if (sent) {
      const res = this.store.addMessage(sent, { incrementUnread: false });
      if (res?.kind === 'message') {
        this.emit('message', {
          message: this.store.enrichMessage(res.message),
          chat: res.chat,
          isRealtime: false,
          totalUnread: this.store.getTotalUnread(),
        });
        return this.store.enrichMessage(res.message);
      }
    }
    return null;
  }

  async sendMedia(jid, { kind, buffer, mimetype, fileName, caption = '', ptt = false, replyToId = null, mentions = [] }) {
    const sock = this.requireSocket();
    const opts = this.buildSendOptions(jid, replyToId);
    let content;
    if (kind === 'image') {
      content = { image: buffer, caption, mimetype: mimetype || 'image/jpeg' };
    } else if (kind === 'video') {
      content = { video: buffer, caption, mimetype: mimetype || 'video/mp4' };
    } else if (kind === 'audio') {
      content = { audio: buffer, mimetype: mimetype || 'audio/ogg; codecs=opus', ptt: !!ptt };
    } else if (kind === 'sticker') {
      content = { sticker: buffer };
    } else {
      content = {
        document: buffer,
        mimetype: mimetype || 'application/octet-stream',
        fileName: fileName || 'file',
        caption,
      };
    }
    if (mentions.length && caption) content.mentions = mentions;
    const sent = await sock.sendMessage(jid, content, opts);
    if (sent) {
      const res = this.store.addMessage(sent, { incrementUnread: false });
      if (res?.kind === 'message') {
        this.emit('message', {
          message: this.store.enrichMessage(res.message),
          chat: res.chat,
          isRealtime: false,
          totalUnread: this.store.getTotalUnread(),
        });
        return this.store.enrichMessage(res.message);
      }
    }
    return null;
  }

  async sendSticker(jid, webpBuffer, { packname = 'WA Lite', author = 'WA Lite', replyToId = null } = {}) {
    const sock = this.requireSocket();
    const withExif = addExifToWebp(webpBuffer, { packname, author });
    const opts = this.buildSendOptions(jid, replyToId);
    const sent = await sock.sendMessage(jid, { sticker: withExif }, opts);
    if (sent) {
      const res = this.store.addMessage(sent, { incrementUnread: false });
      if (res?.kind === 'message') {
        this.emit('message', {
          message: res.message,
          chat: res.chat,
          isRealtime: false,
          totalUnread: this.store.getTotalUnread(),
        });
        return { message: res.message, buffer: withExif };
      }
    }
    return { message: null, buffer: withExif };
  }

  async sendAudioSticker(jid, { videoBuffer = null, imageBuffer = null, audioBuffer = null, packname = 'WA Lite', author = 'WA Lite', seconds = 10, replyToId = null } = {}) {
    const sock = this.requireSocket();
    const { webpBuf, oggBuf } = await buildAudioStickerAssets({ videoBuffer, imageBuffer, audioBuffer });
    const quoted = replyToId ? this.store.getRawMessage(jid, replyToId) : null;
    const { sentMsgId, prepared } = await relayAudioSticker(sock, jid, webpBuf, oggBuf, {
      packname,
      author,
      seconds,
      quoted,
    });
    const synthetic = {
      key: { remoteJid: jid, fromMe: true, id: sentMsgId },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { audioStickerMessage: { message: prepared } },
    };
    const res = this.store.addMessage(synthetic, { incrementUnread: false });
    if (res?.kind === 'message') {
      this.emit('message', {
        message: this.store.enrichMessage(res.message),
        chat: res.chat,
        isRealtime: false,
        totalUnread: this.store.getTotalUnread(),
      });
    }
    return { sentMsgId };
  }

  async sendSavedAudioSticker(jid, webpBuf, oggBuf, { packname = 'WA Lite', author = 'WA Lite', seconds = 10, replyToId = null, skipExif = true } = {}) {
    const sock = this.requireSocket();
    const quoted = replyToId ? this.store.getRawMessage(jid, replyToId) : null;
    const { sentMsgId, prepared } = await relayAudioSticker(sock, jid, webpBuf, oggBuf, {
      packname,
      author,
      seconds,
      quoted,
      skipExif,
    });
    const synthetic = {
      key: { remoteJid: jid, fromMe: true, id: sentMsgId },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { audioStickerMessage: { message: prepared } },
    };
    const res = this.store.addMessage(synthetic, { incrementUnread: false });
    if (res?.kind === 'message') {
      const enriched = this.store.enrichMessage(res.message);
      this.emit('message', {
        message: enriched,
        chat: res.chat,
        isRealtime: false,
        totalUnread: this.store.getTotalUnread(),
      });
      return { message: enriched, sentMsgId };
    }
    return { message: null, sentMsgId };
  }

  async downloadStickerAudio(jid, msgId) {
    this.requireSocket();
    const raw = this.store.getRawMessage(jid, msgId);
    const list = this.store.messages.get(jid) || [];
    const meta = list.find((m) => m.id === msgId);

    const m = raw?.message || {};
    const stk = m.stickerMessage || m.audioStickerMessage?.message?.stickerMessage || m.ephemeralMessage?.message?.stickerMessage;
    let audioObj =
      stk?.audioMessage ||
      (meta?.audioPtr ? deserializeMediaPointer(meta.audioPtr) : null) ||
      lookupAudioStickerById(msgId) ||
      (stk ? lookupAudioSticker(stk) : null) ||
      (meta?.mediaPtr?.fileSha256 ? lookupAudioSticker(meta.mediaPtr.fileSha256) : null);

    if (!audioObj) throw new Error('Audio tidak ditemukan di stiker ini.');
    const buf = await downloadAudioFromObj(audioObj);
    if (!buf) throw new Error('Gagal mengunduh audio dari stiker ini.');
    return { buffer: buf, mimetype: audioObj.mimetype || 'audio/ogg; codecs=opus' };
  }

  async sendReaction(jid, msgId, emoji) {
    const sock = this.requireSocket();
    const raw = this.store.getRawMessage(jid, msgId);
    const key = raw?.key || { remoteJid: jid, id: msgId, fromMe: false };
    await sock.sendMessage(jid, { react: { text: emoji || '', key } });
    const updated = this.store.applyReaction(jid, msgId, 'me', emoji || '');
    if (updated) this.emit('message_update', { message: updated });
    return updated;
  }

  async editMessage(jid, msgId, newText, mentions = []) {
    const sock = this.requireSocket();
    const raw = this.store.getRawMessage(jid, msgId);
    const key = raw?.key || { remoteJid: jid, id: msgId, fromMe: true };
    await sock.sendMessage(jid, {
      text: String(newText),
      edit: key,
      ...(mentions.length ? { mentions } : {}),
    });
    const updated = this.store.applyEdit(jid, msgId, String(newText));
    if (updated) this.emit('message_update', { message: updated });
    return updated;
  }

  async deleteMessage(jid, msgId) {
    const sock = this.requireSocket();
    const raw = this.store.getRawMessage(jid, msgId);
    const key = raw?.key || { remoteJid: jid, id: msgId, fromMe: true };
    await sock.sendMessage(jid, { delete: key });
    const updated = this.store.markDeleted(jid, msgId);
    if (updated) this.emit('message_update', { message: updated });
    return updated;
  }

  async forwardMessage(fromJid, msgId, toJid) {
    const sock = this.requireSocket();
    const raw = this.store.getRawMessage(fromJid, msgId);
    if (!raw) throw new Error('Pesan asli tidak tersedia di cache untuk diteruskan.');
    // Setelah restart, pesan mentah hanya berisi teks pengganti. Kirim ulang file aslinya.
    const cached = (this.store.messages.get(fromJid) || []).find((m) => m.id === msgId);
    let content = { forward: raw };
    if (cached?.hasMedia && !this.store.rawMessages.has(`${fromJid}::${msgId}`)) {
      const item = await this.downloadMedia(fromJid, msgId);
      const caption = cached.caption || undefined;
      const mimetype = item.mimetype || cached.mimetype || undefined;
      content = {
        image: { image: item.buffer, caption },
        video: { video: item.buffer, caption, mimetype },
        audio: { audio: item.buffer, mimetype, ptt: !!cached.ptt },
        sticker: { sticker: item.buffer },
        document: { document: item.buffer, mimetype, caption, fileName: cached.fileName || item.fileName },
      }[cached.type] || content;
    }
    const sent = await sock.sendMessage(toJid, content);
    if (sent) {
      const res = this.store.addMessage(sent, { incrementUnread: false });
      if (res?.kind === 'message') {
        this.emit('message', {
          message: res.message,
          chat: res.chat,
          isRealtime: false,
          totalUnread: this.store.getTotalUnread(),
        });
        return res.message;
      }
    }
    return null;
  }

  async sendPoll(jid, { name, values, selectableCount = 1 }) {
    const sock = this.requireSocket();
    const cleanValues = (Array.isArray(values) ? values : [])
      .map((v) => String(v || '').trim())
      .filter(Boolean)
      .slice(0, 12);
    if (!name || cleanValues.length < 2) {
      throw new Error('Polling membutuhkan judul dan minimal 2 pilihan.');
    }
    const sent = await sock.sendMessage(jid, {
      poll: {
        name: String(name).trim(),
        values: cleanValues,
        selectableCount: Math.max(1, Math.min(Number(selectableCount) || 1, cleanValues.length)),
      },
    });
    if (sent) {
      const res = this.store.addMessage(sent, { incrementUnread: false });
      if (res?.kind === 'message') {
        this.emit('message', {
          message: res.message,
          chat: res.chat,
          isRealtime: false,
          totalUnread: this.store.getTotalUnread(),
        });
        return res.message;
      }
    }
    return null;
  }

  async markRead(jid) {
    this.store.markChatRead(jid);
    this.emit('chats_sync', { chats: this.store.getChats(), totalUnread: this.store.getTotalUnread() });
    if (!this.sock || this.status !== 'connected') return;
    const { messages } = this.store.getMessages(jid, 10);
    const unreadKeys = [];
    for (const m of messages) {
      if (!m.fromMe) {
        const raw = this.store.getRawMessage(jid, m.id);
        if (raw?.key) unreadKeys.push(raw.key);
      }
    }
    if (unreadKeys.length > 0) {
      try {
        await this.sock.readMessages(unreadKeys);
      } catch {}
    }
  }

  async sendPresence(jid, type) {
    if (!this.sock || this.status !== 'connected') return;
    const allowed = new Set(['composing', 'recording', 'paused', 'available', 'unavailable']);
    if (!allowed.has(type)) return;
    try {
      await this.sock.sendPresenceUpdate(type, jid);
    } catch {}
  }

  getViewOncePaths(msgId) {
    const safeId = String(msgId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 96);
    if (!safeId) return null;
    return {
      binPath: path.join(this.viewOnceDir, `${safeId}.bin`),
      metaPath: path.join(this.viewOnceDir, `${safeId}.json`),
    };
  }

  readViewOnceCache(msgId) {
    try {
      const paths = this.getViewOncePaths(msgId);
      if (!paths || !fs.existsSync(paths.binPath)) return null;
      const buffer = fs.readFileSync(paths.binPath);
      if (!buffer?.length) return null;
      let meta = {};
      if (fs.existsSync(paths.metaPath)) {
        meta = JSON.parse(fs.readFileSync(paths.metaPath, 'utf8')) || {};
      }
      return {
        buffer,
        mimetype: meta.mimetype || 'application/octet-stream',
        fileName: meta.fileName || `viewonce-${msgId}`,
      };
    } catch {
      return null;
    }
  }

  writeViewOnceCache(msgId, { buffer, mimetype, fileName }) {
    try {
      if (!buffer?.length || buffer.length > 35 * 1024 * 1024) return;
      const paths = this.getViewOncePaths(msgId);
      if (!paths) return;
      fs.mkdirSync(this.viewOnceDir, { recursive: true });
      const tmpBinPath = `${paths.binPath}.tmp`;
      fs.writeFileSync(tmpBinPath, buffer);
      fs.renameSync(tmpBinPath, paths.binPath);
      fs.writeFileSync(
        paths.metaPath,
        JSON.stringify({
          mimetype: mimetype || 'application/octet-stream',
          fileName: fileName || `viewonce-${msgId}`,
          savedAt: Date.now(),
        }),
        'utf8'
      );
      this.pruneViewOnceCache();
    } catch {}
  }

  pruneViewOnceCache(maxItems = 200) {
    try {
      if (!fs.existsSync(this.viewOnceDir)) return;
      const entries = fs
        .readdirSync(this.viewOnceDir)
        .filter((f) => f.endsWith('.bin'))
        .map((f) => {
          const full = path.join(this.viewOnceDir, f);
          const mtimeMs = fs.statSync(full).mtimeMs || 0;
          return { base: f.slice(0, -4), mtimeMs };
        });
      if (entries.length <= maxItems) return;
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const removeCount = entries.length - maxItems;
      for (let i = 0; i < removeCount; i++) {
        const b = entries[i].base;
        try { fs.unlinkSync(path.join(this.viewOnceDir, `${b}.bin`)); } catch {}
        try { fs.unlinkSync(path.join(this.viewOnceDir, `${b}.json`)); } catch {}
      }
    } catch {}
  }

  wipeViewOnceDir() {
    if (fs.existsSync(this.viewOnceDir)) {
      try {
        fs.rmSync(this.viewOnceDir, { recursive: true, force: true });
      } catch {}
    }
  }

  noteViewOnce(msgId, status, extra = null) {
    if (!msgId) return;
    this.viewOnceStatus.set(msgId, status);
    while (this.viewOnceStatus.size > 200) {
      const oldest = this.viewOnceStatus.keys().next().value;
      if (oldest) this.viewOnceStatus.delete(oldest);
      else break;
    }
    try {
      fs.mkdirSync(path.dirname(this.viewOnceDebugPath), { recursive: true });
      fs.appendFileSync(
        this.viewOnceDebugPath,
        JSON.stringify({
          ts: new Date().toISOString(),
          accountId: this.accountId,
          msgId,
          status,
          ...(extra || {}),
        }) + '\n',
        'utf8'
      );
    } catch {}
  }

  getViewOnceStatus(msgId) {
    return this.viewOnceStatus.get(msgId) || null;
  }

  extractViewOnceMediaNode(rawMessage) {
    let vo = extractViewOncePayload(rawMessage);
    if (!vo && rawMessage) {
      const norm = normalizeMessageContent(rawMessage);
      if (
        norm &&
        (norm.imageMessage?.viewOnce ||
          norm.videoMessage?.viewOnce ||
          norm.audioMessage?.viewOnce ||
          norm.documentMessage?.viewOnce)
      ) {
        vo = norm;
      }
    }
    if (!vo) return null;
    if (vo.imageMessage) {
      return {
        node: vo.imageMessage,
        dlType: 'image',
        mimetype: vo.imageMessage.mimetype || 'image/jpeg',
        fileName: null,
      };
    }
    if (vo.videoMessage) {
      return {
        node: vo.videoMessage,
        dlType: 'video',
        mimetype: vo.videoMessage.mimetype || 'video/mp4',
        fileName: null,
      };
    }
    if (vo.audioMessage) {
      return {
        node: vo.audioMessage,
        dlType: 'audio',
        mimetype: vo.audioMessage.mimetype || 'audio/ogg; codecs=opus',
        fileName: null,
      };
    }
    if (vo.documentMessage) {
      return {
        node: vo.documentMessage,
        dlType: 'document',
        mimetype: vo.documentMessage.mimetype || 'application/octet-stream',
        fileName: vo.documentMessage.fileName || null,
      };
    }
    return null;
  }

  async _downloadNodeWithRetry(node, dlType, tries = 2) {
    let lastErr = null;
    for (let i = 0; i < tries; i++) {
      try {
        const stream = await downloadContentFromMessage(node, dlType);
        const chunks = [];
        let total = 0;
        for await (const ch of stream) {
          total += ch.length;
          if (total > 35 * 1024 * 1024) {
            chunks.length = 0;
            lastErr = new Error('file terlalu besar');
            break;
          }
          chunks.push(ch);
        }
        if (chunks.length) return Buffer.concat(chunks);
        if (!lastErr) lastErr = new Error('media kosong');
      } catch (e) {
        lastErr = e;
      }
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 700));
    }
    throw lastErr || new Error('gagal mengunduh media');
  }

  captureViewOnceFromPayload(msgId, rawMessage, fullWaMsg = null, source = 'direct') {
    if (!msgId) return Promise.resolve(null);
    if (this.viewOnceInFlight.has(msgId)) return this.viewOnceInFlight.get(msgId);
    const voInfo = this.extractViewOnceMediaNode(rawMessage);
    if (!voInfo) return Promise.resolve(null);
    const { node, dlType, mimetype, fileName } = voInfo;
    if (!(node.mediaKey || node.directPath || node.url)) return Promise.resolve(null);
    const paths = this.getViewOncePaths(msgId);
    if (paths && fs.existsSync(paths.binPath)) return Promise.resolve(this.readViewOnceCache(msgId));

    const len = Number(node.fileLength?.toString?.() ?? node.fileLength ?? 0);
    if (len > 35 * 1024 * 1024) {
      this.noteViewOnce(msgId, 'skipped_too_large', { source, len });
      return Promise.resolve(null);
    }

    this.noteViewOnce(msgId, 'capturing', { source, dlType });
    const task = (async () => {
      let buffer = null;
      let lastErr = null;
      try {
        buffer = await this._downloadNodeWithRetry(node, dlType, 2);
      } catch (e) {
        lastErr = e;
      }

      if (!buffer && this.sock && fullWaMsg) {
        try {
          buffer = await downloadMediaMessage(
            fullWaMsg,
            'buffer',
            {},
            { logger: silentLogger, reuploadRequest: this.sock.updateMediaMessage }
          );
        } catch (e) {
          lastErr = lastErr || e;
        }
      }

      if (buffer?.length) {
        const item = {
          buffer,
          mimetype,
          fileName: fileName || `viewonce-${msgId}`,
        };
        this.writeViewOnceCache(msgId, item);
        this.noteViewOnce(msgId, 'saved', { source, bytes: buffer.length, mimetype });
        return item;
      }

      this.noteViewOnce(msgId, 'capture_failed', {
        source,
        error: String(lastErr?.message || lastErr || 'empty').slice(0, 160),
      });
      return null;
    })().finally(() => {
      this.viewOnceInFlight.delete(msgId);
    });

    this.viewOnceInFlight.set(msgId, task);
    return task;
  }

  captureViewOnceMedia(waMsg) {
    return this.captureViewOnceFromPayload(waMsg?.key?.id, waMsg?.message, waMsg, 'direct');
  }

  handleIncomingViewOnce(m, isRealtime = false) {
    if (!m?.key) return;
    if (this.extractViewOnceMediaNode(m.message)) {
      this.captureViewOnceMedia(m).catch(() => {});
    } else if (m.key.isViewOnce || Number(m.messageStubType) === 74) {
      this.noteViewOnce(
        m.key.id,
        m.key.isViewOnce ? 'unavailable_from_server' : 'opened_stub',
        { jid: m.key.remoteJid, fromMe: !!m.key.fromMe }
      );
    }

    const quotedVo = extractQuotedViewOnce(m.message);
    if (quotedVo) {
      const targetJid = quotedVo.remoteJid || m.key.remoteJid;
      const syntheticWaMsg = {
        key: {
          remoteJid: targetJid,
          id: quotedVo.stanzaId,
          fromMe: false,
          ...(quotedVo.participant ? { participant: quotedVo.participant } : {}),
        },
        message: quotedVo.quotedMessage,
      };
      this.captureViewOnceFromPayload(
        quotedVo.stanzaId,
        quotedVo.quotedMessage,
        syntheticWaMsg,
        'quoted'
      ).catch(() => {});

      const upgraded = this.store.upgradeViewOnceFromQuoted(
        targetJid,
        quotedVo.stanzaId,
        quotedVo.quotedMessage
      );
      if (upgraded) {
        this.noteViewOnce(quotedVo.stanzaId, 'quoted_backfill', { jid: targetJid });
        if (isRealtime) {
          this.emit('message_update', { message: upgraded });
        }
      }
    }
  }

  getGalleryItems() {
    return this.store.getGalleryItems().map((it) => {
      if (it.size || it.kind === 'link') return it;
      try {
        const { binPath } = this.getPersistentMediaPaths(`${it.jid}::${it.id}`);
        return { ...it, size: fs.statSync(binPath).size };
      } catch {
        return it;
      }
    });
  }

  // Hapus dari perangkat ini saja: tidak menarik pesan di HP atau penerima.
  removeLocalMessages(items) {
    for (const { jid, id } of items) {
      const cacheKey = `${jid}::${id}`;
      this.mediaCache.delete(cacheKey);
      const { binPath, metaPath } = this.getPersistentMediaPaths(cacheKey);
      fs.rmSync(binPath, { force: true });
      fs.rmSync(metaPath, { force: true });
    }
    const removed = this.store.removeLocalMessages(items);
    this.emit('chats_sync', { chats: this.store.getChats(), totalUnread: this.store.getTotalUnread() });
    return removed;
  }

  getPersistentMediaPaths(cacheKey) {
    const safeId = createHash('sha256').update(cacheKey).digest('hex');
    return {
      binPath: path.join(this.mediaDiskDir, safeId + '.bin'),
      metaPath: path.join(this.mediaDiskDir, safeId + '.json'),
    };
  }

  readPersistentMedia(cacheKey) {
    const files = this.getPersistentMediaPaths(cacheKey);
    try {
      if (!fs.existsSync(files.binPath) || !fs.existsSync(files.metaPath)) return null;
      const meta = JSON.parse(fs.readFileSync(files.metaPath, 'utf8'));
      const buffer = fs.readFileSync(files.binPath);
      if (!buffer.length) return null;
      return {
        buffer,
        mimetype: meta.mimetype || 'application/octet-stream',
        fileName: meta.fileName || 'media',
      };
    } catch {
      return null;
    }
  }

  writePersistentMedia(cacheKey, item) {
    const files = this.getPersistentMediaPaths(cacheKey);
    try {
      fs.mkdirSync(this.mediaDiskDir, { recursive: true });
      const tempPath = files.binPath + '.tmp';
      fs.writeFileSync(tempPath, item.buffer);
      fs.renameSync(tempPath, files.binPath);
      fs.writeFileSync(files.metaPath, JSON.stringify({
        mimetype: item.mimetype,
        fileName: item.fileName,
      }), 'utf8');
    } catch {}
  }

  enqueueMediaPrefetch(jid, msgId) {
    if (!jid || !msgId) return;
    if (!this._prefetchQueue) this._prefetchQueue = [];
    if (!this._prefetchSeen) this._prefetchSeen = new Set();
    const key = `${jid}::${msgId}`;
    if (this._prefetchSeen.has(key) || this.mediaCache.has(key)) return;
    if (this._prefetchQueue.length >= 80) return;
    this._prefetchSeen.add(key);
    this._prefetchQueue.push({ jid, msgId, key });
    this._drainPrefetchQueue();
  }

  _drainPrefetchQueue() {
    if (this._prefetchRunning || !this._prefetchQueue?.length) return;
    this._prefetchRunning = true;
    const step = async () => {
      while (this._prefetchQueue.length && this.status === 'connected') {
        const job = this._prefetchQueue.shift();
        try {
          if (!this.mediaCache.has(job.key) && !this.readPersistentMedia(job.key)) {
            await this.downloadMedia(job.jid, job.msgId);
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 150));
      }
      this._prefetchRunning = false;
    };
    step().catch(() => { this._prefetchRunning = false; });
  }

  async prefetchRecentInBackground() {
    if (this.status !== 'connected') return;
    // 1. Pre-cache synced WA favorite stickers
    const stickers = this.store.getWaStickers().slice(0, 60);
    for (const s of stickers) {
      if (this.status !== 'connected') break;
      try {
        const cacheFile = this.getWaStickerCachePath(s.id);
        if (!fs.existsSync(cacheFile)) {
          await this.downloadWaSticker(s.id);
          await new Promise((r) => setTimeout(r, 80));
        }
      } catch {}
    }
    // 2. Pre-cache recent media & stickers from the last 15 chats
    const recentChats = this.store.getChats().slice(0, 15);
    for (const ch of recentChats) {
      const list = this.store.messages.get(ch.id) || [];
      const tail = list.slice(-20);
      for (const m of tail) {
        if (m.hasMedia && !m.viewOnce && ['sticker', 'image', 'video', 'audio'].includes(m.type)) {
          this.enqueueMediaPrefetch(ch.id, m.id);
        }
      }
    }
  }

  async downloadMedia(jid, msgId) {
    const list = this.store.messages.get(jid) || this.store.statuses || [];
    const meta = list.find((m) => m.id === msgId) || (this.store.statuses || []).find((s) => s.id === msgId);
    const raw = this.store.getRawMessage(jid, msgId);

    const cacheKey = `${jid}::${msgId}`;
    if (this.mediaCache.has(cacheKey)) {
      return this.mediaCache.get(cacheKey);
    }

    const diskItem = this.readPersistentMedia(cacheKey);
    if (diskItem) {
      this.mediaCache.set(cacheKey, diskItem);
      return diskItem;
    }
    const pendingVo = this.viewOnceInFlight.get(msgId);
    if (pendingVo) {
      try { await pendingVo; } catch {}
    }
    const cachedVo = this.readViewOnceCache(msgId);
    if (cachedVo?.buffer?.length) {
      const item = {
        buffer: cachedVo.buffer,
        mimetype: meta?.mimetype || cachedVo.mimetype || 'application/octet-stream',
        fileName: meta?.fileName || cachedVo.fileName || `viewonce-${msgId}`,
      };
      this.mediaCache.set(cacheKey, item);
      if (this.mediaCache.size > MAX_MEDIA_CACHE_ITEMS) {
        const oldest = this.mediaCache.keys().next().value;
        if (oldest) this.mediaCache.delete(oldest);
      }
      return item;
    }

    const sock = this.requireSocket();

    const msgObj = raw?.message || {};
    const voInfo = this.extractViewOnceMediaNode(msgObj);
    const isViewOnce = !!(meta?.viewOnce || voInfo || msgObj.viewOnceMessage || msgObj.viewOnceMessageV2 || msgObj.viewOnceMessageV2Extension);

    let buffer = null;

    // 1. Direct view-once unwrapped media download
    if (voInfo && (voInfo.node.mediaKey || voInfo.node.directPath || voInfo.node.url)) {
      try {
        const stream = await downloadContentFromMessage(voInfo.node, voInfo.dlType);
        const chunks = [];
        for await (const ch of stream) chunks.push(ch);
        if (chunks.length) buffer = Buffer.concat(chunks);
      } catch {}
    }

    // 2. Try persisted/unwrapped sticker pointer via downloadContentFromMessage
    const unwrappedStk = msgObj.audioStickerMessage?.message?.stickerMessage || msgObj.stickerMessage || msgObj.ephemeralMessage?.message?.stickerMessage;
    if (!buffer && unwrappedStk && (unwrappedStk.mediaKey || unwrappedStk.directPath || unwrappedStk.url)) {
      try {
        const stream = await downloadContentFromMessage(unwrappedStk, 'sticker');
        const chunks = [];
        for await (const ch of stream) chunks.push(ch);
        if (chunks.length) buffer = Buffer.concat(chunks);
      } catch {}
    }

    if (!buffer && raw) {
      try {
        buffer = await downloadMediaMessage(
          raw,
          'buffer',
          {},
          { logger: silentLogger, reuploadRequest: sock.updateMediaMessage }
        );
      } catch {}
    }

    if (!buffer && meta?.mediaPtr) {
      try {
        const ptrObj = deserializeMediaPointer(meta.mediaPtr);
        const stream = await downloadContentFromMessage(ptrObj, meta.mediaPtr.dlType || 'document');
        const chunks = [];
        for await (const ch of stream) chunks.push(ch);
        if (chunks.length) buffer = Buffer.concat(chunks);
      } catch {}
    }

    if (!buffer || !buffer.length) {
      if (isViewOnce) {
        const st = this.getViewOnceStatus(msgId);
        this.noteViewOnce(msgId, 'download_failed', { jid, prevStatus: st });
        const suffix = st ? ` (status: ${st})` : '';
        throw new Error('Media sekali lihat sudah kedaluwarsa atau dihapus server WhatsApp sebelum sempat tersimpan otomatis.' + suffix);
      }
      throw new Error('Media tidak tersedia atau sudah kedaluwarsa di server WhatsApp.');
    }

    const item = {
      buffer,
      mimetype: meta?.mimetype || voInfo?.mimetype || 'application/octet-stream',
      fileName: meta?.fileName || voInfo?.fileName || `media-${msgId}`,
    };

    if (isViewOnce) {
      this.writeViewOnceCache(msgId, item);
    }

    this.mediaCache.set(cacheKey, item);
    if (!isViewOnce) this.writePersistentMedia(cacheKey, item);
    if (this.mediaCache.size > MAX_MEDIA_CACHE_ITEMS) {
      const oldest = this.mediaCache.keys().next().value;
      if (oldest) this.mediaCache.delete(oldest);
    }
    return item;
  }

  async sendGroupMentions(jid, text, mode = 'tagall', selected = []) {
    if (!jid?.endsWith('@g.us')) throw new Error('Fitur ini hanya untuk grup.');
    const sock = this.requireSocket();
    const meta = await sock.groupMetadata(jid);
    const participants = meta.participants || [];
    const ownId = sock.user?.id?.split(':')[0]?.split('@')[0];
    const own = participants.find((p) => [p.id, p.phoneNumber]
      .some((id) => id?.split(':')[0]?.split('@')[0] === ownId));
    if (mode !== 'hidetag' && (!own || !own.admin)) {
      throw new Error('Hanya admin grup yang dapat memakai fitur mention ini.');
    }
    let targets = participants;
    if (mode === 'tagadmin') {
      targets = participants.filter((p) => p.admin);
    } else if (mode === 'ftag') {
      const allowed = new Set(selected);
      targets = participants.filter((p) => allowed.has(p.id) ||
        allowed.has(p.phoneNumber));
    }
    const mentions = [...new Set(targets.map((p) => p.phoneNumber || p.id).filter(Boolean))];
    if (!mentions.length) throw new Error('Tidak ada anggota yang dapat di-mention.');
    const body = String(text || '').trim() || ' ';
    const mentionText = mode === 'hidetag'
      ? body
      : [body, mentions.map((id) => `@${id.split('@')[0]}`).join(' ')].join(String.fromCharCode(10));
    const sent = await sock.sendMessage(jid, { text: mentionText, mentions });

    if (sent) {
      const result = this.store.addMessage(sent, { incrementUnread: false });
      if (result?.kind === 'message') {
        this.emit('message', {
          message: result.message,
          chat: result.chat,
          isRealtime: false,
          totalUnread: this.store.getTotalUnread(),
        });
      }
    }
    return { count: mentions.length, message: sent || null };
  }

  async getGroupInfo(jid) {
    const sock = this.requireSocket();
    const meta = await sock.groupMetadata(jid);
    return {
      id: meta.id,
      subject: meta.subject || '',
      desc: meta.desc || '',
      owner: meta.owner || null,
      ownerName: meta.owner ? this.store.resolveName(meta.owner) : null,
      creation: meta.creation ? Number(meta.creation) * 1000 : null,
      ephemeralDuration: meta.ephemeralDuration || 0,
      restrict: !!meta.restrict,
      announce: !!meta.announce,
      linkedParent: meta.linkedParent || null,
      participants: (meta.participants || []).map((p) => {
        const resolvedId = p.phoneNumber || p.id;
        if (p.id?.endsWith('@lid') && p.phoneNumber) this.store.mapLidToPn(p.id, p.phoneNumber);
        return {
          id: p.id,
          isMe: !!(this.store.isOwnJid(p.id) || (p.phoneNumber && this.store.isOwnJid(p.phoneNumber))),
          name: this.store.resolveName(resolvedId, p.notify || p.name),
          admin: p.admin || null,
        };
      }),
    };
  }

  async updateGroupSetting(jid, setting) {
    const sock = this.requireSocket();
    const allowed = new Set(['announcement', 'not_announcement', 'locked', 'unlocked']);
    if (!allowed.has(setting)) throw new Error('Pengaturan grup tidak valid.');
    await sock.groupSettingUpdate(jid, setting);
  }

  async toggleGroupEphemeral(jid, seconds) {
    const sock = this.requireSocket();
    await sock.groupToggleEphemeral(jid, Number(seconds) || 0);
  }

  async leaveGroup(jid) {
    const sock = this.requireSocket();
    await sock.groupLeave(jid);
  }

  async getContactInfo(jid) {
    const sock = this.requireSocket();
    let pnJid = jid;
    if (jid.endsWith('@lid')) {
      pnJid = this.store.lidToPn.get(jid) || jid;
      if (pnJid === jid && sock.signalRepository?.lidMapping?.getPNForLID) {
        try {
          const lookedUp = await sock.signalRepository.lidMapping.getPNForLID(jid);
          if (lookedUp) {
            this.store.mapLidToPn(jid, lookedUp);
            pnJid = this.store.lidToPn.get(jid) || lookedUp;
          }
        } catch {}
      }
    }

    const phoneDigits = pnJid.endsWith('@s.whatsapp.net') ? pnJid.split('@')[0].split(':')[0] : null;
    const name = this.store.resolveName(jid);

    const groupsPromise = this.getParticipatingGroupsCached().catch(() => ({}));
    let about = null;
    try {
      const st = await sock.fetchStatus(pnJid);
      const first = Array.isArray(st) ? st[0] : st;
      about = first?.status?.status || first?.status || null;
    } catch {}

    const commonGroups = [];
    try {
      const groups = await groupsPromise;
      for (const g of Object.values(groups || {})) {
        const hasMember = (g.participants || []).some((p) => {
          const pPn = (p.phoneNumber || '').split(':')[0];
          return p.id === jid || p.lid === jid || p.id === pnJid || (pPn && pPn === pnJid);
        });
        if (hasMember) {
          commonGroups.push({
            id: g.id,
            subject: g.subject || this.store.resolveName(g.id),
            size: (g.participants || []).length,
          });
        }
      }
    } catch {}

    return {
      jid,
      pnJid,
      phone: phoneDigits ? `+${phoneDigits}` : null,
      name,
      about: typeof about === 'string' ? about : null,
      commonGroups,
    };
  }

  async blockContact(jid, block = true) {
    const sock = this.requireSocket();
    const target = jid.endsWith('@lid') ? (this.store.lidToPn.get(jid) || jid) : jid;
    await sock.updateBlockStatus(target, block ? 'block' : 'unblock');
  }

  getOwnJid() {
    const sock = this.requireSocket();
    const raw = sock.user?.id || '';
    const num = raw.split(':')[0].split('@')[0];
    return num ? `${num}@s.whatsapp.net` : raw;
  }

  async getMyProfile() {
    const sock = this.requireSocket();
    const jid = this.getOwnJid();
    const phone = jid.split('@')[0];
    let about = '';
    try {
      const st = await sock.fetchStatus(jid);
      const first = Array.isArray(st) ? st[0] : st;
      about = first?.status?.status || (typeof first?.status === 'string' ? first.status : '') || '';
    } catch {}
    return {
      jid,
      name: this.user?.name || sock.user?.name || '',
      phone: phone ? `+${phone}` : '',
      about,
    };
  }

  async updateMyProfileName(name) {
    const sock = this.requireSocket();
    const clean = String(name || '').trim();
    if (!clean) throw new Error('Nama tidak boleh kosong.');
    await sock.updateProfileName(clean);
    if (this.user) this.user.name = clean;
    this.emit('state', { state: this.getState() });
    return { ok: true, name: clean };
  }

  async updateMyProfileAbout(about) {
    const sock = this.requireSocket();
    const clean = String(about || '').trim();
    await sock.updateProfileStatus(clean);
    return { ok: true, about: clean };
  }

  async updateMyProfilePicture(buffer) {
    const sock = this.requireSocket();
    const jid = this.getOwnJid();
    await sock.updateProfilePicture(jid, buffer);
    this.avatarCache.delete(jid);
    return { ok: true };
  }

  async removeMyProfilePicture() {
    const sock = this.requireSocket();
    const jid = this.getOwnJid();
    await sock.removeProfilePicture(jid);
    this.avatarCache.delete(jid);
    return { ok: true };
  }

  async getPrivacySettings() {
    const sock = this.requireSocket();
    let settings = {};
    let blocklist = [];
    try {
      settings = (await sock.fetchPrivacySettings(true)) || {};
    } catch {}
    try {
      const rawList = (await sock.fetchBlocklist()) || [];
      blocklist = rawList.map((jid) => ({
        jid,
        name: this.store.resolveName(jid),
      }));
    } catch {}
    return { settings, blocklist };
  }

  async updatePrivacySetting(key, value) {
    const sock = this.requireSocket();
    if (key === 'last') await sock.updateLastSeenPrivacy(value);
    else if (key === 'online') await sock.updateOnlinePrivacy(value);
    else if (key === 'profile') await sock.updateProfilePicturePrivacy(value);
    else if (key === 'status') await sock.updateStatusPrivacy(value);
    else if (key === 'readreceipts') await sock.updateReadReceiptsPrivacy(value);
    else if (key === 'groupadd') await sock.updateGroupsAddPrivacy(value);
    else if (key === 'disappearing') await sock.updateDefaultDisappearingMode(Number(value) || 0);
    else throw new Error('Pengaturan privasi tidak dikenal.');
    return { ok: true };
  }

  async updateGroupSubject(jid, subject) {
    const sock = this.requireSocket();
    await sock.groupUpdateSubject(jid, String(subject).trim());
    this.store.upsertChat({ id: jid, name: String(subject).trim() });
    this.emit('chats_sync', { chats: this.store.getChats(), totalUnread: this.store.getTotalUnread() });
  }

  async updateGroupDescription(jid, description) {
    const sock = this.requireSocket();
    await sock.groupUpdateDescription(jid, String(description || ''));
  }

  async updateGroupParticipants(jid, participants, action) {
    const sock = this.requireSocket();
    const allowed = new Set(['add', 'remove', 'promote', 'demote']);
    if (!allowed.has(action)) throw new Error('Aksi grup tidak valid.');
    const jids = (Array.isArray(participants) ? participants : [participants])
      .map((p) => {
        const s = String(p || '').trim();
        if (!s) return null;
        if (s.includes('@')) return s;
        const digits = s.replace(/[^0-9]/g, '');
        return digits ? `${digits}@s.whatsapp.net` : null;
      })
      .filter(Boolean);
    if (!jids.length) throw new Error('Nomor anggota tidak valid.');
    return await sock.groupParticipantsUpdate(jid, jids, action);
  }

  async getGroupInviteLink(jid) {
    const sock = this.requireSocket();
    const code = await sock.groupInviteCode(jid);
    return `https://chat.whatsapp.com/${code}`;
  }

  async rejectCall(callId, callFrom) {
    const sock = this.requireSocket();
    await sock.rejectCall(callId, callFrom);
  }
}
