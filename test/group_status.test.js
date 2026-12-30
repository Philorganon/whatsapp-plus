import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeWAMessage } from '../src/store.js';

test('normalizes groupStatusMentionMessage as a dedicated chat message', () => {
  const message = normalizeWAMessage({
    key: {
      remoteJid: '120363000000000001@g.us',
      id: 'GROUP-MENTION-1',
      fromMe: false,
      participant: '6281234567890@s.whatsapp.net',
    },
    message: {
      groupStatusMentionMessage: {
        message: {
          protocolMessage: {
            key: {
              remoteJid: 'status@broadcast',
              id: 'STATUS-1',
              fromMe: false,
            },
            type: 25,
          },
        },
      },
    },
    messageTimestamp: 1765900000,
  });

  assert.equal(message.type, 'group_status_mention');
  assert.equal(message.text, 'Grup ini disebut dalam Status WhatsApp');
  assert.equal(message.statusMention.statusId, 'STATUS-1');
  assert.equal(message.statusMention.remoteJid, 'status@broadcast');
});

test('unwraps groupStatusMessageV2 and preserves its group status flag', () => {
  const message = normalizeWAMessage({
    key: {
      remoteJid: '120363000000000001@g.us',
      id: 'GROUP-STATUS-1',
      fromMe: true,
    },
    message: {
      groupStatusMessageV2: {
        message: {
          extendedTextMessage: {
            text: 'Pengumuman grup',
            contextInfo: { isGroupStatus: true },
          },
        },
      },
    },
    messageTimestamp: 1765900000,
  });

  assert.equal(message.type, 'text');
  assert.equal(message.text, 'Pengumuman grup');
  assert.equal(message.isGroupStatus, true);
});
