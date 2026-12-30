import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import {
  listSavedStickers,
  saveStickerToCollection,
  getSavedStickerBuffer,
  getSavedStickerMeta,
  getSavedStickerAudioBuffer,
  deleteSavedSticker,
  readExifFromWebp,
  addExifToWebp,
} from './sticker.js';
import { buildAudioStickerAssets } from './audio-sticker.js';
import { getLinkPreview } from './link-preview.js';
import { loadStickerSettings, saveStickerSettings } from './sticker-settings.js';

const PUBLIC_DIR = path.resolve(process.cwd(), 'public');
const MAX_BODY_BYTES = 96 * 1024 * 1024; // 96 MB (supports ~64 MB raw video/audio)

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
};

function cleanMentions(list) {
  return Array.isArray(list)
    ? list.filter((jid) => /^\d{5,20}@(lid|s\.whatsapp\.net)$/.test(jid)).slice(0, 1024)
    : [];
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });

    req.on('end', () => {
      if (tooLarge) {
        const error = new Error('Ukuran payload melebihi batas (maks. 28 MB).');
        error.statusCode = 413;
        return reject(error);
      }
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Body JSON tidak valid.'));
      }
    });

    req.on('error', reject);
  });
}

function getAccountId(req, urlObj) {
  return req.headers['x-account-id'] || urlObj.searchParams.get('accountId') || null;
}

function decodeBase64Data(dataStr) {
  if (typeof dataStr !== 'string' || !dataStr) {
    throw new Error('Data file tidak ditemukan.');
  }
  const idx = dataStr.indexOf(',');
  const raw = idx !== -1 ? dataStr.slice(idx + 1) : dataStr;
  return Buffer.from(raw, 'base64');
}

