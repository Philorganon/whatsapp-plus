import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ChatStore } from '../src/store.js';

function createStore(t, prefix) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const store = new ChatStore(prefix, dataDir);
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  t.after(() => {
    if (store.saveTimer) clearTimeout(store.saveTimer);
  });
  return store;
}

test('group voice chat and call events are never stored in chat', (t) => {
  const store = createStore(t, 'walite-group-voice-');
  const jid = '120363000000000010@g.us';
  for (const [id, message] of [
    ['VOICE-1', { bcallMessage: {} }],
    ['LOG-1', { callLogMesssage: { isVideo: false } }],
  ]) {
    assert.equal(store.addMessage({
      key: { remoteJid: jid, id, fromMe: false },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message,
    }), null);
  }
  assert.equal(store.addMessage({
    key: { remoteJid: jid, id: 'MISSED-1', fromMe: false },
    messageTimestamp: 100,
    messageStubType: 40,
  }), null);
  assert.equal((store.messages.get(jid) || []).length, 0);
});

test('old call notices are purged and own last message is marked Anda', (t) => {
  const store = createStore(t, 'walite-call-purge-');
  const jid = '628111111111@s.whatsapp.net';
  store.addMessage({
    key: { remoteJid: jid, id: 'MINE-1', fromMe: true },
    messageTimestamp: 100,
    message: { conversation: 'halo' },
  });
  store.addSystemMessage(jid, 'Panggilan suara', { timestamp: 200000 });
  store.purgeCallMessages();
  assert.equal(store.messages.get(jid).length, 1);
  assert.equal(store.getChats()[0].lastMessageText, 'halo');
  assert.equal(store.getChats()[0].lastMessagePrefix, 'Anda');
});

test('delayed duplicate group membership events are suppressed for 30 seconds', (t) => {
  const store = createStore(t, 'walite-group-event-dedupe-');
  const jid = '120363000000000012@g.us';
  const first = store.addMessage({
    key: { remoteJid: jid, id: 'GROUP-LEAVE-STUB-1', fromMe: false },
    messageTimestamp: 100,
    messageStubType: 32,
    messageStubParameters: ['628123456789@s.whatsapp.net'],
  });
  const duplicate = store.addSystemMessage(jid, first.message.text, {
    timestamp: first.message.timestamp + 25000,
  });

  assert.ok(first);
  assert.equal(duplicate, null);
  assert.equal(store.messages.get(jid).length, 1);
});

test('ordinary system messages keep the shorter five-second dedupe window', (t) => {
  const store = createStore(t, 'walite-system-event-dedupe-');
  const jid = '120363000000000013@g.us';
  const first = store.addSystemMessage(jid, 'Pengaturan grup diperbarui', {
    id: 'GROUP-SETTING-1',
    timestamp: 100000,
  });
  const second = store.addSystemMessage(jid, 'Pengaturan grup diperbarui', {
    timestamp: 125000,
  });

  assert.ok(first);
  assert.ok(second);
  assert.equal(store.messages.get(jid).length, 2);
});
