import fs from 'node:fs';
import path from 'node:path';
import { lookupAudioSticker, lookupAudioStickerById } from './audio-sticker.js';

const MAX_MSGS_PER_CHAT = 400;
const MAX_RAW_MSGS = 1600;

function unwrapEphemeral(message, depth = 0) {
  if (!message || depth >= 12) return message || null;
  const wrappers = [
    'associatedChildMessage',
    'audioStickerMessage',
    'ephemeralMessage',
    'deviceSentMessage',
    'editedMessage',
    'documentWithCaptionMessage',

    'groupMentionedMessage',
    'spoilerMessage',
    'botInvokeMessage',
    'pollCreationOptionImageMessage',
    'questionMessage',
    'questionReplyMessage',
    'newsletterAdminProfileMessage',
  ];
  for (const key of wrappers) {
    const wrapped = message[key]?.message;
    if (wrapped) return unwrapEphemeral(wrapped, depth + 1);
  }
  return message;
}


function unwrapGroupStatus(message) {
  const wrapped = message?.groupStatusMessageV2?.message ||
    message?.groupStatusMessage?.message;
  return wrapped ? unwrapEphemeral(wrapped) : null;
}

function findAudioStickerPayload(message, depth = 0) {
  if (!message || typeof message !== 'object' || depth >= 12) return null;
  const audioWrapper = message.audioStickerMessage;
  if (audioWrapper) {
    const wrapped = audioWrapper.message || {};
    const nested = findAudioStickerPayload(wrapped, depth + 1);
    const sticker = wrapped.stickerMessage || nested?.sticker || message.stickerMessage || null;
    return {
      sticker,
      audio: sticker?.audioMessage || audioWrapper.audioMessage || nested?.audio || null,
      marked: true,
    };
  }
  for (const key of [
    'associatedChildMessage', 'ephemeralMessage', 'deviceSentMessage',
    'editedMessage', 'documentWithCaptionMessage', 'groupMentionedMessage',
  ]) {
    const nested = findAudioStickerPayload(message[key]?.message, depth + 1);
    if (nested?.marked) return { ...nested, sticker: nested.sticker || message.stickerMessage || null };
  }
  if (message.stickerMessage) {
    const sticker = message.stickerMessage;
    return {
      sticker,
      audio: sticker.audioMessage || null,
      marked: !!sticker.audioMessage,
    };
  }
  return null;
}

function extractContextInfo(inner) {
  if (!inner) return null;
  for (const key of Object.keys(inner)) {
    const val = inner[key];
    if (val && typeof val === 'object' && val.contextInfo) {
      return val.contextInfo;
    }
  }
  return null;
}

function readMusicMetadata(music) {
  if (!music || typeof music !== 'object') return null;
  const title = String(music.title || '').trim();
  const artist = String(music.author || music.authorName || music.artistAttribution || '').trim();
  const songId = music.songId ? String(music.songId) : null;
  if (!title && !artist && !songId) return null;
  return { title, artist, songId, explicit: !!music.isExplicit };
}

// Musik bawaan WhatsApp pada Status hanya membawa metadata (judul, artis, ID lagu);
// audionya diputar dari katalog WhatsApp dan tidak ikut terkirim ke perangkat tertaut.
function readStatusMusic(ctx, target) {
  for (const attribution of ctx?.statusAttributions || []) {
    const song = readMusicMetadata(attribution?.music);
    if (song) return song;
  }
  return readMusicMetadata(target?.musicMessage?.embeddedMusic) ||
    readMusicMetadata(target?.extendedTextMessage?.musicMetadata);
}

export function extractViewOncePayload(rawMessage) {
  if (!rawMessage) return null;
  let cur = unwrapEphemeral(rawMessage);
  let isViewOnce = false;
  for (let i = 0; i < 6 && cur; i++) {
    const hasVoWrapper = !!(cur.viewOnceMessage || cur.viewOnceMessageV2 || cur.viewOnceMessageV2Extension);
    const vo =
      cur.viewOnceMessage?.message ||
      cur.viewOnceMessageV2?.message ||
      cur.viewOnceMessageV2Extension?.message;
    if (vo) {
      isViewOnce = true;
      cur = unwrapEphemeral(vo);
      continue;
    }
    if (hasVoWrapper) {
      isViewOnce = true;
      cur = {};
      break;
    }
    if (
      cur.imageMessage?.viewOnce ||
      cur.videoMessage?.viewOnce ||
      cur.audioMessage?.viewOnce ||
      cur.documentMessage?.viewOnce
    ) {
      isViewOnce = true;
    }
    break;
  }
  return isViewOnce ? (cur || {}) : null;
}

export function extractQuotedViewOnce(rawMessage) {
  if (!rawMessage) return null;
  const inner = unwrapEphemeral(rawMessage);
  if (!inner) return null;
  const ctx = extractContextInfo(inner);
  if (!ctx?.stanzaId || !ctx?.quotedMessage) return null;
  const vo = extractViewOncePayload(ctx.quotedMessage);
  if (!vo || !(vo.imageMessage || vo.videoMessage || vo.audioMessage || vo.documentMessage)) {
    return null;
  }
  return {
    stanzaId: ctx.stanzaId,
    participant: ctx.participant || null,
    remoteJid: ctx.remoteJid || null,
    quotedMessage: ctx.quotedMessage,
  };
}

function summarizeQuoted(quotedMessage) {
  if (!quotedMessage) return null;
  const voInner = extractViewOncePayload(quotedMessage);
  if (voInner) {
    if (voInner.imageMessage) return `[Sekali Lihat · Foto] ${voInner.imageMessage.caption || ''}`.trim().slice(0, 120);
    if (voInner.videoMessage) return `[Sekali Lihat · Video] ${voInner.videoMessage.caption || ''}`.trim().slice(0, 120);
    if (voInner.audioMessage) return voInner.audioMessage.ptt ? '[Sekali Lihat · Voice Note]' : '[Sekali Lihat · Audio]';
    return '[Pesan sekali lihat]';
  }
  const inner = unwrapEphemeral(quotedMessage);
  if (!inner) return null;
  if (inner.conversation) return inner.conversation.slice(0, 120);
  if (inner.extendedTextMessage?.text) return inner.extendedTextMessage.text.slice(0, 120);
  if (inner.imageMessage) return `[Foto] ${inner.imageMessage.caption || ''}`.trim().slice(0, 120);
  if (inner.videoMessage) return `[Video] ${inner.videoMessage.caption || ''}`.trim().slice(0, 120);
  if (inner.stickerMessage) return '[Stiker]';
  if (inner.audioMessage) return inner.audioMessage.ptt ? '[Voice Note]' : '[Audio]';
  if (inner.documentMessage) return `[Dokumen] ${inner.documentMessage.fileName || ''}`.trim();
  if (inner.pollCreationMessage || inner.pollCreationMessageV2 || inner.pollCreationMessageV3) {
    const p = inner.pollCreationMessage || inner.pollCreationMessageV2 || inner.pollCreationMessageV3;
    return `[Poll] ${p.name || ''}`.trim().slice(0, 120);
  }
  return '[Pesan]';
}

function serializeMediaPointer(obj, dlType) {
  if (!obj || !(obj.mediaKey || obj.directPath || obj.url)) return null;
  const toB64 = (v) => (v == null ? null : typeof v === 'string' ? v : Buffer.from(v).toString('base64'));
  return {
    dlType,
    url: obj.url || null,
    directPath: obj.directPath || null,
    mediaKey: toB64(obj.mediaKey),
    fileSha256: toB64(obj.fileSha256),
    fileEncSha256: toB64(obj.fileEncSha256),
    mimetype: obj.mimetype || null,
  };
}

export function deserializeMediaPointer(ptr) {
  if (!ptr) return null;
  const toBuf = (v) => (typeof v === 'string' && v ? Buffer.from(v, 'base64') : undefined);
  return {
    url: ptr.url || undefined,
    directPath: ptr.directPath || undefined,
    mediaKey: toBuf(ptr.mediaKey),
    fileSha256: toBuf(ptr.fileSha256),
    fileEncSha256: toBuf(ptr.fileEncSha256),
    mimetype: ptr.mimetype || undefined,
  };
}

