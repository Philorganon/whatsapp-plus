import assert from 'node:assert/strict';
import test from 'node:test';
import { isPrivateAddress, parsePreview, getLinkPreview } from '../src/link-preview.js';
import { normalizeWAMessage } from '../src/store.js';

test('parsePreview reads open graph tags and resolves relative images', () => {
  const p = parsePreview('<title>x</title><meta property="og:title" content="Judul &amp; Isi">'
    + "<meta content='Ringkas' name='description'><meta property=og:image content=/a.png>",
  'https://contoh.id/b/c');
  assert.deepEqual(p, { title: 'Judul & Isi', description: 'Ringkas', image: 'https://contoh.id/a.png' });
});

test('local and LAN addresses are never fetched', async () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '192.168.1.1', '169.254.1.1', '::1', 'fe80::1', '::ffff:127.0.0.1']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  assert.equal(isPrivateAddress('8.8.8.8'), false);
  assert.equal(await getLinkPreview('http://127.0.0.1:62579/'), null);
});

test('preview data sent with a message is kept', () => {
  const m = normalizeWAMessage({
    key: { remoteJid: '628111111111@s.whatsapp.net', id: 'L1', fromMe: false },
    messageTimestamp: 100,
    message: { extendedTextMessage: {
      text: 'cek https://contoh.id', matchedText: 'https://contoh.id', title: 'Contoh',
      description: 'Situs', jpegThumbnail: Buffer.from([1, 2, 3]),
    } },
  });
  assert.deepEqual(m.linkPreview,
    { url: 'https://contoh.id', title: 'Contoh', description: 'Situs', thumb: 'AQID' });
});
