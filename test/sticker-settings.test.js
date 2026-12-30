import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_STICKER_SETTINGS,
  loadStickerSettings,
  normalizeStickerSettings,
  saveStickerSettings,
} from '../src/sticker-settings.js';

test('sticker settings use defaults when no saved file exists', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'walite-sticker-settings-'));
  const file = path.join(dir, 'settings.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(loadStickerSettings(file), DEFAULT_STICKER_SETTINGS);
});

test('sticker metadata persists across reloads', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'walite-sticker-settings-'));
  const file = path.join(dir, 'settings.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const saved = saveStickerSettings({
    packname: 'My Pack',
    author: 'Nosan Studio',
    audioPackname: 'Audio Pack',
    audioAuthor: 'Audio Artist',
  }, file);

  assert.deepEqual(loadStickerSettings(file), saved);
  assert.equal(saved.packname, 'My Pack');
  assert.equal(saved.author, 'Nosan Studio');
  assert.equal(saved.audioPackname, 'Audio Pack');
  assert.equal(saved.audioAuthor, 'Audio Artist');
});

test('sticker settings trim values, cap EXIF lengths and keep safe defaults', () => {
  const normalized = normalizeStickerSettings({
    packname: '  Custom Pack  ',
    author: '',
    audioPackname: 'A'.repeat(90),
    audioAuthor: ' Custom Author ',
  });

  assert.equal(normalized.packname, 'Custom Pack');
  assert.equal(normalized.author, 'WA Lite');
  assert.equal(normalized.audioPackname.length, 64);
  assert.equal(normalized.audioAuthor, 'Custom Author');
});

test('sticker settings can be updated repeatedly without losing the file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'walite-sticker-settings-'));
  const file = path.join(dir, 'settings.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  saveStickerSettings({ packname: 'First', author: 'One' }, file);
  const updated = saveStickerSettings({ packname: 'Second', author: 'Two' }, file);

  assert.deepEqual(loadStickerSettings(file), updated);
  assert.equal(fs.existsSync(`${file}.tmp`), false);
});