export function normalizeWAMessage(waMsg, { allowStatus = false } = {}) {
  if (!waMsg?.key?.remoteJid || !waMsg?.key?.id) return null;
  const jid = waMsg.key.remoteJid;
  if (jid === 'status@broadcast' && !allowStatus) return null;

  const rawInner = waMsg.message;
  const stubTypeNum = Number(waMsg.messageStubType);
  if ((!rawInner || Object.keys(rawInner).length === 0) && (waMsg.key?.isViewOnce || stubTypeNum === 74)) {
    const tsRaw = waMsg.messageTimestamp;
    const timestamp = typeof tsRaw === 'number'
      ? tsRaw * 1000
      : typeof tsRaw?.low === 'number'
        ? tsRaw.low * 1000
        : Date.now();
    return {
      id: waMsg.key.id,
      jid,
      fromMe: !!waMsg.key.fromMe,
      participant: waMsg.key.participantAlt || waMsg.key.participant || null,
      rawKey: null,
      pushName: waMsg.pushName || null,
      timestamp,
      type: 'view_once',
      text: stubTypeNum === 74
        ? 'Pesan sekali lihat telah dibuka'
        : 'Pesan sekali lihat · Hanya dapat dibuka di ponsel Anda',
      caption: '',
      mimetype: null,
      fileName: null,
      fileLength: null,
      isAnimated: false,
      hasAudio: false,
      ptt: false,
      duration: 0,
      viewOnce: true,
      hasMedia: false,
      mediaPtr: null,
      audioPtr: null,
      quoted: null,
      music: null,
      companion: false,
      association: null,
      reactions: {},
      starred: false,
      pinned: false,
      edited: false,
      deleted: false,
      poll: null,
      location: null,
      contacts: [],
      event: null,
      invite: null,
      status: waMsg.status ?? null,
      isGroupStatus: false,
      statusMention: null,
    };
  }
  if (!rawInner) return null;

  const inner = unwrapEphemeral(rawInner);
  if (!inner) return null;

  if (inner.reactionMessage || inner.protocolMessage || inner.pollUpdateMessage ||
    inner.senderKeyDistributionMessage) {
    if (Object.keys(inner).every((k) =>
      ['senderKeyDistributionMessage', 'messageContextInfo'].includes(k))) {
      return null;
    }
    if (inner.reactionMessage || inner.protocolMessage || inner.pollUpdateMessage) {
      return null;
    }
  }

  const tsRaw = waMsg.messageTimestamp;
  const timestamp = typeof tsRaw === 'number'
    ? tsRaw * 1000
    : typeof tsRaw?.low === 'number'
      ? tsRaw.low * 1000
      : Date.now();

  const voPayload = extractViewOncePayload(rawInner);
  const isViewOnce = !!voPayload;
  const groupStatusContent = unwrapGroupStatus(inner);
  const isGroupStatus = !!groupStatusContent || waMsg.isGroupStatus === true;
  const target = isViewOnce ? voPayload : (groupStatusContent || inner);
  if (target.secretEncryptedMessage) return null;
  const statusMention = target.groupStatusMentionMessage?.message?.protocolMessage;
  const isGroupStatusMention = !!statusMention?.key?.id;

  const ctx = extractContextInfo(target) || extractContextInfo(inner);
  const quoted = ctx?.stanzaId
    ? {
        id: ctx.stanzaId,
        participant: ctx.participant || null,
        text: summarizeQuoted(ctx.quotedMessage),
      }
    : null;

  const base = {
    id: waMsg.key.id,
    jid,
    fromMe: !!waMsg.key.fromMe,
    participant: waMsg.key.participantAlt || waMsg.key.participant || null,
    rawKey: jid === 'status@broadcast' ? {
      remoteJid: waMsg.key.remoteJid,
      id: waMsg.key.id,
      fromMe: !!waMsg.key.fromMe,
      participant: waMsg.key.participant || waMsg.key.participantAlt || null,
    } : null,
    pushName: waMsg.pushName || null,
    timestamp,
    type: 'text',
    text: '',
    caption: '',
    mimetype: null,
    fileName: null,
    fileLength: null,
    isAnimated: false,
    hasAudio: false,
    ptt: false,
    duration: 0,
    viewOnce: isViewOnce,
    hasMedia: false,
    mediaPtr: null,
    audioPtr: null,
    quoted,
    music: readStatusMusic(ctx, target),
    companion: false,
    association: null,
    reactions: {},
    starred: false,
    pinned: false,
    edited: false,
    deleted: false,
    poll: null,
    location: null,
    contacts: [],
    event: null,
    invite: null,
    status: waMsg.status ?? null,
    isGroupStatus,
    statusMention: isGroupStatusMention ? {
      statusId: statusMention.key.id,
      remoteJid: statusMention.key.remoteJid || 'status@broadcast',
    } : null,
  };

  if (isGroupStatusMention) {
    base.type = 'group_status_mention';
    base.text = 'Grup ini disebut dalam Status WhatsApp';
  } else if (target.conversation && !isViewOnce) {
    base.type = 'text';
    base.text = target.conversation;
  } else if (target.extendedTextMessage && !isViewOnce) {
    base.type = 'text';
    base.text = target.extendedTextMessage.text || '';
    const ext = target.extendedTextMessage;
    if (ext.title) {
      const thumb = ext.jpegThumbnail;
      base.linkPreview = {
        url: ext.matchedText || '',
        title: String(ext.title).slice(0, 200),
        description: String(ext.description || '').slice(0, 300),
        thumb: thumb?.length
          ? (typeof thumb === 'string' ? thumb : Buffer.from(thumb).toString('base64'))
          : '',
      };
    }
  } else if (target.imageMessage) {
    base.type = 'image';
    base.caption = target.imageMessage.caption || '';
    base.text = isViewOnce
      ? (base.caption ? `[Sekali Lihat · Foto] ${base.caption}` : '[Sekali Lihat · Foto]')
      : (base.caption || '[Foto]');
    base.mimetype = target.imageMessage.mimetype || 'image/jpeg';
    base.hasMedia = true;
    base.mediaPtr = serializeMediaPointer(target.imageMessage, 'image');
  } else if (target.videoMessage) {
    base.type = 'video';
    base.caption = target.videoMessage.caption || '';
    base.text = isViewOnce
      ? (base.caption ? `[Sekali Lihat · Video] ${base.caption}` : '[Sekali Lihat · Video]')
      : (base.caption || '[Video]');
    base.mimetype = target.videoMessage.mimetype || 'video/mp4';
    base.hasMedia = true;
    base.mediaPtr = serializeMediaPointer(target.videoMessage, 'video');
  } else if (target.stickerMessage || target.audioStickerMessage || findAudioStickerPayload(rawInner)) {
    const audioPayload = findAudioStickerPayload(rawInner);
    const sticker = target.stickerMessage || audioPayload?.sticker ||
      target.audioStickerMessage?.message?.stickerMessage;
    const audioObj = sticker?.audioMessage || audioPayload?.audio || null;
    if (!sticker) return null;
    base.type = 'sticker';
    base.hasAudio = !!(audioPayload?.marked || audioObj);
    base.text = base.hasAudio ? '[Audio Stiker]' : '[Stiker]';
    base.mimetype = sticker.mimetype || 'image/webp';
    base.isAnimated = !!sticker.isAnimated || base.hasAudio;
    base.hasMedia = true;
    base.mediaPtr = serializeMediaPointer(sticker, 'sticker');
    if (audioObj) base.audioPtr = serializeMediaPointer(audioObj, 'audio');
  } else if (target.audioMessage) {
    base.type = 'audio';
    base.ptt = !!target.audioMessage.ptt;
    base.duration = Number(target.audioMessage.seconds || 0) || 0;
    base.text = isViewOnce
      ? (base.ptt ? '[Sekali Lihat · Voice Note]' : '[Sekali Lihat · Audio]')
      : (base.ptt ? '[Voice Note]' : '[Audio]');
    base.mimetype = target.audioMessage.mimetype || 'audio/ogg';
    base.hasMedia = true;
    base.mediaPtr = serializeMediaPointer(target.audioMessage, 'audio');
  } else if (target.documentMessage) {
    base.type = 'document';
    base.fileName = target.documentMessage.fileName || 'dokumen';
    base.caption = target.documentMessage.caption || '';
    const prefix = isViewOnce ? '[Sekali Lihat · Dokumen]' : '[Dokumen]';
    base.text = base.caption ? `${prefix} ${base.fileName} — ${base.caption}` : `${prefix} ${base.fileName}`;
    base.mimetype = target.documentMessage.mimetype || 'application/octet-stream';
    base.fileLength = Number(target.documentMessage.fileLength || 0) || null;
    base.hasMedia = true;
    base.mediaPtr = serializeMediaPointer(target.documentMessage, 'document');
  } else if (isViewOnce) {
    base.type = 'view_once';
    base.text = 'Pesan sekali lihat (media sudah kedaluwarsa / tidak tersedia)';
    base.hasMedia = false;
  } else if (target.pollCreationMessage || target.pollCreationMessageV2 ||
    target.pollCreationMessageV3) {
    const p = target.pollCreationMessage || target.pollCreationMessageV2 ||
      target.pollCreationMessageV3;
    base.type = 'poll';
    base.text = `[Polling] ${p.name || ''}`.trim();
    base.poll = {
      name: p.name || 'Polling',
      selectableCount: p.selectableOptionsCount || 1,
      options: (p.options || []).map((o) => ({ name: o.optionName || '', votes: 0 })),
    };
  } else if (target.liveLocationMessage || target.locationMessage) {
    const loc = target.liveLocationMessage || target.locationMessage;
    base.type = target.liveLocationMessage ? 'live_location' : 'location';
    base.location = {
      latitude: Number(loc.degreesLatitude),
      longitude: Number(loc.degreesLongitude),
      name: loc.name || loc.address || '',
      address: loc.address || '',
      caption: loc.caption || '',
      isLive: !!target.liveLocationMessage,
      accuracy: Number(loc.accuracyInMeters || 0) || null,
      speed: Number(loc.speedInMps || 0) || null,
    };
    base.text = base.location.name || (base.location.isLive
      ? '[Lokasi langsung]' : '[Lokasi]');
  } else if (target.contactMessage || target.contactsArrayMessage) {
    const items = target.contactsArrayMessage?.contacts ||
      (target.contactMessage ? [target.contactMessage] : []);
    base.type = items.length > 1 ? 'contacts' : 'contact';
    base.contacts = items.map((item) => ({
      name: item.displayName || item.vcard?.match(/FN:(.+)/)?.[1] || 'Kontak',
      vcard: item.vcard || '',
    }));
    base.text = base.contacts.map((item) => item.name).join(', ');
  } else if (target.groupInviteMessage) {
    const invite = target.groupInviteMessage;
    base.type = 'group_invite';
    base.invite = {
      groupJid: invite.groupJid || null,
      code: invite.inviteCode || null,
      name: invite.groupName || 'Grup WhatsApp',
      caption: invite.caption || '',
    };
    base.text = '[Undangan Grup] ' + base.invite.name;
  } else if (target.eventMessage) {
    const event = target.eventMessage;
    base.type = 'event';
    base.event = {
      name: event.name || 'Acara',
      description: event.description || '',
      startTime: Number(event.startTime || 0) || null,
      location: event.location?.name || event.location?.address || '',
    };
    base.text = '[Acara] ' + base.event.name;
  } else if (target.buttonsResponseMessage || target.listResponseMessage ||
    target.templateButtonReplyMessage || target.interactiveResponseMessage) {
    const response = target.buttonsResponseMessage || target.listResponseMessage ||
      target.templateButtonReplyMessage || target.interactiveResponseMessage;
    let detail = response.selectedDisplayText || response.selectedButtonId ||
      response.singleSelectReply?.title || '';
    if (!detail && response.nativeFlowResponseMessage?.paramsJson) {
      try {
        const params = JSON.parse(response.nativeFlowResponseMessage.paramsJson);
        detail = params.id || params.title || params.text || '';
      } catch {}
    }
    base.type = 'interactive_reply';
    base.text = detail ? '[Balasan Interaktif] ' + detail : '[Balasan Interaktif]';
  } else if (target.listMessage || target.buttonsMessage || target.interactiveMessage) {
    const interactive = target.listMessage || target.buttonsMessage ||
      target.interactiveMessage;
    const content = interactive.header?.title || interactive.title ||
      interactive.body?.text || interactive.contentText || 'Pesan interaktif';
    base.type = 'interactive';
    base.text = String(content).slice(0, 1000);
    base.caption = interactive.footer?.text || interactive.description || '';
  } else if (target.productMessage) {
    const product = target.productMessage.product || {};
    base.type = 'product';
    base.text = product.title || product.description || 'Produk WhatsApp';
    base.caption = product.description || '';
  } else if (target.orderMessage) {
    const order = target.orderMessage;
    base.type = 'order';
    base.text = order.orderTitle || 'Pesanan WhatsApp';
    base.caption = order.itemCount != null ? String(order.itemCount) + ' item' : '';
  } else if (target.requestPhoneNumberMessage) {
    base.type = 'phone_request';
    base.text = 'Permintaan berbagi nomor telepon';
  } else if (target.albumMessage) {
    base.type = 'album';
    base.text = 'Album media';
  } else if (target.pollResultSnapshotMessage) {
    const snapshot = target.pollResultSnapshotMessage;
    base.type = 'poll_result';
    base.text = snapshot.name || 'Hasil polling';
    base.poll = {
      name: snapshot.name || 'Hasil polling',
      options: (snapshot.pollOptions || []).map((option) => ({
        name: option.name || '',
        votes: Number(option.votes || 0),
      })),
    };
  } else if (target.paymentInviteMessage || target.requestPaymentMessage ||
    target.declinePaymentRequestMessage || target.cancelPaymentRequestMessage) {
    base.type = 'payment';
    base.text = 'Pesan pembayaran WhatsApp';
  } else if (target.newsletterAdminInviteMessage) {
    base.type = 'newsletter_invite';
    base.text = 'Undangan admin channel';
  } else if (target.musicMessage) {
    // Musik WhatsApp berdiri sendiri: tampilkan sebagai kartu teks berisi judul & artis.
    const song = readMusicMetadata(target.musicMessage.embeddedMusic);
    base.type = 'text';
    base.music = song;
    base.text = song
      ? `Musik: ${song.title || 'Tanpa judul'}${song.artist ? ' - ' + song.artist : ''}`
      : '[Musik WhatsApp]';
  } else {
    base.type = 'unknown';
    const keys = Object.keys(target).filter((key) =>
      !['messageContextInfo', 'senderKeyDistributionMessage'].includes(key));
    base.text = keys.length ? '[Pesan WhatsApp: ' + keys.join(', ') + ']' :
      '[Pesan tidak didukung]';
    // Pesan pendamping tanpa isi (mis. unggahan ganda HD) bukan Status yang bisa dibuka.
    if (keys.length === 1 && keys[0] === 'associatedChildMessage' &&
      !target.associatedChildMessage?.message) {
      base.companion = true;
      const assoc = (rawInner.messageContextInfo || inner.messageContextInfo)?.messageAssociation;
      base.association = assoc ? {
        type: Number(assoc.associationType) || 0,
        parentId: assoc.parentMessageKey?.id || null,
      } : null;
    }
  }

  return base;
}

