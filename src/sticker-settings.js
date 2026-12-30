import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_STICKER_SETTINGS = Object.freeze({
  packname: 'WA Lite',
  author: 'WA Lite',
  audioPackname: 'WA Lite',
  audioAuthor: 'WA Lite',
});

export function normalizeStickerSettings(input = {}) {
  const result = {};
  for (const key of Object.keys(DEFAULT_STICKER_SETTINGS)) {
    const value = String(input[key] ?? '').trim();
    result[key] = (value || DEFAULT_STICKER_SETTINGS[key]).slice(0, 64);
  }
  return result;
}

export function loadStickerSettings(
  filePath = path.resolve(process.cwd(), 'data', 'sticker-settings.json')
) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return normalizeStickerSettings(parsed);
  } catch {
    return { ...DEFAULT_STICKER_SETTINGS };
  }
}

export function saveStickerSettings(
  input,
  filePath = path.resolve(process.cwd(), 'data', 'sticker-settings.json')
) {
  const settings = normalizeStickerSettings(input);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.tmp`;
  fs.writeFileSync(temporaryPath, JSON.stringify(settings, null, 2), 'utf8');
  fs.renameSync(temporaryPath, filePath);
  return settings;
}
