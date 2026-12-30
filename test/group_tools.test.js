import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { GroupTools } from '../src/group-tools.js';
import { ChatStore } from '../src/store.js';

test('hidetag is enabled by default and supports per-group overrides', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'walite-hidetag-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tools = new GroupTools('test', dir);
  const group = '12345@g.us';

  assert.equal(tools.enabled('hidetag', null), true);
  assert.equal(tools.enabled('hidetag', group), true);
  tools.setFeature('hidetag', false, group);
  assert.equal(tools.enabled('hidetag', group), false);
  assert.equal(tools.enabled('hidetag', 'other@g.us'), true);
});

test('group feature settings persist with per-group overrides', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'walite-tools-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tools = new GroupTools('test', dir);
  const group = '12345@g.us';

  tools.setFeature('tagall', true);
  tools.setFeature('tagall', false, group);
  tools.setFeature('ftag', true, group);

  assert.equal(tools.enabled('tagall', null), true);
  assert.equal(tools.enabled('tagall', group), false);
  assert.equal(tools.enabled('ftag', group), true);

  const loaded = new GroupTools('test', dir);
  assert.equal(loaded.enabled('tagall', group), false);
  assert.equal(loaded.enabled('tagall', 'other@g.us'), true);
});

test('FTag stores selected group members and can delete a tag', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'walite-tags-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tools = new GroupTools('test', dir);
  const group = '12345@g.us';
  const member = '628000000000@s.whatsapp.net';

  const tags = tools.saveTag(group, {
    name: 'Core Team',
    members: [member, member],
  });

  assert.equal(tags.length, 1);
  assert.deepEqual(tags[0].members, [member]);
  assert.deepEqual(tools.deleteTag(group, tags[0].id), []);
});

test('Anti-Delete and Anti-Edit preserve prior text only when enabled', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'walite-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ChatStore('test', dir);
  t.after(() => {
    if (store.saveTimer) clearTimeout(store.saveTimer);
  });
  const jid = '12345@g.us';

  store.addMessage({
    key: { remoteJid: jid, id: 'EDIT-1', fromMe: false },
    message: { conversation: 'original text' },
  });
  store.addMessage({
    key: { remoteJid: jid, id: 'EDIT-PROTOCOL', fromMe: false },
    message: {
      protocolMessage: {
        type: 14,
        key: { id: 'EDIT-1' },
        editedMessage: { conversation: 'edited text' },
      },
    },
  }, { captureEdited: true });

  const edited = store.messages.get(jid).find((item) => item.id === 'EDIT-1');
  assert.equal(edited.text, 'edited text');
  assert.equal(edited.revisionHistory[0].text, 'original text');

  store.addMessage({
    key: { remoteJid: jid, id: 'DELETE-1', fromMe: false },
    message: { conversation: 'message to delete' },
  });
  store.addMessage({
    key: { remoteJid: jid, id: 'DELETE-PROTOCOL', fromMe: false },
    message: {
      protocolMessage: {
        type: 0,
        key: { id: 'DELETE-1' },
      },
    },
  }, { captureDeleted: true });

  const deleted = store.messages.get(jid).find((item) => item.id === 'DELETE-1');
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.deletedSnapshot.text, 'message to delete');
});
