import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ChatStore, normalizeWAMessage } from '../src/store.js';
import { WhatsAppEngine, applyGroupMetadataUpdates } from '../src/engine.js';
test('group metadata refresh updates names without creating fake system messages', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'walite-group-refresh-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const store = new ChatStore('group-refresh', dataDir);
  t.after(() => {
    if (store.saveTimer) clearTimeout(store.saveTimer);
  });

  const jid = '120363000000000001@g.us';
  assert.equal(applyGroupMetadataUpdates(store, [{ id: jid, subject: 'Vulpine' }]), true);
  assert.equal(store.chats.get(jid)?.name, 'Vulpine');
  assert.equal(store.messages.has(jid), false);
  assert.equal(applyGroupMetadataUpdates(store, [{ id: jid, announce: false }]), false);
});

test('real group subject stub messages remain visible', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'walite-group-stub-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const store = new ChatStore('group-stub', dataDir);
  t.after(() => {
    if (store.saveTimer) clearTimeout(store.saveTimer);
  });

  const result = store.addMessage({
    key: { remoteJid: '120363000000000002@g.us', id: 'GROUP-SUBJECT-1', fromMe: true },
    messageTimestamp: Math.floor(Date.now() / 1000),
    messageStubType: 21,
    messageStubParameters: ['Vulpine'],
  });

  assert.equal(result?.message?.text, 'Anda mengubah subjek grup menjadi \"Vulpine\"');
});
test('addMessage normalizes and persists incoming text messages', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'walite-store-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const store = new ChatStore('regression', dataDir);
  t.after(() => {
    if (store.saveTimer) clearTimeout(store.saveTimer);
  });

  const jid = '628000000000@s.whatsapp.net';
  const result = store.addMessage({
    key: { remoteJid: jid, id: 'REGRESSION-1', fromMe: false },
    messageTimestamp: Math.floor(Date.now() / 1000),
    pushName: 'Regression',
    message: { conversation: 'message persistence check' },
  });

  assert.equal(result?.message?.text, 'message persistence check');
  store.saveNow();

  const saved = JSON.parse(
    fs.readFileSync(path.join(dataDir, 'store-regression.json'), 'utf8')
  );

  assert.equal(saved.messages[jid]?.length, 1);
  assert.equal(saved.messages[jid][0].text, 'message persistence check');
});

test('older history can use a normalized cached message as its anchor', async () => {
  const jid = '628000000000@s.whatsapp.net';
  const message = {
    id: 'CACHED-ANCHOR',
    fromMe: false,
    participant: null,
    timestamp: 1797400000000,
  };
  let request = null;
  const store = {
    messages: new Map([[jid, [message]]]),
    getRawMessage: () => null,
  };
  const engine = new WhatsAppEngine('regression', os.tmpdir(), store, () => {});
  engine.status = 'connected';
  engine.sock = {
    fetchMessageHistory: async (...args) => {
      request = args;
    },
  };

  await engine.fetchOlderHistory(jid, 50);

  assert.equal(request[0], 50);
  assert.deepEqual(request[1], {
    remoteJid: jid,
    id: 'CACHED-ANCHOR',
    fromMe: false,
  });
  assert.equal(request[2], 1797400000);
});

test('view-once images retain media type, flag, and media pointer for viewing', () => {
  const message = normalizeWAMessage({
    key: {
      remoteJid: '628000000000@s.whatsapp.net',
      id: 'VIEW-ONCE-1',
      fromMe: false,
    },
    messageTimestamp: 1797400000,
    message: {
      viewOnceMessageV2: {
        message: {
          imageMessage: {
            mimetype: 'image/jpeg',
            mediaKey: Buffer.from('secret-media-key'),
            directPath: '/private/media/path',
          },
        },
      },
    },
  });

  assert.equal(message.type, 'image');
  assert.equal(message.text, '[Sekali Lihat · Foto]');
  assert.equal(message.viewOnce, true);
  assert.equal(message.hasMedia, true);
  assert.equal(message.mimetype, 'image/jpeg');
  assert.equal(message.mediaPtr?.dlType, 'image');
  assert.equal(message.mediaPtr?.directPath, '/private/media/path');
});