export class ChatStore {
  constructor(accountId, dataDir) {
    this.accountId = accountId;
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, `store-${accountId}.json`);
    this.chats = new Map();
    this.channels = new Map();
    this.communities = new Map();
    this.statuses = [];
    this.contacts = new Map();
    this.messages = new Map();
    this.rawMessages = new Map();
    this.lidToPn = new Map();
    this.waStickers = new Map();
    this.hiddenStickers = new Map();
    this.ownIds = new Set();
    this.ownName = '';
    this.removedIds = new Set();
    this.saveTimer = null;
    this.load();
  }

  load() {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (Array.isArray(data.chats)) {
        for (const c of data.chats) this.chats.set(c.id, c);
      }
      if (Array.isArray(data.channels)) {
        for (const ch of data.channels) this.channels.set(ch.id, ch);
      }
      if (Array.isArray(data.communities)) {
        for (const cm of data.communities) this.communities.set(cm.id, cm);
      }
      if (Array.isArray(data.statuses)) {
        const cutoff = Date.now() - 24 * 60 * 60 * 1000;
        this.statuses = data.statuses.filter((s) => (s.timestamp || 0) >= cutoff).slice(-100);
      }
      if (Array.isArray(data.contacts)) {
        for (const ct of data.contacts) this.contacts.set(ct.id, ct);
      }
      if (data.lidToPn && typeof data.lidToPn === 'object') {
        for (const [lid, pn] of Object.entries(data.lidToPn)) {
          this.lidToPn.set(lid, pn);
        }
      }
      if (data.hiddenStickers && typeof data.hiddenStickers === 'object') {
        this.hiddenStickers = new Map(Object.entries(data.hiddenStickers));
      }
      if (Array.isArray(data.waStickers)) {
        for (const st of data.waStickers) {
          if (st?.mediaKey && (st.url || st.directPath)) {
            this.upsertWaSticker(st);
          }
        }
      }
      if (Array.isArray(data.removedIds)) this.removedIds = new Set(data.removedIds);
      if (data.messages && typeof data.messages === 'object') {
        for (const [jid, list] of Object.entries(data.messages)) {
          if (Array.isArray(list)) {
            this.messages.set(jid, list.slice(-MAX_MSGS_PER_CHAT));
          }
        }
      }
      this.purgeCallMessages();
    } catch {
      // Ignore corrupt cache and start clean
    }
  }

  // Bersihkan catatan panggilan lama yang sudah tersimpan di disk.
  purgeCallMessages() {
    const isCall = (m) => m?.type === 'system' &&
      /^(Panggilan |Voice chat grup dimulai)/.test(m.text || '');
    for (const [jid, list] of this.messages.entries()) {
      const removed = list.filter(isCall);
      if (!removed.length) continue;
      const kept = list.filter((m) => !isCall(m));
      this.messages.set(jid, kept);
      const chat = this.chats.get(jid);
      if (chat && removed.some((m) => m.text === chat.lastMessageText)) {
        const last = kept[kept.length - 1];
        chat.lastMessageText = last?.text || '';
        if (last?.timestamp) chat.lastMessageTime = last.timestamp;
      }
    }
  }

  // Tambahkan penanda pengirim pesan terakhir ("Anda" / nama anggota grup).
  withPreview(chat) {
    let prefix = '';
    const list = this.messages.get(chat.id) || [];
    for (let i = list.length - 1; i >= 0 && chat.lastMessageText; i--) {
      const m = list[i];
      if (m.text !== chat.lastMessageText) continue;
      if (m.type !== 'system') {
        if (m.fromMe) prefix = 'Anda';
        else if (chat.id.endsWith('@g.us')) {
          prefix = this.enrichMessage({ ...m }).senderName || m.pushName || '';
        }
      }
      break;
    }
    return { ...chat, lastMessagePrefix: prefix };
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, 2000);
  }

  saveNow() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const msgObj = {};
      for (const [jid, list] of this.messages.entries()) {
        msgObj[jid] = list.slice(-MAX_MSGS_PER_CHAT);
      }
      const payload = {
        chats: Array.from(this.chats.values()),
        channels: Array.from(this.channels.values()),
        communities: Array.from(this.communities.values()),
        statuses: this.statuses.slice(-100),
        contacts: Array.from(this.contacts.values()),
        lidToPn: Object.fromEntries(this.lidToPn.entries()),
        waStickers: Array.from(this.waStickers.values()).slice(-200),
        hiddenStickers: Object.fromEntries(this.hiddenStickers),
        removedIds: Array.from(this.removedIds).slice(-5000),
        messages: msgObj,
      };
      fs.writeFileSync(this.filePath, JSON.stringify(payload), 'utf8');
    } catch {
      // Non-fatal
    }
  }

  clearDisk() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.chats.clear();
    this.channels.clear();
    this.communities.clear();
    this.statuses = [];
    this.contacts.clear();
    this.messages.clear();
    this.rawMessages.clear();
    this.lidToPn.clear();
    this.waStickers.clear();
    this.hiddenStickers.clear();
    if (fs.existsSync(this.filePath)) {
      try { fs.unlinkSync(this.filePath); } catch {}
    }
  }

  mapLidToPn(lid, pn) {
    if (!lid || !pn) return;
    const normLid = String(lid).includes('@') ? String(lid) : `${lid}@lid`;
    const cleanPn = String(pn).split(':')[0];
    const normPn = cleanPn.includes('@') ? cleanPn : `${cleanPn}@s.whatsapp.net`;
    if (this.lidToPn.get(normLid) === normPn) return;
    this.lidToPn.set(normLid, normPn);
    const chat = this.chats.get(normLid);
    if (chat) {
      chat.name = this.resolveName(normLid, chat.name);
    }
    this.scheduleSave();
  }

  upsertContact(contact) {
    if (!contact?.id) return;
    if (contact.lid && contact.id.endsWith('@s.whatsapp.net')) {
      this.mapLidToPn(contact.lid, contact.id);
    } else if (contact.phoneNumber && contact.id.endsWith('@lid')) {
      this.mapLidToPn(contact.id, contact.phoneNumber);
    }
    const keys = [contact.id];
    if (contact.lid && contact.lid !== contact.id) keys.push(contact.lid);
    if (contact.phoneNumber && contact.phoneNumber !== contact.id) keys.push(contact.phoneNumber);

    for (const key of keys) {
      const prev = this.contacts.get(key) || { id: key };
      const merged = {
        id: key,
        name: contact.name || prev.name || null,
        notify: contact.notify || prev.notify || null,
        verifiedName: contact.verifiedName || prev.verifiedName || null,
      };
      this.contacts.set(key, merged);
      const chat = this.chats.get(key);
      if (chat) {
        chat.name = this.resolveName(key, chat.name);
      }
    }
    this.scheduleSave();
  }

  resolveName(jid, fallback = null) {
    if (!jid) return '';
    if (jid === '0@s.whatsapp.net') return 'WhatsApp';
    if (jid === '13135550002@s.whatsapp.net') return 'Meta AI';

    const rawNum = jid.replace(/@(s\.whatsapp\.net|g\.us|lid|newsletter)$/, '');
    const isRealName = (val) => val && val !== jid && val !== rawNum && /[\p{L}\p{N}]/u.test(String(val));

    const ct = this.contacts.get(jid);
    if (isRealName(ct?.name)) return ct.name;
    if (isRealName(ct?.verifiedName)) return ct.verifiedName;
    if (isRealName(ct?.notify)) return ct.notify;

    // Baileys v7 LID <-> Phone Number bidirectional contact name resolution
    if (jid.endsWith('@lid') && this.lidToPn.has(jid)) {
      const pnJid = this.lidToPn.get(jid);
      const pnCt = this.contacts.get(pnJid);
      if (isRealName(pnCt?.name)) return pnCt.name;
      if (isRealName(pnCt?.verifiedName)) return pnCt.verifiedName;
      if (isRealName(pnCt?.notify)) return pnCt.notify;
    } else if (jid.endsWith('@s.whatsapp.net')) {
      for (const [lid, pn] of this.lidToPn.entries()) {
        if (pn === jid) {
          const lidCt = this.contacts.get(lid);
          if (isRealName(lidCt?.name)) return lidCt.name;
          if (isRealName(lidCt?.verifiedName)) return lidCt.verifiedName;
          if (isRealName(lidCt?.notify)) return lidCt.notify;
          break;
        }
      }
    }

    if (isRealName(fallback)) return fallback;

    const chat = this.chats.get(jid);
    if (isRealName(chat?.name)) return chat.name;

    // Fallback: check pushName from any received message in 1-on-1 / LID chat
    if (!jid.endsWith('@g.us')) {
      const list = this.messages.get(jid);
      if (list) {
        for (let i = list.length - 1; i >= 0; i--) {
          if (!list[i].fromMe && isRealName(list[i].pushName)) {
            return list[i].pushName;
          }
        }
      }
    }

    if (jid.endsWith('@lid') && this.lidToPn.has(jid)) {
      const pnNum = this.lidToPn.get(jid).replace(/@s\.whatsapp\.net$/, '');
      if (/^\d+$/.test(pnNum)) return `+${pnNum}`;
    }

    if (jid.endsWith('@s.whatsapp.net') && /^\d+$/.test(rawNum)) {
      return `+${rawNum}`;
    }
    if (jid.endsWith('@g.us')) {
      return `Grup ${rawNum.slice(-6)}`;
    }
    if (jid.endsWith('@newsletter')) {
      return `Saluran ${rawNum.slice(-6)}`;
    }
    return rawNum;
  }

  upsertChat(chat) {
    if (!chat?.id || chat.id === 'status@broadcast' || chat.id.endsWith('@broadcast')) return;
    if (chat.id.endsWith('@lid') && (chat.pnJid || chat.phoneNumber)) {
      this.mapLidToPn(chat.id, chat.pnJid || chat.phoneNumber);
    }
    if (chat.id.endsWith('@newsletter')) {
      const prevCh = this.channels.get(chat.id) || {
        id: chat.id,
        name: this.resolveName(chat.id, chat.name || chat.subject),
        lastMessageTime: 0,
        lastMessageText: '',
        unreadCount: 0,
      };
      const tsCh = chat.conversationTimestamp ? Number(chat.conversationTimestamp) * 1000 : prevCh.lastMessageTime;
      this.channels.set(chat.id, {
        ...prevCh,
        name: this.resolveName(chat.id, chat.name || chat.subject || prevCh.name),
        lastMessageTime: Math.max(prevCh.lastMessageTime || 0, tsCh || 0),
        unreadCount: typeof chat.unreadCount === 'number' ? Math.max(0, chat.unreadCount) : prevCh.unreadCount,
      });
      this.scheduleSave();
      return;
    }
    const rawName = chat.name || chat.subject || chat.displayName || null;
    const prev = this.chats.get(chat.id) || {
      id: chat.id,
      name: this.resolveName(chat.id, rawName),
      unreadCount: 0,
      lastMessageTime: 0,
      lastMessageText: '',
      isGroup: chat.id.endsWith('@g.us'),
      archived: false,
      pinned: false,
    };
    const ts = chat.conversationTimestamp
      ? Number(chat.conversationTimestamp) * 1000
      : prev.lastMessageTime;
    const archivedVal = typeof chat.archived === 'boolean'
      ? chat.archived
      : typeof chat.archive === 'boolean'
        ? chat.archive
        : !!prev.archived;
    const merged = {
      ...prev,
      name: this.resolveName(chat.id, rawName || prev.name),
      unreadCount: typeof chat.unreadCount === 'number' ? Math.max(0, chat.unreadCount) : prev.unreadCount,
      lastMessageTime: Math.max(prev.lastMessageTime || 0, ts || 0),
      isGroup: chat.id.endsWith('@g.us'),
      archived: archivedVal,
      pinned: typeof chat.pin === 'number' ? chat.pin > 0 : !!prev.pinned,
    };
    this.chats.set(chat.id, merged);
    this.scheduleSave();
  }

  setChatArchived(jid, archived) {
    const chat = this.chats.get(jid);
    if (!chat) return null;
    chat.archived = !!archived;
    this.scheduleSave();
    return chat;
  }

  setChatPinned(jid, pinned) {
    const chat = this.chats.get(jid);
    if (!chat) return null;
    chat.pinned = !!pinned;
    chat.pinnedAt = pinned ? Date.now() : 0;
    this.scheduleSave();
    return chat;
  }

  setChatEphemeral(jid, seconds) {
    const chat = this.chats.get(jid);
    if (!chat) return null;
    chat.ephemeral = Number(seconds) || 0;
    this.scheduleSave();
    return chat;
  }

  setChatMuted(jid, muteUntil) {
    const chat = this.chats.get(jid);
    if (!chat) return null;
    chat.muteUntil = muteUntil ? Number(muteUntil) : 0;
    this.scheduleSave();
    return chat;
  }

  setChatUnread(jid, unread) {
    const chat = this.chats.get(jid);
    if (!chat) return null;
    chat.unreadCount = unread ? Math.max(1, chat.unreadCount || 0) : 0;
    this.scheduleSave();
    return chat;
  }

  setChatFavorite(jid, favorite) {
    const chat = this.chats.get(jid);
    if (!chat) return null;
    chat.favorite = !!favorite;
    this.scheduleSave();
    return chat;
  }

  toggleChatList(jid, listName) {
    const chat = this.chats.get(jid);
    if (!chat || !listName) return null;
    const clean = String(listName).trim().slice(0, 40);
    if (!clean) return chat;
    const prev = Array.isArray(chat.lists) ? chat.lists : [];
    if (prev.includes(clean)) {
      chat.lists = prev.filter((x) => x !== clean);
    } else {
      chat.lists = [...prev, clean];
    }
    this.scheduleSave();
    return chat;
  }

  clearChatMessages(jid) {
    this.messages.set(jid, []);
    const chat = this.chats.get(jid);
    if (chat) {
      chat.lastMessageText = '';
      chat.unreadCount = 0;
    }
    for (const k of Array.from(this.rawMessages.keys())) {
      if (k.startsWith(`${jid}::`)) this.rawMessages.delete(k);
    }
    this.scheduleSave();
    return chat || null;
  }

  deleteChat(jid) {
    this.chats.delete(jid);
    this.messages.delete(jid);
    for (const k of Array.from(this.rawMessages.keys())) {
      if (k.startsWith(`${jid}::`)) this.rawMessages.delete(k);
    }
    this.scheduleSave();
    return true;
  }

  upsertCommunity(meta) {
    if (!meta?.id) return;
    this.communities.set(meta.id, {
      id: meta.id,
      subject: meta.subject || this.resolveName(meta.id),
      desc: meta.desc || '',
      size: meta.size || (meta.participants?.length || 0),
      isCommunity: !!meta.isCommunity,
      linkedParent: meta.linkedParent || null,
    });
    this.scheduleSave();
  }

  getChannels() {
    return Array.from(this.channels.values())
      .map((c) => ({ ...c, name: this.resolveName(c.id, c.name) }))
      .sort((a, b) => (b.lastMessageTime || 0) - (a.lastMessageTime || 0));
  }

  getCommunities() {
    return Array.from(this.communities.values())
      .sort((a, b) => (a.subject || '').localeCompare(b.subject || ''));
  }

  // Catatan diagnostik ringan untuk Status yang membawa musik / pesan pendamping /
  // format yang belum dikenali. Dipakai untuk melihat struktur asli dari WhatsApp.
  dumpStatusDebug(waMsg, norm) {
    if (!norm || !(norm.music || norm.companion || norm.type === 'unknown')) return;
    try {
      const file = path.join(this.dataDir, 'status-debug.jsonl');
      try {
        if (fs.existsSync(file) && fs.statSync(file).size > 262144) return;
      } catch {}
      const keys = Object.keys(waMsg.message || {})
        .filter((key) => key !== 'senderKeyDistributionMessage');
      const entry = {
        at: new Date().toISOString(),
        id: waMsg.key?.id || null,
        participant: waMsg.key?.participant || null,
        type: norm.type,
        keys,
        association: norm.association || null,
        music: norm.music || null,
      };
      fs.appendFileSync(file, JSON.stringify(entry) + '\n');
    } catch {}
  }

  enrichStatus(s) {
    if (!s) return s;
    const viewers = s.viewers && typeof s.viewers === 'object' ? s.viewers : {};
    const likes = s.likes && typeof s.likes === 'object' ? s.likes : {};
    const allJids = new Set([...Object.keys(viewers), ...Object.keys(likes)]);
    const viewerList = Array.from(allJids)
      .filter((j) => j && !this.isOwnJid(j))
      .map((j) => {
        const v = viewers[j] || null;
        const l = likes[j] || null;
        return {
          jid: j,
          name: this.resolveName(j),
          ts: Math.max(Number(v?.ts || 0), Number(l?.ts || 0)),
          liked: !!l,
          emoji: l?.emoji || null,
        };
      })
      .sort((a, b) => {
        if (a.liked !== b.liked) return a.liked ? -1 : 1;
        return (b.ts || 0) - (a.ts || 0);
      });
    return {
      ...s,
      senderName: s.fromMe ? 'Status saya' : this.resolveName(s.participant || s.jid, s.pushName),
      viewCount: viewerList.length,
      likeCount: viewerList.filter((v) => v.liked).length,
      viewerList,
    };
  }

  recordStatusView(msgId, viewerJid, ts = Date.now()) {
    if (!msgId || !viewerJid || this.isOwnJid(viewerJid)) return null;
    const s = this.statuses.find((item) => item.id === msgId);
    if (!s) return null;
    const normJid = this.lidToPn.get(viewerJid) || viewerJid;
    if (this.isOwnJid(normJid)) return null;
    s.viewers = s.viewers && typeof s.viewers === 'object' ? s.viewers : {};
    const prev = s.viewers[normJid];
    const nextTs = Number(ts) || Date.now();
    if (!prev || nextTs > (prev.ts || 0)) {
      s.viewers[normJid] = { ts: nextTs };
      this.scheduleSave();
    }
    return this.enrichStatus(s);
  }

  recordStatusLike(msgId, likerJid, emoji, ts = Date.now()) {
    if (!msgId || !likerJid || this.isOwnJid(likerJid)) return null;
    const s = this.statuses.find((item) => item.id === msgId);
    if (!s) return null;
    const normJid = this.lidToPn.get(likerJid) || likerJid;
    if (this.isOwnJid(normJid)) return null;
    s.likes = s.likes && typeof s.likes === 'object' ? s.likes : {};
    s.viewers = s.viewers && typeof s.viewers === 'object' ? s.viewers : {};
    const nextTs = Number(ts) || Date.now();
    if (!emoji) {
      delete s.likes[normJid];
    } else {
      s.likes[normJid] = { emoji: String(emoji), ts: nextTs };
      if (!s.viewers[normJid] || nextTs > (s.viewers[normJid].ts || 0)) {
        s.viewers[normJid] = { ts: nextTs };
      }
    }
    this.scheduleSave();
    return this.enrichStatus(s);
  }

  getStatuses() {
    let recovered = false;
    for (let i = 0; i < this.statuses.length; i++) {
      const status = this.statuses[i];
      if (status.type !== 'unknown') continue;
      const raw = this.rawMessages.get(`status@broadcast::${status.id}`);
      if (!raw) continue;
      const normalized = normalizeWAMessage(raw, { allowStatus: true });
      if (normalized && normalized.type !== 'unknown') {
        this.statuses[i] = {
          ...normalized,
          viewers: status.viewers || {},
          likes: status.likes || {},
        };
        recovered = true;
      }
    }
    if (recovered) this.scheduleSave();
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    this.statuses = this.statuses.filter((s) => (s.timestamp || 0) >= cutoff &&
      !s.companion &&
      !(s.type === 'unknown' && s.text === '[Pesan WhatsApp: associatedChildMessage]'));
    return this.statuses
      .slice()
      .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
      .map((s) => this.enrichStatus(s));
  }

  removeStatus(msgId) {
    const before = this.statuses.length;
    this.statuses = this.statuses.filter((s) => s.id !== msgId);
    this.rawMessages.delete(`status@broadcast::${msgId}`);
    if (this.statuses.length !== before) {
      this.scheduleSave();
      return true;
    }
    return false;
  }

  storeRawMessage(waMsg) {
    if (!waMsg?.key?.remoteJid || !waMsg?.key?.id) return;
    const rawKey = `${waMsg.key.remoteJid}::${waMsg.key.id}`;
    this.rawMessages.set(rawKey, waMsg);
    if (this.rawMessages.size > MAX_RAW_MSGS) {
      const oldestKey = this.rawMessages.keys().next().value;
      if (oldestKey) this.rawMessages.delete(oldestKey);
    }
  }

  getRawMessage(jid, msgId) {
    const raw = this.rawMessages.get(`${jid}::${msgId}`);
    if (raw) return raw;
    const cached = (this.messages.get(jid) || []).find((item) => item.id === msgId);
    if (!cached) return null;
    const text = cached.text || cached.caption || ({
      image: '[Foto]',
      video: '[Video]',
      audio: cached.ptt ? '[Voice Note]' : '[Audio]',
      sticker: '[Stiker]',
      document: '[Dokumen]',
    }[cached.type] || '[Pesan]');
    return {
      key: {
        remoteJid: jid,
        id: cached.id,
        fromMe: !!cached.fromMe,
        ...(cached.participant ? { participant: cached.participant } : {}),
      },
      messageTimestamp: Math.floor((cached.timestamp || Date.now()) / 1000),
      pushName: cached.pushName || undefined,
      message: { conversation: String(text).slice(0, 4000) },
    };
  }

  formatGroupStubMessage(waMsg) {
    const stub = Number(waMsg?.messageStubType);
    if (!stub) return null;
    const rawParams = Array.isArray(waMsg.messageStubParameters) ? waMsg.messageStubParameters : [];
    const resolveParamJid = (p) => {
      if (!p) return null;
      if (typeof p === 'string' && p.startsWith('{')) {
        try {
          const obj = JSON.parse(p);
          const target = obj.phoneNumber || obj.id || obj.jid || obj.lid;
          if (target) {
            if (obj.lid && obj.phoneNumber) this.mapLidToPn(obj.lid, obj.phoneNumber);
            return this.isOwnJid(target) ? 'Anda' : this.resolveName(target);
          }
        } catch {}
      }
      if (typeof p === 'string' && (p.includes('@') || /^\d{7,20}$/.test(p))) {
        return this.isOwnJid(p) ? 'Anda' : this.resolveName(p);
      }
      return String(p);
    };

    const actorJid = waMsg.key?.fromMe ? null : (waMsg.key?.participantAlt || waMsg.key?.participant || waMsg.participant || null);
    const actor = waMsg.key?.fromMe ? 'Anda' : (actorJid ? (this.isOwnJid(actorJid) ? 'Anda' : this.resolveName(actorJid)) : null);
    const names = rawParams.map(resolveParamJid).filter(Boolean);
    const targetList = names.join(', ') || 'Anggota';

    switch (stub) {
      case 20: return actor ? `${actor} membuat grup ini` : 'Grup dibuat';
      case 21: return actor ? `${actor} mengubah subjek grup menjadi "${rawParams[0] || ''}"` : `Subjek grup diubah menjadi "${rawParams[0] || ''}"`;
      case 22: return actor ? `${actor} mengubah ikon grup` : 'Ikon grup diubah';
      case 23: return actor ? `${actor} menyetel ulang tautan undangan grup` : 'Tautan undangan grup disetel ulang';
      case 24: return actor ? `${actor} mengubah deskripsi grup` : 'Deskripsi grup diubah';
      case 25: {
        const locked = rawParams[0] === 'on';
        return actor
          ? `${actor} mengubah pengaturan grup: ${locked ? 'hanya admin' : 'semua anggota'} yang dapat mengedit info grup`
          : `Pengaturan info grup diubah (${locked ? 'hanya admin' : 'semua anggota'})`;
      }
      case 26: {
        const ann = rawParams[0] === 'on';
        return actor
          ? `${actor} mengubah pengaturan kirim pesan: ${ann ? 'hanya admin' : 'semua anggota'}`
          : `Pengaturan kirim pesan diubah (${ann ? 'hanya admin' : 'semua anggota'})`;
      }
      case 27: return actor && actor !== targetList ? `${actor} menambahkan ${targetList}` : `${targetList} bergabung ke grup`;
      case 28: return actor && actor !== targetList ? `${actor} mengeluarkan ${targetList}` : `${targetList} dikeluarkan dari grup`;
      case 29: return actor ? `${actor} menjadikan ${targetList} admin grup` : `${targetList} sekarang menjadi admin grup`;
      case 30: return actor ? `${actor} mencabut status admin ${targetList}` : `${targetList} bukan lagi admin grup`;
      case 31: return `${targetList} bergabung menggunakan tautan undangan grup`;
      case 32: return `${targetList} keluar dari grup`;
      case 33: return `${names[0] || 'Anggota'} mengganti nomor teleponnya`;
      case 71:
      case 140:
      case 141:
      case 151:
        return `${targetList} bergabung ke grup`;
      default:
        return null;
    }
  }

  addSystemMessage(jid, text, {
    id = null,
    timestamp = Date.now(),
    systemKind = null,
  } = {}) {
    if (!jid || !text) return null;
    let list = this.messages.get(jid);
    if (!list) {
      list = [];
      this.messages.set(jid, list);
    }
    const msgId = id || `sys_${timestamp}_${Math.random().toString(36).slice(2, 8)}`;
    const isMembershipEvent = /(?:keluar dari grup|bergabung ke grup)$/.test(text);
    const dedupeWindow = isMembershipEvent ? 30000 : 5000;
    const duplicate = list.find((m) =>
      m.id === msgId ||
      (m.type === 'system' && m.text === text &&
        Math.abs((m.timestamp || 0) - timestamp) < dedupeWindow)
    );
    if (duplicate) return null;

    const msg = {
      id: msgId,
      jid,
      fromMe: false,
      participant: null,
      pushName: null,
      timestamp,
      type: 'system',
      systemKind,
      text,
      caption: '',
      mimetype: null,
      fileName: null,
      fileLength: null,
      isAnimated: false,
      ptt: false,
      duration: 0,
      viewOnce: false,
      hasMedia: false,
      mediaPtr: null,
      audioPtr: null,
      quoted: null,
      reactions: {},
      starred: false,
      pinned: false,
      edited: false,
      deleted: false,
      poll: null,
      status: null,
    };


    list.push(msg);
    list.sort((a, b) => a.timestamp - b.timestamp);
    if (list.length > MAX_MSGS_PER_CHAT) list.splice(0, list.length - MAX_MSGS_PER_CHAT);

    const prevChat = this.chats.get(jid) || {
      id: jid,
      name: this.resolveName(jid),
      unreadCount: 0,
      lastMessageTime: 0,
      lastMessageText: '',
      isGroup: jid.endsWith('@g.us'),
      archived: false,
      pinned: false,
    };
    if (timestamp >= (prevChat.lastMessageTime || 0)) {
      prevChat.lastMessageTime = timestamp;
      prevChat.lastMessageText = text;
    }
    this.chats.set(jid, prevChat);
    this.scheduleSave();
    return { kind: 'message', message: msg, chat: { ...prevChat, name: this.resolveName(jid, prevChat.name) } };
  }

  addMessage(waMsg, { incrementUnread = false, captureDeleted = false, captureEdited = false } = {}) {
    if (!waMsg?.key?.remoteJid || !waMsg?.key?.id) return null;
    // Pesan yang dihapus dari tab Media tidak boleh muncul lagi saat sinkron riwayat.
    if (this.removedIds.has(`${waMsg.key.remoteJid}::${waMsg.key.id}`)) return null;
    const jid = waMsg.key.remoteJid;
    if (jid.endsWith('@lid') && waMsg.key.remoteJidAlt?.endsWith('@s.whatsapp.net')) {
      this.mapLidToPn(jid, waMsg.key.remoteJidAlt);
    }
    if (jid.endsWith('@lid') && waMsg.key.fromMe && waMsg.userReceipt?.[0]?.userJid?.endsWith('@s.whatsapp.net')) {
      this.mapLidToPn(jid, waMsg.userReceipt[0].userJid);
    }
    if (waMsg.key.participant?.endsWith('@lid') && waMsg.key.participantAlt?.endsWith('@s.whatsapp.net')) {
      this.mapLidToPn(waMsg.key.participant, waMsg.key.participantAlt);
    }


    if (jid === 'status@broadcast') {
      const statusInner = unwrapEphemeral(waMsg.message);
      if (statusInner?.reactionMessage?.key?.id) {
        const liker = waMsg.key.participantAlt || waMsg.key.participant || waMsg.key.remoteJid;
        const updated = this.recordStatusLike(
          statusInner.reactionMessage.key.id,
          liker,
          statusInner.reactionMessage.text || ''
        );
        return updated ? { kind: 'status', status: updated } : null;
      }
      const normStatus = normalizeWAMessage(waMsg, { allowStatus: true });
      if (!normStatus) return null;
      this.dumpStatusDebug(waMsg, normStatus);
      // Pesan pendamping (mis. unggahan ganda HD) tidak berisi konten yang bisa
      // ditampilkan; jangan dijadikan entri Status terpisah.
      if (normStatus.companion) return null;
      this.storeRawMessage(waMsg);
      const viewers = {};
      if (Array.isArray(waMsg.userReceipt)) {
        for (const r of waMsg.userReceipt) {
          const rJid = r?.userJid;
          const rTs = Number(r?.readTimestamp || r?.playedTimestamp || 0);
          if (rJid && rTs > 0 && !this.isOwnJid(rJid)) {
            const normJid = this.lidToPn.get(rJid) || rJid;
            if (!this.isOwnJid(normJid)) viewers[normJid] = { ts: rTs * 1000 };
          }
        }
      }
      const existsIdx = this.statuses.findIndex((s) => s.id === normStatus.id);
      let savedStatus;
      if (existsIdx === -1) {
        savedStatus = { ...normStatus, viewers, likes: {} };
        this.statuses.push(savedStatus);
        if (this.statuses.length > 100) this.statuses.splice(0, this.statuses.length - 100);
        this.scheduleSave();
      } else {
        const prev = this.statuses[existsIdx];
        const mergedViewers = { ...(prev.viewers || {}), ...viewers };
        const mergedLikes = { ...(prev.likes || {}) };
        if (prev.type === 'unknown' && normStatus.type !== 'unknown') {
          savedStatus = { ...normStatus, viewers: mergedViewers, likes: mergedLikes };
        } else {
          savedStatus = { ...prev, viewers: mergedViewers, likes: mergedLikes };
        }
        this.statuses[existsIdx] = savedStatus;
        this.scheduleSave();
      }
      return { kind: 'status', status: this.enrichStatus(savedStatus) };
    }
    if (jid.endsWith('@broadcast')) return null;

    const inner = unwrapEphemeral(waMsg.message);
    const isStubViewOnce = !!(waMsg.key?.isViewOnce || Number(waMsg.messageStubType) === 74);
    if (!inner && !isStubViewOnce) {
      if (waMsg.messageStubType) {
        const stubText = this.formatGroupStubMessage(waMsg);
        if (stubText) {
          const tsRaw = waMsg.messageTimestamp;
          const ts = typeof tsRaw === 'number'
            ? tsRaw * 1000
            : typeof tsRaw?.low === 'number'
              ? tsRaw.low * 1000
              : Date.now();
          return this.addSystemMessage(jid, stubText, {
            id: waMsg.key?.id,
            timestamp: ts,
          });
        }
      }
      return null;
    }

    // Panggilan / voice chat tidak dicatat ke chat dan tidak memicu notifikasi.
    if (inner && (inner.call || inner.bcallMessage || inner.callLogMesssage ||
      inner.scheduledCallCreationMessage)) {
      return null;
    }

    if (inner?.reactionMessage?.key?.id) {
      const targetId = inner.reactionMessage.key.id;
      const emoji = inner.reactionMessage.text || '';
      if (inner.reactionMessage.key.remoteJid === 'status@broadcast') {
        const liker = waMsg.key.participantAlt || waMsg.key.participant || jid;
        const updated = this.recordStatusLike(targetId, liker, emoji);
        return updated ? { kind: 'status', status: updated } : null;
      }
      const sender = waMsg.key.fromMe ? 'me' : (waMsg.key.participant || jid);
      const updated = this.applyReaction(jid, targetId, sender, emoji);
      return updated ? { kind: 'update', message: updated } : null;
    }

    if (inner?.protocolMessage) {
      const pm = inner.protocolMessage;
      if (pm.type === 0 && pm.key?.id) {
        const updated = this.markDeleted(jid, pm.key.id, captureDeleted);
        return updated ? { kind: 'update', message: updated } : null;
      }
      if (pm.type === 14 && pm.key?.id && pm.editedMessage) {
        const updated = this.applyMessageContent(
          jid, pm.key.id, pm.editedMessage, captureEdited
        );
        return updated ? { kind: 'update', message: updated } : null;
      }
      return null;
    }

    const norm = normalizeWAMessage(waMsg);
    if (!norm) return null;
    this.storeRawMessage(waMsg);

    if (norm.type === 'sticker' && norm.mediaPtr?.mediaKey) {
      this.upsertWaSticker({
        url: norm.mediaPtr.url,
        directPath: norm.mediaPtr.directPath,
        mediaKey: norm.mediaPtr.mediaKey,
        fileSha256: norm.mediaPtr.fileSha256,
        fileEncSha256: norm.mediaPtr.fileEncSha256,
        mimetype: norm.mimetype || 'image/webp',
        isAnimated: !!norm.isAnimated,
        audioPtr: norm.audioPtr || null,
        hasAudio: !!norm.hasAudio || !!norm.audioPtr,
        source: norm.fromMe ? 'sent' : 'chat',
        timestamp: norm.timestamp || Date.now(),
      });
    }

    if (norm.pushName && !norm.fromMe && !jid.endsWith('@g.us')) {
      this.upsertContact({ id: jid, notify: norm.pushName });
    }

    let list = this.messages.get(jid);
    if (!list) {
      list = [];
      this.messages.set(jid, list);
    }

    const existingIdx = list.findIndex((m) => m.id === norm.id);
    let savedMsg = norm;
    if (existingIdx !== -1) {
      const prevMsg = list[existingIdx];
      const keepPrevViewOnce = !!(prevMsg.viewOnce && prevMsg.hasMedia && !norm.hasMedia);
      savedMsg = keepPrevViewOnce
        ? {
            ...norm,
            type: prevMsg.type,
            text: prevMsg.text,
            caption: prevMsg.caption,
            mimetype: prevMsg.mimetype,
            fileName: prevMsg.fileName,
            fileLength: prevMsg.fileLength,
            ptt: prevMsg.ptt,
            viewOnce: true,
            hasMedia: true,
            mediaPtr: prevMsg.mediaPtr,
            reactions: prevMsg.reactions,
          }
        : { ...prevMsg, ...norm, reactions: prevMsg.reactions };
      list[existingIdx] = savedMsg;
    } else {
      list.push(norm);
      list.sort((a, b) => a.timestamp - b.timestamp);
      if (list.length > MAX_MSGS_PER_CHAT) {
        list.splice(0, list.length - MAX_MSGS_PER_CHAT);
      }
    }

    if (jid.endsWith('@newsletter')) {
      const prevCh = this.channels.get(jid) || {
        id: jid,
        name: this.resolveName(jid, savedMsg.pushName),
        unreadCount: 0,
        lastMessageTime: 0,
        lastMessageText: '',
      };
      if (savedMsg.timestamp >= (prevCh.lastMessageTime || 0)) {
        prevCh.lastMessageTime = savedMsg.timestamp;
        prevCh.lastMessageText = savedMsg.text;
      }
      if (incrementUnread && !savedMsg.fromMe) {
        prevCh.unreadCount = (prevCh.unreadCount || 0) + 1;
      }
      this.channels.set(jid, prevCh);
      this.scheduleSave();
      return { kind: 'message', message: savedMsg, chat: prevCh };
    }

    const prevChat = this.chats.get(jid) || {
      id: jid,
      name: this.resolveName(jid, savedMsg.pushName),
      unreadCount: 0,
      lastMessageTime: 0,
      lastMessageText: '',
      isGroup: jid.endsWith('@g.us'),
      archived: false,
      pinned: false,
    };
    if (savedMsg.timestamp >= (prevChat.lastMessageTime || 0)) {
      prevChat.lastMessageTime = savedMsg.timestamp;
      prevChat.lastMessageText = savedMsg.text;
    }
    if (savedMsg.fromMe) {
      prevChat.unreadCount = 0;
    } else if (incrementUnread) {
      prevChat.unreadCount = (prevChat.unreadCount || 0) + 1;
    }
    if (savedMsg.participant && savedMsg.pushName && !savedMsg.fromMe) {
      this.upsertContact({ id: savedMsg.participant, notify: savedMsg.pushName });
    }
    savedMsg.senderName = savedMsg.fromMe ? 'Anda' : this.resolveName(savedMsg.participant || jid, savedMsg.pushName);
    prevChat.name = this.resolveName(jid, prevChat.name);
    this.chats.set(jid, prevChat);
    this.scheduleSave();

    return { kind: 'message', message: savedMsg, chat: prevChat };
  }
  upgradeViewOnceFromQuoted(jid, msgId, quotedMessage) {
    if (!jid || !msgId || !quotedMessage) return null;
    const list = this.messages.get(jid);
    if (!list) return null;
    const msg = list.find((item) => item.id === msgId);
    if (!msg) return null;
    if (msg.hasMedia && msg.mediaPtr) return null;

    const syntheticWaMsg = {
      key: {
        remoteJid: jid,
        id: msgId,
        fromMe: !!msg.fromMe,
        ...(msg.participant ? { participant: msg.participant } : {}),
      },
      messageTimestamp: Math.floor((msg.timestamp || Date.now()) / 1000),
      pushName: msg.pushName || null,
      message: quotedMessage,
    };
    const norm = normalizeWAMessage(syntheticWaMsg);
    if (!norm || !norm.viewOnce || !norm.hasMedia) return null;

    this.storeRawMessage(syntheticWaMsg);
    Object.assign(msg, {
      type: norm.type,
      text: norm.text,
      caption: norm.caption,
      mimetype: norm.mimetype,
      fileName: norm.fileName,
      fileLength: norm.fileLength,
      ptt: norm.ptt,
      duration: norm.duration,
      viewOnce: true,
      hasMedia: true,
      mediaPtr: norm.mediaPtr,
    });
    this.scheduleSave();
    return this.enrichMessage(msg);
  }

  applyReaction(jid, msgId, sender, emoji) {
    const list = this.messages.get(jid);
    if (!list) return null;
    const msg = list.find((item) => item.id === msgId);
    if (!msg) return null;
    msg.reactions ||= {};
    if (!emoji) delete msg.reactions[sender];
    else msg.reactions[sender] = emoji;
    this.scheduleSave();
    return msg;
  }

  applyMessageContent(jid, msgId, content, captureHistory = false) {
    const list = this.messages.get(jid);
    if (!list) return null;
    const msg = list.find((item) => item.id === msgId);
    if (!msg || !content) return null;
    const normalized = normalizeWAMessage({
      key: {
        remoteJid: jid,
        id: msgId,
        fromMe: !!msg.fromMe,
        ...(msg.participant ? { participant: msg.participant } : {}),
      },
      messageTimestamp: Math.floor((msg.timestamp || Date.now()) / 1000),
      pushName: msg.pushName || null,
      message: content,
    });
    if (!normalized) return null;
    if (captureHistory) {
      msg.revisionHistory ||= [];
      msg.revisionHistory.push({
        text: String(msg.text || ''),
        timestamp: Date.now(),
      });
      msg.revisionHistory = msg.revisionHistory.slice(-20);
    }
    const history = msg.revisionHistory;
    const reactions = msg.reactions;
    const starred = msg.starred;
    const pinned = msg.pinned;
    Object.assign(msg, normalized, {
      edited: true,
      revisionHistory: history,
      reactions,
      starred,
      pinned,
    });
    const chat = this.chats.get(jid);
    if (chat && list[list.length - 1]?.id === msgId) {
      chat.lastMessageText = msg.text;
    }
    this.scheduleSave();
    return msg;
  }

  applyEdit(jid, msgId, newText, captureHistory = false) {
    return this.applyMessageContent(
      jid, msgId, { conversation: newText }, captureHistory
    );
  }

  getGalleryItems() {
    const items = [];
    for (const [jid, list] of this.messages.entries()) {
      if (jid === 'status@broadcast') continue;
      const chatName = this.chats.get(jid)?.name || this.resolveName(jid);
      for (const m of list) {
        if (m.deleted || m.viewOnce || m.type === 'system') continue;
        const caption = m.caption || '';
        const base = {
          jid,
          id: m.id,
          chatName,
          senderName: m.fromMe ? 'Anda' : this.resolveName(m.participant || jid, m.pushName),
          timestamp: m.timestamp || 0,
          type: m.type,
          mimetype: m.mimetype || null,
          fileName: m.fileName || null,
          size: Number(m.fileLength) || 0,
          caption,
        };
        if (m.hasMedia && ['image', 'video', 'audio'].includes(m.type)) items.push({ ...base, kind: 'media' });
        if (m.hasMedia && m.type === 'document') items.push({ ...base, kind: 'doc' });
        const body = m.type === 'text' ? (m.text || '') : caption;
        const found = body.match(/\bhttps?:\/\/[^\s<>"']+/i);
        if (found) items.push({ ...base, kind: 'link', url: found[0].replace(/[.,;:!?)\]]+$/, '') });
      }
    }
    return items;
  }

  removeLocalMessages(items) {
    const byJid = new Map();
    for (const { jid, id } of items) {
      if (!jid || !id) continue;
      if (!byJid.has(jid)) byJid.set(jid, new Set());
      byJid.get(jid).add(id);
    }
    let removed = 0;
    for (const [jid, ids] of byJid) {
      const list = this.messages.get(jid) || [];
      const kept = list.filter((m) => !ids.has(m.id));
      removed += list.length - kept.length;
      this.messages.set(jid, kept);
      for (const id of ids) {
        this.removedIds.add(`${jid}::${id}`);
        this.rawMessages.delete(`${jid}::${id}`);
      }
      const chat = this.chats.get(jid);
      const last = list[list.length - 1];
      if (chat && last && ids.has(last.id)) chat.lastMessageText = kept[kept.length - 1]?.text || '';
    }
    this.scheduleSave();
    return removed;
  }

  markDeleted(jid, msgId, captureHistory = false) {
    const list = this.messages.get(jid);
    if (!list) return null;
    const msg = list.find((item) => item.id === msgId);
    if (!msg) return null;
    if (captureHistory) {
      msg.deletedSnapshot = {
        text: String(msg.text || ''),
        type: msg.type || 'text',
        timestamp: msg.timestamp || Date.now(),
        capturedAt: Date.now(),
      };
    }
    msg.deleted = true;
    msg.hasMedia = false;
    msg.text = 'Pesan ini telah dihapus';
    this.scheduleSave();
    return msg;
  }

  markChatRead(jid) {
    const chat = this.chats.get(jid);
    if (chat && chat.unreadCount > 0) {
      chat.unreadCount = 0;
      this.scheduleSave();
    }
  }

  upsertWaSticker(st) {
    if (!st) return null;
    const toB64 = (v) => {
      if (!v) return null;
      if (typeof v === 'string') return v;
      try { return Buffer.from(v).toString('base64'); } catch { return null; }
    };
    const mediaKey = toB64(st.mediaKey);
    const url = st.url || null;
    const directPath = st.directPath || null;
    if (!mediaKey || (!url && !directPath)) return null;

    const fileSha256 = toB64(st.fileSha256) || (st.id && String(st.id).length >= 20 && !/^[A-Za-z0-9_-]{32}$/.test(String(st.id)) ? String(st.id) : null);
    const fileEncSha256 = toB64(st.fileEncSha256) || null;
    const rawId = fileSha256 || fileEncSha256 || st.id || directPath || url;
    const id = Buffer.from(String(rawId)).toString('base64url').slice(0, 32);
    const keys = [id, fileSha256, fileEncSha256, directPath].filter(Boolean);
    const removedAt = Math.max(0, ...keys.map((k) => this.hiddenStickers.get(k) || 0));
    if (removedAt) {
      if (st.isFavorite !== true || !(Number(st.timestamp) > removedAt)) return null;
      for (const k of keys) this.hiddenStickers.delete(k);
    }

    // Deduplicate against any existing entry matching same fileSha256, fileEncSha256, or directPath
    let prev = this.waStickers.get(id) || null;
    if (!prev) {
      for (const [k, existing] of this.waStickers.entries()) {
        if (
          (fileSha256 && existing.fileSha256 === fileSha256) ||
          (fileEncSha256 && existing.fileEncSha256 === fileEncSha256) ||
          (directPath && existing.directPath === directPath)
        ) {
          prev = existing;
          if (k !== id) this.waStickers.delete(k);
          break;
        }
      }
    }
    const findAudioPayload = (value, depth = 0, seen = new Set()) => {
      if (!value || typeof value !== 'object' || depth > 6 || seen.has(value)) return null;
      if (Buffer.isBuffer(value) || value instanceof Uint8Array) return null;
      seen.add(value);
      if (value.mediaKey && (value.url || value.directPath)) return value;
      for (const child of Object.values(value)) {
        const found = findAudioPayload(child, depth + 1, seen);
        if (found) return found;
      }
      return null;
    };
    const audioSource = findAudioPayload(st.audio) || findAudioPayload(st.audioPtr);
    const serializeAudio = (au) => {
      if (!au) return null;
      const aKey = toB64(au.mediaKey);
      if (!aKey || (!au.url && !au.directPath)) return null;
      return {
        url: au.url || null,
        directPath: au.directPath || null,
        mediaKey: aKey,
        fileSha256: toB64(au.fileSha256) || null,
        fileEncSha256: toB64(au.fileEncSha256) || null,
        mimetype: au.mimetype || 'audio/ogg; codecs=opus',
        seconds: Number(au.seconds || 10) || 10,
      };
    };
    const candidateAudioPtr = serializeAudio(audioSource) || prev?.audioPtr || null;
    const audioIdentity = candidateAudioPtr?.directPath || candidateAudioPtr?.url ||
      candidateAudioPtr?.fileSha256 || null;
    const audioUnavailableKey = st.audioUnavailableKey || prev?.audioUnavailableKey || (prev?.audioUnavailable ? audioIdentity : null);
    const audioUnavailable = !!audioUnavailableKey &&
      (!audioIdentity || audioIdentity === audioUnavailableKey);
    const audioPtr = audioUnavailable ? null : candidateAudioPtr;
    const rec = {
      id,
      url: url || prev?.url || null,
      directPath: directPath || prev?.directPath || null,
      mediaKey,
      fileSha256: fileSha256 || prev?.fileSha256 || null,
      fileEncSha256: toB64(st.fileEncSha256) || prev?.fileEncSha256 || null,
      mimetype: st.mimetype || prev?.mimetype || 'image/webp',
      isFavorite: typeof st.isFavorite === 'boolean' ? st.isFavorite : !!prev?.isFavorite,
      isAnimated: typeof st.isAnimated === 'boolean' ? st.isAnimated : !!prev?.isAnimated,
      isLottie: typeof st.isLottie === 'boolean' ? st.isLottie : !!prev?.isLottie,
      audioPtr,
      audioUnavailable,
      audioUnavailableKey: audioUnavailable ? audioUnavailableKey : null,
      hasAudio: !audioUnavailable && (!!audioPtr || !!st.hasAudio || !!prev?.hasAudio),
      source: st.source || prev?.source || 'wa',
      updatedAt: Math.max(Number(st.timestamp || st.updatedAt || Date.now()), prev?.updatedAt || 0),
    };
    this.waStickers.set(id, rec);
    if (this.waStickers.size > 240) {
      const oldest = Array.from(this.waStickers.values())
        .sort((a, b) => (a.isFavorite === b.isFavorite ? (a.updatedAt || 0) - (b.updatedAt || 0) : a.isFavorite ? 1 : -1))[0];
      if (oldest) this.waStickers.delete(oldest.id);
    }
    this.scheduleSave();
    return rec;
  }

  getWaStickers() {
    return Array.from(this.waStickers.values())
      .sort((a, b) => {
        if (!!a.isFavorite !== !!b.isFavorite) return a.isFavorite ? -1 : 1;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      })
      .map((s) => ({
        id: s.id,
        isFavorite: !!s.isFavorite,
        isAnimated: !!s.isAnimated,
        isLottie: !!s.isLottie,
        hasAudio: !s.audioUnavailable && (!!s.hasAudio || !!s.audioPtr),
        mimetype: s.mimetype || 'image/webp',
        source: s.source || 'wa',
        updatedAt: s.updatedAt || 0,
      }));
  }

  removeWaSticker(id) {
    const rec = this.waStickers.get(id);
    if (!rec) return false;
    const now = Date.now();
    for (const k of [id, rec.fileSha256, rec.fileEncSha256, rec.directPath]) {
      if (k) this.hiddenStickers.set(k, now);
    }
    this.waStickers.delete(id);
    this.scheduleSave();
    return true;
  }

  removeChannel(jid) {
    this.channels.delete(jid);
    this.deleteChat(jid);
  }

  markWaStickerAudioUnavailable(id) {
    const sticker = this.waStickers.get(id);
    if (!sticker) return false;
    sticker.audioUnavailableKey = sticker.audioPtr?.directPath || sticker.audioPtr?.url || sticker.audioPtr?.fileSha256 || sticker.fileSha256 || null;
    sticker.audioPtr = null;
    sticker.hasAudio = false;
    sticker.audioUnavailable = true;
    this.scheduleSave();
    return true;
  }

  getWaStickerRaw(id) {
    return this.waStickers.get(id) || null;
  }

  scanMessagesForStickers() {
    let added = 0;
    for (const list of this.messages.values()) {
      for (const m of list) {
        if (m.type === 'sticker' && m.mediaPtr && m.mediaPtr.mediaKey) {
          const res = this.upsertWaSticker({
            url: m.mediaPtr.url,
            directPath: m.mediaPtr.directPath,
            mediaKey: m.mediaPtr.mediaKey,
            fileSha256: m.mediaPtr.fileSha256,
            fileEncSha256: m.mediaPtr.fileEncSha256,
            mimetype: m.mimetype || 'image/webp',
            isAnimated: !!m.isAnimated,
            audioPtr: m.audioPtr || null,
            hasAudio: !!m.hasAudio || !!m.audioPtr,
            isFavorite: false,
            source: m.fromMe ? 'sent' : 'chat',
            timestamp: m.timestamp || Date.now(),
          });
          if (res) added++;
        }
      }
    }
    return added;
  }

  getChats() {
    return Array.from(this.chats.values())
      .filter((c) => c.id && c.id !== 'status@broadcast' && !c.id.endsWith('@broadcast') && !c.id.endsWith('@newsletter'))
      .map((c) => this.withPreview({ ...c, name: this.resolveName(c.id, c.name) }))
      .sort((a, b) => {
        if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
        return (b.lastMessageTime || 0) - (a.lastMessageTime || 0);
      });
  }

  getTotalUnread() {
    let total = 0;
    for (const c of this.chats.values()) {
      if (c.archived) continue;
      total += c.unreadCount || 0;
    }
    return total;
  }

  setOwnIdentity(id, lid, name) {
    this.ownIds.clear();
    if (id) {
      const bare = String(id).split(':')[0].split('@')[0];
      this.ownIds.add(bare);
      this.ownIds.add(`${bare}@s.whatsapp.net`);
    }
    if (lid) {
      const bareLid = String(lid).split(':')[0].split('@')[0];
      this.ownIds.add(bareLid);
      this.ownIds.add(`${bareLid}@lid`);
      if (id) this.mapLidToPn(`${bareLid}@lid`, id);
    }
    if (name) this.ownName = String(name);
  }

  isOwnJid(jid) {
    if (!jid) return false;
    const str = String(jid);
    const bare = str.split(':')[0].split('@')[0];
    if (this.ownIds.has(str) || this.ownIds.has(bare)) return true;
    const mapped = this.lidToPn.get(str) || this.lidToPn.get(`${bare}@lid`);
    if (mapped) {
      const mBare = String(mapped).split(':')[0].split('@')[0];
      if (this.ownIds.has(mapped) || this.ownIds.has(mBare)) return true;
    }
    return false;
  }

  resolveMentions(text) {
    if (!text || typeof text !== 'string' || !text.includes('@')) return text;
    return text.replace(/@(\d{7,20})\b/g, (full, digits) => {
      if (this.ownIds.has(digits)) {
        return `@${this.ownName || 'Anda'}`;
      }
      const lidJid = `${digits}@lid`;
      const pnJid = `${digits}@s.whatsapp.net`;
      const resolved = this.resolveName(this.lidToPn.has(lidJid) ? lidJid : pnJid);
      if (resolved && resolved !== digits) {
        return `@${resolved}`;
      }
      const fromLid = this.resolveName(lidJid);
      if (fromLid && fromLid !== digits) {
        return `@${fromLid}`;
      }
      return full;
    });
  }

  collectMentions(...texts) {
    const found = new Map();
    for (const text of texts) {
      if (typeof text !== 'string') continue;
      for (const [full, digits] of text.matchAll(/@(\d{7,20})\b/g)) {
        const lidJid = `${digits}@lid`;
        const isLid = this.lidToPn.has(lidJid) || digits.length >= 14;
        found.set(this.resolveMentions(full), isLid ? lidJid : `${digits}@s.whatsapp.net`);
      }
    }
    return [...found].map(([label, jid]) => ({ label, jid }));
  }

  enrichMessage(m) {
    if (!m) return m;
    let quoted = m.quoted || null;
    if (quoted) {
      let qSender = null;
      if (quoted.participant) {
        qSender = this.isOwnJid(quoted.participant) ? 'Anda' : this.resolveName(quoted.participant);
      } else if (quoted.id) {
        const list = this.messages.get(m.jid) || [];
        const orig = list.find((x) => x.id === quoted.id);
        if (orig) {
          qSender = orig.fromMe ? 'Anda' : this.resolveName(orig.participant || orig.jid, orig.pushName);
        }
      }
      quoted = {
        ...quoted,
        senderName: qSender || (m.jid.endsWith('@g.us') ? 'Anggota' : this.resolveName(m.jid)),
        text: this.resolveMentions(quoted.text || ''),
      };
    }
    return {
      ...m,
      senderName: m.fromMe ? 'Anda' : this.resolveName(m.participant || m.jid, m.pushName),
      mentions: this.collectMentions(m.text, m.caption),
      text: this.resolveMentions(m.text),
      caption: this.resolveMentions(m.caption),
      quoted,
    };
  }

  getMessages(jid, limit = 60, beforeTs = null) {
    const list = this.messages.get(jid) || [];
    const filtered = beforeTs ? list.filter((m) => m.timestamp < beforeTs) : list;
    let repaired = false;
    const slice = filtered.slice(-limit).map((m) => {
      const registryAudio = m.type === 'sticker' && !m.hasAudio
        ? (lookupAudioStickerById(m.id) ||
          (m.mediaPtr?.fileSha256 ? lookupAudioSticker(m.mediaPtr.fileSha256) : null))
        : null;
      if (registryAudio) {
        m.hasAudio = true;
        m.audioPtr = serializeMediaPointer(registryAudio, 'audio');
        m.text = '[Audio Stiker]';
        m.isAnimated = true;
        repaired = true;
      }
      const raw = this.rawMessages.get(`${jid}::${m.id}`);
      const audioPayload = raw?.message ? findAudioStickerPayload(raw.message) : null;
      if (audioPayload?.marked) {
        const normalized = normalizeWAMessage(raw);
        if (normalized?.type === 'sticker' && normalized.hasAudio) {
          Object.assign(m, normalized);
          repaired = true;
        }
      }
      return this.enrichMessage(m);
    });
    if (repaired) this.scheduleSave();
    return {
      messages: slice,
      hasMore: filtered.length > slice.length,
    };
  }
}
