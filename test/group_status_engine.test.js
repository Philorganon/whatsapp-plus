import test from 'node:test';
import assert from 'node:assert/strict';
import { WhatsAppEngine } from '../src/engine.js';

test('publishes a group status through Baileys groupStatus option', async () => {
  let call;
  const store = { addMessage() {} };
  const engine = new WhatsAppEngine('test', '.', store);
  engine.status = 'connected';
  engine.sock = {
    sendMessage: async (...args) => {
      call = args;
      return {
        key: { remoteJid: args[0], id: 'GROUP-POST-1', fromMe: true },
        message: { groupStatusMessageV2: { message: { conversation: 'Update grup' } } },
      };
    },
  };

  const result = await engine.postGroupStatus('120363000000000001@g.us', {
    kind: 'text',
    text: 'Update grup',
  });

  assert.equal(result.ok, true);
  assert.equal(call[0], '120363000000000001@g.us');
  assert.deepEqual(call[1], { text: 'Update grup' });
  assert.deepEqual(call[2], { groupStatus: true });
});

test('rejects a non-group target for group status', async () => {
  const engine = new WhatsAppEngine('test', '.', { addMessage() {} });
  engine.status = 'connected';
  engine.sock = { sendMessage: async () => { throw new Error('must not send'); } };

  await assert.rejects(
    engine.postGroupStatus('628123456789@s.whatsapp.net', {
      kind: 'text',
      text: 'No',
    }),
    /Status grup hanya bisa dikirim ke grup WhatsApp/
  );
});