export function createServer(accountManager, scheduler, pluginManager, { host = '127.0.0.1', port = 62579 } = {}) {
  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${host}:${port}`);
    const pathname = urlObj.pathname;
    const method = req.method || 'GET';

    try {
      // Health check
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, pid: process.pid, uptime: process.uptime() });
      }
      if (method === 'GET' && pathname === '/api/sticker-settings') {
        return sendJson(res, 200, { settings: loadStickerSettings() });
      }
      if (method === 'POST' && pathname === '/api/sticker-settings') {
        const body = await readJsonBody(req);
        const settings = saveStickerSettings(body);
        return sendJson(res, 200, { settings });
      }



      // === ACCOUNT MANAGEMENT ===
      if (method === 'GET' && pathname === '/api/accounts') {
        return sendJson(res, 200, { accounts: accountManager.listAccounts() });
      }
      if (method === 'POST' && pathname === '/api/accounts') {
        const body = await readJsonBody(req);
        const acc = await accountManager.createAccount(body.label);
        return sendJson(res, 201, { account: acc, accounts: accountManager.listAccounts() });
      }
      const accMatch = pathname.match(/^\/api\/accounts\/([^/]+)(?:\/(connect|disconnect|logout))?$/);
      if (accMatch) {
        const accId = decodeURIComponent(accMatch[1]);
        const sub = accMatch[2];
        if (!sub && method === 'PATCH') {
          const body = await readJsonBody(req);
          const acc = accountManager.updateAccount(accId, body);
          return sendJson(res, 200, { account: acc, accounts: accountManager.listAccounts() });
        }
        if (!sub && method === 'DELETE') {
          await accountManager.deleteAccount(accId);
          return sendJson(res, 200, { ok: true, accounts: accountManager.listAccounts() });
        }
        if (sub === 'connect' && method === 'POST') {
          await accountManager.connectAccount(accId);
          return sendJson(res, 200, { ok: true, accounts: accountManager.listAccounts() });
        }
        if (sub === 'disconnect' && method === 'POST') {
          accountManager.disconnectAccount(accId);
          return sendJson(res, 200, { ok: true, accounts: accountManager.listAccounts() });
        }
        if (sub === 'logout' && method === 'POST') {
          await accountManager.logoutAccount(accId);
          return sendJson(res, 200, { ok: true, accounts: accountManager.listAccounts() });
        }
      }

      // === SHARED STICKER COLLECTION ===
      if (method === 'GET' && pathname === '/api/stickers') {
        return sendJson(res, 200, { stickers: listSavedStickers() });
      }

      // === PLUGIN MANAGER ===
      if (method === 'GET' && pathname === '/api/plugins') {
        return sendJson(res, 200, { plugins: pluginManager.list() });
      }
      if (method === 'POST' && pathname === '/api/plugins/reload') {
        const plugins = await pluginManager.loadAll();
        return sendJson(res, 200, { plugins });
      }
      const plgToggleMatch = pathname.match(/^\/api\/plugins\/([^/]+)\/toggle$/);
      if (method === 'POST' && plgToggleMatch) {
        const body = await readJsonBody(req);
        const plugins = pluginManager.setEnabled(decodeURIComponent(plgToggleMatch[1]), !!body.enabled);
        return sendJson(res, 200, { plugins });
      }
      const stkImgMatch = pathname.match(/^\/api\/stickers\/([^/]+)\/image$/);
      if (method === 'GET' && stkImgMatch) {
        const buf = getSavedStickerBuffer(decodeURIComponent(stkImgMatch[1]));
        if (!buf) return sendJson(res, 404, { error: 'Stiker tidak ditemukan.' });
        res.writeHead(200, { 'Content-Type': 'image/webp', 'Cache-Control': 'public, max-age=3600' });
        return res.end(buf);
      }
      const stkAudioLocalMatch = pathname.match(/^\/api\/stickers\/([^/]+)\/audio$/);
      if (method === 'GET' && stkAudioLocalMatch) {
        const buf = getSavedStickerAudioBuffer(decodeURIComponent(stkAudioLocalMatch[1]));
        if (!buf) return sendJson(res, 404, { error: 'Audio stiker lokal tidak ditemukan.' });
        res.writeHead(200, { 'Content-Type': 'audio/ogg; codecs=opus', 'Cache-Control': 'public, max-age=3600' });
        return res.end(buf);
      }
      const stkDelMatch = pathname.match(/^\/api\/stickers\/([^/]+)$/);
      if (method === 'DELETE' && stkDelMatch) {
        const ok = deleteSavedSticker(decodeURIComponent(stkDelMatch[1]));
        return sendJson(res, ok ? 200 : 404, { ok });
      }

      // === PER-ACCOUNT OPERATIONS ===
      if (pathname.startsWith('/api/')) {
        const accountId = getAccountId(req, urlObj);
        const engine = accountManager.getEngine(accountId);
        const store = accountManager.getStore(accountId);
        const groupTools = accountManager.getGroupTools(accountId);

        if (method === 'GET' && pathname === '/api/group-tools') {
          const jid = urlObj.searchParams.get('jid');
          return sendJson(res, 200, groupTools.snapshot(jid));
        }

        if (method === 'PATCH' && pathname === '/api/group-tools/feature') {
          const body = await readJsonBody(req);
          const config = groupTools.setFeature(body.feature, !!body.enabled, body.jid || null);
          return sendJson(res, 200, config);
        }

        if (method === 'GET' && pathname === '/api/group-tools/group') {
          const jid = urlObj.searchParams.get('jid');
          if (!jid?.endsWith('@g.us')) {
            return sendJson(res, 400, { error: 'Pilih grup yang valid.' });
          }
          const info = await engine.getGroupInfo(jid);
          return sendJson(res, 200, {
            id: info.id,
            subject: info.subject,
            participants: info.participants,
            config: groupTools.snapshot(jid),
          });
        }

        if (method === 'POST' && pathname === '/api/group-tools/tag') {
          const body = await readJsonBody(req);
          const tags = groupTools.saveTag(body.jid, body.tag || {});
          return sendJson(res, 200, { tags });
        }

        const tagDeleteMatch = pathname.match(/^\/api\/group-tools\/tag\/([^/]+)$/);
        if (method === 'DELETE' && tagDeleteMatch) {
          const jid = urlObj.searchParams.get('jid');
          const tags = groupTools.deleteTag(jid, decodeURIComponent(tagDeleteMatch[1]));
          return sendJson(res, 200, { tags });
        }

        if (method === 'POST' && pathname === '/api/group-tools/send') {
          const body = await readJsonBody(req);
          const feature = body.feature;
          if (!['hidetag', 'tagall', 'tagadmin', 'ftag'].includes(feature)) {
            return sendJson(res, 400, { error: 'Fitur mention tidak valid.' });
          }
          if (!groupTools.enabled(feature, body.jid)) {
            return sendJson(res, 403, { error: 'Fitur ini sedang nonaktif.' });
          }
          let selected = [];
          if (feature === 'ftag') {
            const tag = groupTools.snapshot(body.jid).tags.find((item) => item.id === body.tagId);
            if (!tag) return sendJson(res, 404, { error: 'Tag khusus tidak ditemukan.' });
            selected = tag.members;
          }
          const result = await engine.sendGroupMentions(
            body.jid,
            body.text,
            feature,
            selected
          );
          return sendJson(res, 200, result);
        }

        if (method === 'GET' && pathname === '/api/state') {
          return sendJson(res, 200, engine.getState());
        }

        if (method === 'POST' && pathname === '/api/pair') {
          const body = await readJsonBody(req);
          const code = await engine.requestPairingCode(body.phone);
          return sendJson(res, 200, { code });
        }

        if (method === 'GET' && pathname === '/api/chats') {
          return sendJson(res, 200, {
            chats: store.getChats(),
            totalUnread: store.getTotalUnread(),
          });
        }

        if (method === 'POST' && pathname === '/api/chat/archive') {
          const body = await readJsonBody(req);
          if (!body.jid) return sendJson(res, 400, { error: 'JID chat wajib diisi.' });
          const chat = await engine.archiveChat(body.jid, !!body.archive);
          return sendJson(res, 200, { chat, chats: store.getChats() });
        }

        if (method === 'POST' && pathname === '/api/chat/pin') {
          const body = await readJsonBody(req);
          if (!body.jid) return sendJson(res, 400, { error: 'JID chat wajib diisi.' });
          const chat = await engine.pinChat(body.jid, !!body.pin);
          return sendJson(res, 200, { chat, chats: store.getChats() });
        }

        if (method === 'POST' && pathname === '/api/chat/ephemeral') {
          const body = await readJsonBody(req);
          if (!body.jid) return sendJson(res, 400, { error: 'JID chat wajib diisi.' });
          await engine.setDisappearing(body.jid, body.seconds);
          return sendJson(res, 200, { chats: store.getChats() });
        }

        if (method === 'POST' && pathname === '/api/chat/mute') {
          const body = await readJsonBody(req);
          if (!body.jid) return sendJson(res, 400, { error: 'JID chat wajib diisi.' });
          const chat = await engine.muteChat(body.jid, body.durationMs ?? null);
          return sendJson(res, 200, { chat, chats: store.getChats() });
        }

        if (method === 'POST' && pathname === '/api/chat/unread') {
          const body = await readJsonBody(req);
          if (!body.jid) return sendJson(res, 400, { error: 'JID chat wajib diisi.' });
          const chat = await engine.markChatUnread(body.jid, !!body.unread);
          return sendJson(res, 200, { chat, chats: store.getChats(), totalUnread: store.getTotalUnread() });
        }

        if (method === 'POST' && pathname === '/api/chat/favorite') {
          const body = await readJsonBody(req);
          if (!body.jid) return sendJson(res, 400, { error: 'JID chat wajib diisi.' });
          const chat = store.setChatFavorite(body.jid, !!body.favorite);
          return sendJson(res, 200, { chat, chats: store.getChats() });
        }

        if (method === 'POST' && pathname === '/api/chat/list') {
          const body = await readJsonBody(req);
          if (!body.jid || !body.listName) return sendJson(res, 400, { error: 'JID dan nama daftar wajib diisi.' });
          const chat = store.toggleChatList(body.jid, body.listName);
          return sendJson(res, 200, { chat, chats: store.getChats() });
        }

        if (method === 'POST' && pathname === '/api/chat/clear') {
          const body = await readJsonBody(req);
          if (!body.jid) return sendJson(res, 400, { error: 'JID chat wajib diisi.' });
          const chat = await engine.clearChat(body.jid);
          return sendJson(res, 200, { ok: true, chat, chats: store.getChats() });
        }

        if (method === 'POST' && pathname === '/api/chat/delete') {
          const body = await readJsonBody(req);
          if (!body.jid) return sendJson(res, 400, { error: 'JID chat wajib diisi.' });
          await engine.deleteChat(body.jid);
          return sendJson(res, 200, { ok: true, chats: store.getChats(), totalUnread: store.getTotalUnread() });
        }

        if (method === 'GET' && pathname === '/api/statuses') {
          return sendJson(res, 200, { statuses: store.getStatuses() });
        }

        if (method === 'POST' && pathname === '/api/status/text') {
          const body = await readJsonBody(req);
          if (!String(body.text || '').trim()) return sendJson(res, 400, { error: 'Teks status wajib diisi.' });
          const result = await engine.postTextStatus(body.text, body.backgroundColor || '#005c4b');
          return sendJson(res, 200, result);
        }

        if (method === 'POST' && pathname === '/api/status/media') {
          const body = await readJsonBody(req);
          if (!body.data) return sendJson(res, 400, { error: 'File media status wajib diisi.' });
          const buffer = decodeBase64Data(body.data);
          const result = await engine.postMediaStatus({
            kind: body.kind || 'image',
            buffer,
            mimetype: body.mimetype,
            caption: body.caption || '',
            ptt: !!body.ptt,
          });
          return sendJson(res, 200, result);
        }

        if (method === 'POST' && pathname === '/api/group-status') {
          const body = await readJsonBody(req);
          if (!String(body.jid || '').endsWith('@g.us')) {
            return sendJson(res, 400, { error: 'Pilih grup WhatsApp yang valid.' });
          }
          let buffer;
          if (body.data) buffer = decodeBase64Data(body.data);
          const result = await engine.postGroupStatus(body.jid, {
            kind: body.kind || 'text',
            text: body.text || '',
            buffer,
            mimetype: body.mimetype,
            caption: body.caption || '',
          });
          return sendJson(res, 200, result);
        }


        if (method === 'POST' && pathname === '/api/status/delete') {
          const body = await readJsonBody(req);
          if (!body.msgId) return sendJson(res, 400, { error: 'ID status wajib diisi.' });
          const result = await engine.deleteStatus(body.msgId);
          return sendJson(res, 200, result);
        }

        if (method === 'POST' && pathname === '/api/status/like') {
          const body = await readJsonBody(req);
          if (!body.msgId) return sendJson(res, 400, { error: 'ID status wajib diisi.' });
          const result = await engine.likeStatus(body.msgId, body.participant, body.emoji || '💚');
          return sendJson(res, 200, result);
        }

        if (method === 'POST' && pathname === '/api/status/repost') {
          const body = await readJsonBody(req);
          if (!body.msgId) return sendJson(res, 400, { error: 'ID status wajib diisi.' });
          const result = await engine.repostStatus(body.msgId);
          return sendJson(res, 200, result);
        }

        if (method === 'POST' && pathname === '/api/contact/rename') {
          const body = await readJsonBody(req);
          if (!body.jid || !String(body.name || '').trim()) {
            return sendJson(res, 400, { error: 'JID dan nama kontak wajib diisi.' });
          }
          store.upsertContact({ id: body.jid, name: String(body.name).trim() });
          return sendJson(res, 200, { ok: true, chats: store.getChats() });
        }

        const contactInfoMatch = pathname.match(/^\/api\/contact\/([^/]+)$/);
        if (method === 'GET' && contactInfoMatch) {
          const jid = decodeURIComponent(contactInfoMatch[1]);
          const info = await engine.getContactInfo(jid);
          return sendJson(res, 200, info);
        }

        if (method === 'POST' && pathname === '/api/contact/block') {
          const body = await readJsonBody(req);
          if (!body.jid) return sendJson(res, 400, { error: 'JID wajib diisi.' });
          await engine.blockContact(body.jid, body.block !== false);
          return sendJson(res, 200, { ok: true });
        }

        // === OWN PROFILE (Edit Profil) ===
        if (method === 'GET' && pathname === '/api/profile') {
          const profile = await engine.getMyProfile();
          return sendJson(res, 200, profile);
        }
        if (method === 'POST' && pathname === '/api/profile/name') {
          const body = await readJsonBody(req);
          const result = await engine.updateMyProfileName(body.name);
          return sendJson(res, 200, result);
        }
        if (method === 'POST' && pathname === '/api/profile/about') {
          const body = await readJsonBody(req);
          const result = await engine.updateMyProfileAbout(body.about);
          return sendJson(res, 200, result);
        }
        if (method === 'POST' && pathname === '/api/profile/picture') {
          const body = await readJsonBody(req);
          const buffer = decodeBase64Data(body.data);
          const result = await engine.updateMyProfilePicture(buffer);
          return sendJson(res, 200, result);
        }
        if (method === 'DELETE' && pathname === '/api/profile/picture') {
          const result = await engine.removeMyProfilePicture();
          return sendJson(res, 200, result);
        }

        // === PRIVACY SETTINGS ===
        if (method === 'GET' && pathname === '/api/privacy') {
          const data = await engine.getPrivacySettings();
          return sendJson(res, 200, data);
        }
        if (method === 'POST' && pathname === '/api/privacy') {
          const body = await readJsonBody(req);
          const result = await engine.updatePrivacySetting(body.key, body.value);
          return sendJson(res, 200, result);
        }

        if (method === 'POST' && pathname === '/api/sync-contacts') {
          await engine.resyncContacts();
          return sendJson(res, 200, { ok: true, contactsCount: store.contacts.size, chats: store.getChats() });
        }

        if (method === 'POST' && pathname === '/api/channels/unfollow') {
          const body = await readJsonBody(req);
          await engine.unfollowChannel(body.jid);
          return sendJson(res, 200, { ok: true });
        }

        if (method === 'GET' && pathname === '/api/channels') {
          return sendJson(res, 200, { channels: store.getChannels() });
        }

        if (method === 'GET' && pathname === '/api/communities') {
          return sendJson(res, 200, { communities: store.getCommunities() });
        }

        if (method === 'GET' && pathname === '/api/gallery') {
          return sendJson(res, 200, { items: engine.getGalleryItems() });
        }

        if (method === 'POST' && pathname === '/api/gallery/delete') {
          const body = await readJsonBody(req);
          const items = (Array.isArray(body.items) ? body.items : []).filter((it) => it?.jid && it?.id);
          if (!items.length) return sendJson(res, 400, { error: 'Tidak ada yang dipilih.' });
          return sendJson(res, 200, { removed: engine.removeLocalMessages(items) });
        }

        const msgMatch = pathname.match(/^\/api\/messages\/(.+)$/);
        if (method === 'GET' && msgMatch) {
          const jid = decodeURIComponent(msgMatch[1]);
          // all=1 dipakai pencarian & ekspor: seluruh pesan yang tersimpan.
          const limit = urlObj.searchParams.get('all') === '1'
            ? Infinity
            : Math.min(200, Math.max(10, Number(urlObj.searchParams.get('limit') || 60)));
          const before = urlObj.searchParams.get('before') ? Number(urlObj.searchParams.get('before')) : null;
          return sendJson(res, 200, store.getMessages(jid, limit, before));
        }

        if (method === 'POST' && pathname === '/api/messages/fetch-older') {
          const body = await readJsonBody(req);
          if (!body.jid) return sendJson(res, 400, { error: 'JID wajib diisi.' });
          const resFetch = await engine.fetchOlderHistory(body.jid, body.count || 50);
          return sendJson(res, 200, resFetch);
        }

        const avMatch = pathname.match(/^\/api\/avatar\/(.+)$/);
        if (method === 'GET' && avMatch) {
          const jid = decodeURIComponent(avMatch[1]);
          const url = await engine.getAvatarUrl(jid, urlObj.searchParams.get('full') === '1');
          return sendJson(res, 200, { url });
        }

        if (method === 'POST' && pathname === '/api/read') {
          const body = await readJsonBody(req);
          if (body.jid) await engine.markRead(body.jid);
          return sendJson(res, 200, { ok: true });
        }

        if (method === 'POST' && pathname === '/api/presence') {
          const body = await readJsonBody(req);
          if (body.jid && body.type) await engine.sendPresence(body.jid, body.type);
          return sendJson(res, 200, { ok: true });
        }

        if (method === 'POST' && pathname === '/api/new-chat') {
          const body = await readJsonBody(req);
          const digits = String(body.phone || '').replace(/[^0-9]/g, '');
          if (digits.length < 8) return sendJson(res, 400, { error: 'Nomor HP tidak valid.' });
          const jid = `${digits}@s.whatsapp.net`;
          store.upsertChat({ id: jid, name: body.name || digits });
          return sendJson(res, 200, { jid, chat: store.chats.get(jid) });
        }

        if (method === 'POST' && pathname === '/api/send') {
          const body = await readJsonBody(req);
          if (!body.jid || !String(body.text || '').trim()) {
            return sendJson(res, 400, { error: 'Tujuan dan teks pesan wajib diisi.' });
          }
          const message = await engine.sendText(body.jid, body.text, body.replyToId || null, cleanMentions(body.mentions));
          return sendJson(res, 200, { message });
        }

        if (method === 'POST' && pathname === '/api/send-media') {
          const body = await readJsonBody(req);
          if (!body.jid || !body.data) {
            return sendJson(res, 400, { error: 'Tujuan dan data media wajib diisi.' });
          }
          const buffer = decodeBase64Data(body.data);
          const message = await engine.sendMedia(body.jid, {
            kind: body.kind || 'document',
            buffer,
            mimetype: body.mimetype,
            fileName: body.fileName,
            caption: body.caption || '',
            ptt: !!body.ptt,
            replyToId: body.replyToId || null,
            mentions: cleanMentions(body.mentions),
          });
          return sendJson(res, 200, { message });
        }

        if (method === 'GET' && pathname === '/api/link-preview') {
          const preview = await getLinkPreview(String(urlObj.searchParams.get('url') || ''));
          return sendJson(res, 200, { preview });
        }

        // Buat stiker di studio tanpa mengirim ke chat mana pun.
        if (method === 'POST' && pathname === '/api/stickers/create') {
          const body = await readJsonBody(req);
          const meta = { packname: body.packname || 'WA Lite', author: body.author || 'WA Lite' };
          let webp;
          let ogg = null;
          if (body.videoData || body.audioData) {
            const assets = await buildAudioStickerAssets({
              videoBuffer: body.videoData ? decodeBase64Data(body.videoData) : null,
              imageBuffer: body.imageData ? decodeBase64Data(body.imageData) : null,
              audioBuffer: body.audioData ? decodeBase64Data(body.audioData) : null,
            });
            webp = assets.webpBuf;
            ogg = assets.oggBuf;
          } else if (body.data) {
            webp = decodeBase64Data(body.data);
          } else {
            return sendJson(res, 400, { error: 'Media stiker wajib diisi.' });
          }
          webp = addExifToWebp(webp, meta);
          const saved = body.saveToCollection
            ? saveStickerToCollection(webp, { ...meta, audioBuffer: ogg, seconds: Number(body.seconds || 10) })
            : null;
          return sendJson(res, 200, {
            saved,
            webp: webp.toString('base64'),
            ogg: ogg ? ogg.toString('base64') : null,
          });
        }

        if (method === 'POST' && pathname === '/api/send-sticker') {
          const body = await readJsonBody(req);
          if (!body.jid) return sendJson(res, 400, { error: 'Tujuan chat wajib diisi.' });
          let rawBuf;
          if (body.stickerId) {
            rawBuf = getSavedStickerBuffer(body.stickerId);
            if (!rawBuf) return sendJson(res, 404, { error: 'Stiker tersimpan tidak ditemukan.' });
            const audioBuf = getSavedStickerAudioBuffer(body.stickerId);
            if (audioBuf?.length) {
              const meta = getSavedStickerMeta(body.stickerId);
              const { message } = await engine.sendSavedAudioSticker(body.jid, rawBuf, audioBuf, {
                packname: body.packname || meta?.packname || 'WA Lite',
                author: body.author || meta?.author || 'WA Lite',
                seconds: meta?.seconds || 10,
                replyToId: body.replyToId || null,
                skipExif: true,
              });
              return sendJson(res, 200, { message, saved: null });
            }
          } else {
            rawBuf = decodeBase64Data(body.data);
          }
          const { message, buffer } = await engine.sendSticker(body.jid, rawBuf, {
            packname: body.packname || 'WA Lite',
            author: body.author || 'WA Lite',
            replyToId: body.replyToId || null,
          });
          let saved = null;
          if (body.saveToCollection && !body.stickerId) {
            saved = saveStickerToCollection(buffer, {
              packname: body.packname || 'WA Lite',
              author: body.author || 'WA Lite',
            });
          }
          return sendJson(res, 200, { message, saved });
        }

        if (method === 'POST' && pathname === '/api/send-audio-sticker') {
          const body = await readJsonBody(req);
          if (!body.jid) return sendJson(res, 400, { error: 'Tujuan chat wajib diisi.' });
          const videoBuffer = body.videoData ? decodeBase64Data(body.videoData) : null;
          const imageBuffer = body.imageData ? decodeBase64Data(body.imageData) : null;
          const audioBuffer = body.audioData ? decodeBase64Data(body.audioData) : null;
          const result = await engine.sendAudioSticker(body.jid, {
            videoBuffer,
            imageBuffer,
            audioBuffer,
            packname: body.packname || 'WA Lite',
            author: body.author || 'WA Lite',
            seconds: Number(body.seconds || 10),
            replyToId: body.replyToId || null,
          });
          return sendJson(res, 200, result);
        }

        const stkAudioMatch = pathname.match(/^\/api\/sticker-audio\/([^/]+)\/([^/]+)$/);
        if (method === 'GET' && stkAudioMatch) {
          const jid = decodeURIComponent(stkAudioMatch[1]);
          const msgId = decodeURIComponent(stkAudioMatch[2]);
          const item = await engine.downloadStickerAudio(jid, msgId);
          res.writeHead(200, {
            'Content-Type': item.mimetype || 'audio/ogg',
            'Cache-Control': 'private, max-age=300',
          });
          return res.end(item.buffer);
        }

        if (method === 'POST' && pathname === '/api/react') {
          const body = await readJsonBody(req);
          const message = await engine.sendReaction(body.jid, body.msgId, body.emoji || '');
          return sendJson(res, 200, { message });
        }

        if (method === 'POST' && pathname === '/api/edit') {
          const body = await readJsonBody(req);
          if (!body.jid || !body.msgId || !String(body.text || '').trim()) {
            return sendJson(res, 400, { error: 'Data edit pesan tidak lengkap.' });
          }
          const message = await engine.editMessage(body.jid, body.msgId, body.text, cleanMentions(body.mentions));
          return sendJson(res, 200, { message });
        }

        if (method === 'POST' && pathname === '/api/delete') {
          const body = await readJsonBody(req);
          const message = await engine.deleteMessage(body.jid, body.msgId);
          return sendJson(res, 200, { message });
        }

        if (method === 'POST' && pathname === '/api/forward') {
          const body = await readJsonBody(req);
          const message = await engine.forwardMessage(body.fromJid, body.msgId, body.toJid);
          return sendJson(res, 200, { message });
        }

        if (method === 'POST' && pathname === '/api/poll') {
          const body = await readJsonBody(req);
          const message = await engine.sendPoll(body.jid, {
            name: body.name,
            values: body.values,
            selectableCount: body.selectableCount,
          });
          return sendJson(res, 200, { message });
        }

        // === FULL WHATSAPP DATA SYNC ===
        if (method === 'POST' && pathname === '/api/sync-all') {
          const body = await readJsonBody(req).catch(() => ({}));
          const summary = await engine.syncAllData({ fetchHistory: body?.fetchHistory !== false });
          return sendJson(res, 200, {
            ...summary,
            chatList: store.getChats(),
            totalUnread: store.getTotalUnread(),
          });
        }

        // === SYNCED WHATSAPP SAVED/FAVORITE STICKERS ===
        if (method === 'GET' && pathname === '/api/wa-stickers') {
          if (store.waStickers.size === 0) store.scanMessagesForStickers();
          return sendJson(res, 200, { stickers: store.getWaStickers() });
        }

        if (method === 'POST' && pathname === '/api/wa-stickers/sync') {
          const stickers = await engine.syncWaStickers();
          return sendJson(res, 200, { stickers });
        }

        const waStickerDelMatch = pathname.match(/^\/api\/wa-stickers\/([^/]+)$/);
        if (method === 'DELETE' && waStickerDelMatch) {
          const stId = decodeURIComponent(waStickerDelMatch[1]);
          const result = await engine.removeWaSticker(stId);
          return sendJson(res, 200, { ok: true, ...result });
        }

        const waStickerImgMatch = pathname.match(/^\/api\/wa-stickers\/([^/]+)\/image$/);
        if (method === 'GET' && waStickerImgMatch) {
          const stId = decodeURIComponent(waStickerImgMatch[1]);
          const item = await engine.downloadWaSticker(stId);
          res.writeHead(200, {
            'Content-Type': item.mimetype || 'image/webp',
            'Cache-Control': 'public, max-age=86400',
          });
          res.end(item.buffer);
          return;
        }

        const waStickerSaveMatch = pathname.match(
          /^\/api\/wa-stickers\/([^/]+)\/save-local$/
        );
        if (method === 'POST' && waStickerSaveMatch) {
          const stId = decodeURIComponent(waStickerSaveMatch[1]);
          const accountId = getAccountId(req, urlObj) || 'default';
          const source = engine.store?.getWaStickerRaw(stId);
          const { buffer } = await engine.downloadWaSticker(stId);
          let audioBuffer = null;
          if (source?.hasAudio || source?.audioPtr || source?.fileSha256) {
            audioBuffer = await engine.downloadWaStickerAudio(stId).catch(() => null);
          }
          const exif = readExifFromWebp(buffer);
          const saved = saveStickerToCollection(buffer, {
            packname: exif?.packname || 'WhatsApp',
            author: exif?.author || 'WhatsApp',
            sourceWaStickerId: `${accountId}:${stId}`,
            audioBuffer,
            seconds: source?.audioPtr?.seconds || 10,
          });
          const visualOnly = !!(source?.hasAudio || source?.audioPtr) && !(audioBuffer && audioBuffer.length);
          return sendJson(res, 200, {
            saved,
            alreadySaved: !!saved.alreadySaved,
            visualOnly,
          });
        }


        const waStickerAudioMatch = pathname.match(
          /^\/api\/wa-stickers\/([^/]+)\/audio$/
        );
        if (method === 'GET' && waStickerAudioMatch) {
          const stId = decodeURIComponent(waStickerAudioMatch[1]);
          const buffer = await engine.downloadWaStickerAudio(stId);
          res.writeHead(200, {
            'Content-Type': 'audio/ogg; codecs=opus',
            'Cache-Control': 'private, max-age=3600',
          });
          res.end(buffer);
          return;
        }


        const waStickerSendMatch = pathname.match(/^\/api\/wa-stickers\/([^/]+)\/send$/);
        if (method === 'POST' && waStickerSendMatch) {
          const stId = decodeURIComponent(waStickerSendMatch[1]);
          const body = await readJsonBody(req);
          if (!body.jid) return sendJson(res, 400, { error: 'JID tujuan wajib diisi.' });
          const message = await engine.sendWaSticker(body.jid, stId, body.quotedMsgId || null);
          return sendJson(res, 200, { message });
        }

        const mediaMatch = pathname.match(/^\/api\/media\/([^/]+)\/([^/]+)$/);
        if (method === 'GET' && mediaMatch) {
          const jid = decodeURIComponent(mediaMatch[1]);
          const msgId = decodeURIComponent(mediaMatch[2]);
          const item = await engine.downloadMedia(jid, msgId);
          const mimeBase = String(item.mimetype || 'application/octet-stream').split(';')[0].trim().toLowerCase();
          const extByMime = {
            'image/jpeg': '.jpg',
            'image/jpg': '.jpg',
            'image/png': '.png',
            'image/webp': '.webp',
            'image/gif': '.gif',
            'video/mp4': '.mp4',
            'video/webm': '.webm',
            'video/quicktime': '.mov',
            'audio/ogg': '.ogg',
            'audio/mpeg': '.mp3',
            'audio/mp4': '.m4a',
            'audio/aac': '.aac',
            'audio/wav': '.wav',
            'application/pdf': '.pdf',
          };
          let safeName = String(item.fileName || `media-${msgId}`).replace(/[^\w.-]/g, '_');
          if (!/\.[a-z0-9]{2,5}$/i.test(safeName) && extByMime[mimeBase]) {
            safeName += extByMime[mimeBase];
          }
          const isDownload = urlObj.searchParams.get('download') === '1';
          res.writeHead(200, {
            'Content-Type': item.mimetype || 'application/octet-stream',
            'Content-Disposition': `${isDownload ? 'attachment' : 'inline'}; filename="${safeName}"`,
            'Cache-Control': 'private, max-age=300',
          });
          return res.end(item.buffer);
        }
        const stkMetaMatch = pathname.match(/^\/api\/sticker-meta\/([^/]+)\/([^/]+)$/);
        if (method === 'GET' && stkMetaMatch) {
          const jid = decodeURIComponent(stkMetaMatch[1]);
          const msgId = decodeURIComponent(stkMetaMatch[2]);
          const item = await engine.downloadMedia(jid, msgId);
          const exif = readExifFromWebp(item.buffer);
          return sendJson(res, 200, {
            packname: exif?.packname || 'Tidak ada info pack',
            author: exif?.author || '-',
            emojis: exif?.emojis || [],
          });
        }

        const grpMatch = pathname.match(/^\/api\/group\/([^/]+)(?:\/(subject|description|participants|invite|setting|ephemeral|leave))?$/);
        if (grpMatch) {
          const jid = decodeURIComponent(grpMatch[1]);
          const sub = grpMatch[2];
          if (!sub && method === 'GET') {
            const info = await engine.getGroupInfo(jid);
            return sendJson(res, 200, info);
          }
          if (sub === 'subject' && method === 'POST') {
            const body = await readJsonBody(req);
            await engine.updateGroupSubject(jid, body.subject);
            return sendJson(res, 200, { ok: true });
          }
          if (sub === 'description' && method === 'POST') {
            const body = await readJsonBody(req);
            await engine.updateGroupDescription(jid, body.description);
            return sendJson(res, 200, { ok: true });
          }
          if (sub === 'participants' && method === 'POST') {
            const body = await readJsonBody(req);
            const result = await engine.updateGroupParticipants(jid, body.participants, body.action);
            return sendJson(res, 200, { ok: true, result });
          }
          if (sub === 'invite' && method === 'GET') {
            const link = await engine.getGroupInviteLink(jid);
            return sendJson(res, 200, { link });
          }
          if (sub === 'setting' && method === 'POST') {
            const body = await readJsonBody(req);
            await engine.updateGroupSetting(jid, body.setting);
            return sendJson(res, 200, { ok: true });
          }
          if (sub === 'ephemeral' && method === 'POST') {
            const body = await readJsonBody(req);
            await engine.toggleGroupEphemeral(jid, body.seconds);
            return sendJson(res, 200, { ok: true });
          }
          if (sub === 'leave' && method === 'POST') {
            await engine.leaveGroup(jid);
            return sendJson(res, 200, { ok: true });
          }
        }

        if (method === 'POST' && pathname === '/api/call/reject') {
          const body = await readJsonBody(req);
          await engine.rejectCall(body.callId, body.from);
          return sendJson(res, 200, { ok: true });
        }

        // === MESSAGE SCHEDULER ===
        if (method === 'GET' && pathname === '/api/schedules') {
          return sendJson(res, 200, { schedules: scheduler.list(engine.accountId) });
        }
        if (method === 'POST' && pathname === '/api/schedules') {
          const body = await readJsonBody(req);
          const item = scheduler.add({
            accountId: engine.accountId,
            jid: body.jid,
            chatName: store.resolveName(body.jid),
            text: body.text,
            sendAt: body.sendAt,
          });
          return sendJson(res, 201, { schedule: item, schedules: scheduler.list(engine.accountId) });
        }
        const schDelMatch = pathname.match(/^\/api\/schedules\/([^/]+)$/);
        if (method === 'DELETE' && schDelMatch) {
          const ok = scheduler.remove(decodeURIComponent(schDelMatch[1]));
          return sendJson(res, ok ? 200 : 404, { ok, schedules: scheduler.list(engine.accountId) });
        }

        return sendJson(res, 404, { error: 'Endpoint API tidak ditemukan.' });
      }

      // === STATIC FRONTEND ===
      const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const filePath = path.resolve(PUBLIC_DIR, relPath);
      if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Not Found');
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_MAP[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      fs.createReadStream(filePath).pipe(res);
    } catch (err) {
      if (res.headersSent || res.destroyed) return;
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      sendJson(res, status, { error: err?.message || 'Terjadi kesalahan server.' });
    }
  });

  const wss = new WebSocketServer({ server });

  function broadcast(event) {
    const payload = JSON.stringify(event);
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        client.send(payload);
      }
    }
  }

  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'accounts_list', accounts: accountManager.listAccounts() }));
  });

  return {
    server,
    wss,
    broadcast,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolve({ host, port }));
      });
    },
    close() {
      wss.close();
      server.close();
    },
  };
}