test('view-once media can be retrieved from engine cache and local viewonce disk cache', async () => {
  const jid = '628000000000@s.whatsapp.net';
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-viewonce-'));
  try {
    const store = {
      dataDir: tempDir,
      messages: new Map([[jid, [
        { id: 'VIEW-ONCE-2', type: 'image', viewOnce: true, hasMedia: true, mimetype: 'image/jpeg' },
        { id: 'VIEW-ONCE-3', type: 'image', viewOnce: true, hasMedia: true, mimetype: 'image/png' },
      ]]]),
      statuses: [],
      getRawMessage: () => null,
    };
    const engine = new WhatsAppEngine('regression', tempDir, store, () => {});
    engine.mediaCache.set(`${jid}::VIEW-ONCE-2`, {
      buffer: Buffer.from('cached-vo-memory'),
      mimetype: 'image/jpeg',
      fileName: 'viewonce-2.jpg',
    });

    const memItem = await engine.downloadMedia(jid, 'VIEW-ONCE-2');
    assert.equal(memItem.buffer.toString(), 'cached-vo-memory');

    engine.writeViewOnceCache('VIEW-ONCE-3', {
      buffer: Buffer.from('cached-vo-disk'),
      mimetype: 'image/png',
      fileName: 'viewonce-3.png',
    });
    const diskItem = await engine.downloadMedia(jid, 'VIEW-ONCE-3');
    assert.equal(diskItem.buffer.toString(), 'cached-vo-disk');
    assert.equal(diskItem.mimetype, 'image/png');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('view-once placeholder upgrades when a reply carries quotedMessage media', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'walite-vo-quoted-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = new ChatStore('vo-quoted', dataDir);
  t.after(() => { if (store.saveTimer) clearTimeout(store.saveTimer); });

  const jid = '628000000000@s.whatsapp.net';
  store.addMessage({
    key: { remoteJid: jid, id: 'VO-STUB-1', fromMe: false, isViewOnce: true },
    messageTimestamp: 1797400000,
  });
  const before = (store.messages.get(jid) || []).find((m) => m.id === 'VO-STUB-1');
  assert.equal(before.type, 'view_once');
  assert.equal(before.hasMedia, false);

  const upgraded = store.upgradeViewOnceFromQuoted(jid, 'VO-STUB-1', {
    viewOnceMessageV2: {
      message: {
        imageMessage: {
          mimetype: 'image/jpeg',
          mediaKey: Buffer.from('quoted-secret-key'),
          directPath: '/quoted/media/path',
          caption: 'cek',
        },
      },
    },
  });
  assert.ok(upgraded);
  assert.equal(upgraded.type, 'image');
  assert.equal(upgraded.viewOnce, true);
  assert.equal(upgraded.hasMedia, true);
  assert.equal(upgraded.mediaPtr?.directPath, '/quoted/media/path');
});

test('downloadMedia awaits in-flight view-once capture before reading cache', async () => {
  const jid = '628000000000@s.whatsapp.net';
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-vo-inflight-'));
  try {
    const store = {
      dataDir: tempDir,
      messages: new Map([[jid, [
        { id: 'VO-INFLIGHT-1', type: 'image', viewOnce: true, hasMedia: true, mimetype: 'image/jpeg' },
      ]]]),
      statuses: [],
      getRawMessage: () => null,
    };
    const engine = new WhatsAppEngine('inflight', tempDir, store, () => {});
    const pending = new Promise((resolve) => {
      setTimeout(() => {
        engine.writeViewOnceCache('VO-INFLIGHT-1', {
          buffer: Buffer.from('arrived-just-in-time'),
          mimetype: 'image/jpeg',
          fileName: 'vo.jpg',
        });
        resolve(true);
      }, 30);
    });
    engine.viewOnceInFlight.set('VO-INFLIGHT-1', pending);

    const item = await engine.downloadMedia(jid, 'VO-INFLIGHT-1');
    assert.equal(item.buffer.toString(), 'arrived-just-in-time');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('location and live-location messages retain usable coordinates', () => {
  const make = (message) => normalizeWAMessage({
    key: { remoteJid: '628000000000@s.whatsapp.net', id: 'LOCATION-1' },
    messageTimestamp: 1797400000,
    message,
  });

  const location = make({
    locationMessage: {
      degreesLatitude: -8.65,
      degreesLongitude: 116.32,
      name: 'Titik temu',
    },
  });
  assert.equal(location.type, 'location');
  assert.equal(location.location.latitude, -8.65);
  assert.equal(location.location.longitude, 116.32);
  assert.equal(location.location.name, 'Titik temu');

  const live = make({
    liveLocationMessage: {
      degreesLatitude: -8.65,
      degreesLongitude: 116.32,
    },
  });
  assert.equal(live.type, 'live_location');
  assert.equal(live.location.isLive, true);
});

test('contact cards and contact arrays preserve names and vCards', () => {
  const message = normalizeWAMessage({
    key: { remoteJid: '628000000000@s.whatsapp.net', id: 'CONTACT-1' },
    message: {
      contactsArrayMessage: {
        contacts: [
          { displayName: 'Ari', vcard: 'BEGIN:VCARD\\nFN:Ari\\nTEL:+628111111' },
          { displayName: 'Bima', vcard: 'BEGIN:VCARD\\nFN:Bima' },
        ],
      },
    },
  });
  assert.equal(message.type, 'contacts');
  assert.deepEqual(message.contacts.map((item) => item.name), ['Ari', 'Bima']);
  assert.match(message.contacts[0].vcard, /TEL/);
});

test('interactive replies, group invites, events and unknown types remain readable', () => {
  const make = (message) => normalizeWAMessage({
    key: { remoteJid: '628000000000@s.whatsapp.net', id: 'RICH-1' },
    message,
  });

  const reply = make({
    listResponseMessage: {
      singleSelectReply: { title: 'Pilihan A' },
    },
  });
  assert.equal(reply.type, 'interactive_reply');
  assert.match(reply.text, /Pilihan A/);

  const invite = make({
    groupInviteMessage: {
      groupJid: '123@g.us',
      inviteCode: 'invite-code',
      groupName: 'Komunitas',
    },
  });
  assert.equal(invite.type, 'group_invite');
  assert.equal(invite.invite.name, 'Komunitas');

  const event = make({
    eventMessage: {
      name: 'Meeting',
      description: 'Diskusi',
      startTime: 1797400000,
    },
  });
  assert.equal(event.type, 'event');
  assert.equal(event.event.name, 'Meeting');

  const unknown = make({ futureWhatsAppMessage: { payload: true } });
  assert.equal(unknown.type, 'unknown');
  assert.match(unknown.text, /futureWhatsAppMessage/);
});
test('downloaded media remains available from disk after engine restart', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'walite-media-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const jid = '628000000000@s.whatsapp.net';
  const msgId = 'PERSIST-MEDIA-1';
  const store = {
    dataDir,
    messages: new Map([[jid, [{
      id: msgId,
      viewOnce: false,
      mimetype: 'image/jpeg',
      fileName: 'photo.jpg',
    }]]]),
    statuses: [],
    getRawMessage: () => null,
  };
  const first = new WhatsAppEngine('persist', os.tmpdir(), store, () => {});
  const payload = {
    buffer: Buffer.from('persistent-media-buffer'),
    mimetype: 'image/jpeg',
    fileName: 'photo.jpg',
  };
  first.writePersistentMedia(jid + '::' + msgId, payload);

  const restarted = new WhatsAppEngine('persist', os.tmpdir(), store, () => {});
  const result = await restarted.downloadMedia(jid, msgId);

  assert.equal(result.buffer.toString(), payload.buffer.toString());
  assert.equal(result.mimetype, 'image/jpeg');
  assert.equal(result.fileName, 'photo.jpg');
});

test('audio messages retain voice-note type and duration metadata', () => {
  const message = normalizeWAMessage({
    key: {
      remoteJid: '628000000000@s.whatsapp.net',
      id: 'AUDIO-META-1',
    },
    message: {
      audioMessage: {
        ptt: true,
        seconds: 37,
        mimetype: 'audio/ogg; codecs=opus',
      },
    },
  });

  assert.equal(message.type, 'audio');
  assert.equal(message.ptt, true);
  assert.equal(message.duration, 37);
});
test('secret encrypted WhatsApp addon envelopes are not shown as chat messages', () => {
  const message = normalizeWAMessage({
    key: {
      remoteJid: '628000000000@s.whatsapp.net',
      id: 'SECRET-ADDON-1',
      fromMe: false,
    },
    message: {
      secretEncryptedMessage: {
        secretEncType: 2,
        encPayload: Buffer.from('encrypted-payload'),
        encIv: Buffer.from('encrypted-iv'),
        targetMessageKey: { id: 'PARENT-1' },
      },
    },
  });

  assert.equal(message, null);
});

test('decrypted secret message edits update the original message content', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'walite-secret-edit-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const store = new ChatStore('secret-edit', dataDir);
  t.after(() => {
    if (store.saveTimer) clearTimeout(store.saveTimer);
  });

  const jid = '628000000000@s.whatsapp.net';
  store.addMessage({
    key: { remoteJid: jid, id: 'PARENT-1', fromMe: false },
    messageTimestamp: Math.floor(Date.now() / 1000),
    message: { conversation: 'teks lama' },
  });

  const updated = store.applyMessageContent(
    jid,
    'PARENT-1',
    { extendedTextMessage: { text: 'teks baru dari secret addon' } },
    true
  );

  assert.equal(updated.text, 'teks baru dari secret addon');
  assert.equal(updated.edited, true);
  assert.equal(updated.revisionHistory[0].text, 'teks lama');
  assert.equal(updated.id, 'PARENT-1');
});

test('associated child HD photo statuses normalize as image media', () => {
  const message = normalizeWAMessage({
    key: {
      remoteJid: 'status@broadcast',
      id: 'STATUS-HD-CHILD-1',
      fromMe: false,
      participant: '628000000001@s.whatsapp.net',
    },
    messageTimestamp: Math.floor(Date.now() / 1000),
    message: {
      associatedChildMessage: {
        message: {
          imageMessage: {
            mimetype: 'image/jpeg',
            caption: 'Foto HD',
            mediaKey: Buffer.from('status-media-key'),
            directPath: '/status/hd-photo',
            fileSha256: Buffer.from('file-sha'),
            fileEncSha256: Buffer.from('file-enc-sha'),
          },
        },
      },
      messageContextInfo: {
        messageAssociation: { associationType: 1 },
      },
    },
  }, { allowStatus: true });

  assert.equal(message.type, 'image');
  assert.equal(message.hasMedia, true);
  assert.equal(message.text, 'Foto HD');
  assert.equal(message.caption, 'Foto HD');
  assert.equal(message.mediaPtr.dlType, 'image');
  assert.equal(message.mediaPtr.directPath, '/status/hd-photo');
});

test('replayed associated child statuses upgrade older unknown entries', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'walite-status-child-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const store = new ChatStore('status-child', dataDir);
  t.after(() => {
    if (store.saveTimer) clearTimeout(store.saveTimer);
  });

  const id = 'STATUS-HD-CHILD-2';
  store.statuses.push({
    id,
    jid: 'status@broadcast',
    fromMe: false,
    participant: '628000000001@s.whatsapp.net',
    timestamp: Date.now(),
    type: 'unknown',
    text: '[Pesan WhatsApp: associatedChildMessage]',
  });

  const result = store.addMessage({
    key: {
      remoteJid: 'status@broadcast',
      id,
      fromMe: false,
      participant: '628000000001@s.whatsapp.net',
    },
    messageTimestamp: Math.floor(Date.now() / 1000),
    message: {
      associatedChildMessage: {
        message: {
          imageMessage: {
            mimetype: 'image/jpeg',
            caption: 'Foto HD pulih',
            mediaKey: Buffer.from('status-media-key'),
            directPath: '/status/hd-photo',
          },
        },
      },
    },
  });

  assert.equal(result.status.type, 'image');
  assert.equal(store.getStatuses()[0].type, 'image');
  assert.equal(store.getStatuses()[0].caption, 'Foto HD pulih');
});
