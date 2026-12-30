import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from '../src/server.js';
import {
  deleteSavedSticker,
  getSavedStickerBuffer,
  listSavedStickers,
} from '../src/sticker.js';

test('WhatsApp stickers can be copied once and removed only from local collection', async (t) => {
  const stickerId = 'unit-test-wa-sticker';
  const accountId = 'unit-test-account';
  const buffer = Buffer.from([
    0x52, 0x49, 0x46, 0x46,
    0x04, 0x00, 0x00, 0x00,
    0x57, 0x45, 0x42, 0x50,
  ]);
  const app = createServer({
    getEngine: () => ({
      downloadWaSticker: async (id) => {
        assert.equal(id, stickerId);
        return { buffer, mimetype: 'image/webp' };
      },
    }),
    getStore: () => ({}),
    getGroupTools: () => ({}),
  }, null, null, { host: '127.0.0.1', port: 0 });

  let savedId = null;
  t.after(() => {
    if (savedId) deleteSavedSticker(savedId);
    app.close();
  });

  await app.start();
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const saveUrl = `${base}/api/wa-stickers/${stickerId}/save-local?accountId=${accountId}`;

  const firstResponse = await fetch(saveUrl, { method: 'POST' });
  const firstBody = await firstResponse.text();
  assert.equal(firstResponse.status, 200, firstBody);
  const first = JSON.parse(firstBody);
  assert.equal(first.alreadySaved, false);
  savedId = first.saved.id;
  assert.ok(savedId);

  const secondResponse = await fetch(saveUrl, { method: 'POST' });
  assert.equal(secondResponse.status, 200);
  const second = await secondResponse.json();
  assert.equal(second.alreadySaved, true);
  assert.equal(second.saved.id, savedId);

  const savedImage = getSavedStickerBuffer(savedId);
  assert.deepEqual(savedImage, buffer);
  assert.equal(
    listSavedStickers().filter((item) => item.sourceWaStickerId
      === `${accountId}:${stickerId}`).length,
    1
  );

  const deleteResponse = await fetch(
    `${base}/api/stickers/${savedId}`,
    { method: 'DELETE' }
  );
  assert.equal(deleteResponse.status, 200);
  assert.equal(getSavedStickerBuffer(savedId), null);
  assert.equal(
    listSavedStickers().some((item) => item.id === savedId),
    false
  );
  savedId = null;
});
