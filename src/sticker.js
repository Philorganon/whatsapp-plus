import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const STICKERS_DIR = path.join(DATA_DIR, 'stickers');
const STICKERS_INDEX = path.join(DATA_DIR, 'stickers.json');
const MAX_SAVED_STICKERS = 100;

function ensureDirs() {
  fs.mkdirSync(STICKERS_DIR, { recursive: true });
}

function createExifBuffer({ packname = 'WA Lite', author = 'WA Lite', emojis = [''] } = {}) {
  const json = {
    'sticker-pack-id': `wa-lite-${crypto.randomBytes(4).toString('hex')}`,
    'sticker-pack-name': String(packname || 'WA Lite').slice(0, 64),
    'sticker-pack-publisher': String(author || 'WA Lite').slice(0, 64),
    emojis: Array.isArray(emojis) && emojis.length ? emojis : [''],
  };
  const jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
  const exifAttr = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ]);
  exifAttr.writeUInt32LE(jsonBuf.length, 14);
  return Buffer.concat([exifAttr, jsonBuf]);
}

function makeChunk(fourcc, data) {
  const header = Buffer.alloc(8);
  header.write(fourcc, 0, 4, 'ascii');
  header.writeUInt32LE(data.length, 4);
  const pad = data.length % 2 === 1 ? Buffer.from([0x00]) : Buffer.alloc(0);
  return Buffer.concat([header, data, pad]);
}

function parseWebpDimensions(chunks) {
  for (const ch of chunks) {
    if (ch.fourcc === 'VP8X' && ch.data.length >= 10) {
      const w = 1 + (ch.data[4] | (ch.data[5] << 8) | (ch.data[6] << 16));
      const h = 1 + (ch.data[7] | (ch.data[8] << 8) | (ch.data[9] << 16));
      return { width: w, height: h, hasAlpha: (ch.data[0] & 0x10) !== 0 };
    }
    if (ch.fourcc === 'VP8L' && ch.data.length >= 5 && ch.data[0] === 0x2f) {
      const bits = ch.data.readUInt32LE(1);
      const w = (bits & 0x3fff) + 1;
      const h = ((bits >> 14) & 0x3fff) + 1;
      const hasAlpha = ((bits >> 28) & 1) === 1;
      return { width: w, height: h, hasAlpha };
    }
    if (ch.fourcc === 'VP8 ' && ch.data.length >= 10) {
      const w = ch.data.readUInt16LE(6) & 0x3fff;
      const h = ch.data.readUInt16LE(8) & 0x3fff;
      return { width: w || 512, height: h || 512, hasAlpha: false };
    }
  }
  return { width: 512, height: 512, hasAlpha: true };
}

/**
 * Pure-JS WebP EXIF injector (zero native dependencies).
 * Inserts or replaces the EXIF chunk for WhatsApp sticker packname & author.
 */
export function addExifToWebp(webpBuffer, meta = {}) {
  if (!Buffer.isBuffer(webpBuffer) || webpBuffer.length < 12) {
    throw new Error('Invalid WebP buffer');
  }
  const riff = webpBuffer.toString('ascii', 0, 4);
  const webp = webpBuffer.toString('ascii', 8, 12);
  if (riff !== 'RIFF' || webp !== 'WEBP') {
    return webpBuffer;
  }

  const chunks = [];
  let offset = 12;
  while (offset + 8 <= webpBuffer.length) {
    const fourcc = webpBuffer.toString('ascii', offset, offset + 4);
    const size = webpBuffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = Math.min(dataStart + size, webpBuffer.length);
    chunks.push({ fourcc, data: webpBuffer.subarray(dataStart, dataEnd) });
    offset = dataStart + size + (size % 2);
  }

  const filtered = chunks.filter((c) => c.fourcc !== 'EXIF');
  const existingVp8x = filtered.find((c) => c.fourcc === 'VP8X');
  const dims = parseWebpDimensions(filtered);

  const outChunks = [];
  if (existingVp8x) {
    const vp8xData = Buffer.from(existingVp8x.data);
    vp8xData[0] |= 0x08; // EXIF flag
    outChunks.push(makeChunk('VP8X', vp8xData));
    for (const c of filtered) {
      if (c.fourcc !== 'VP8X') outChunks.push(makeChunk(c.fourcc, c.data));
    }
  } else {
    const vp8xData = Buffer.alloc(10, 0);
    let flags = 0x08; // EXIF
    if (dims.hasAlpha || filtered.some((c) => c.fourcc === 'ALPH')) {
      flags |= 0x10; // ALPHA
    }
    vp8xData[0] = flags;
    const wm1 = Math.max(0, dims.width - 1);
    const hm1 = Math.max(0, dims.height - 1);
    vp8xData[4] = wm1 & 0xff;
    vp8xData[5] = (wm1 >> 8) & 0xff;
    vp8xData[6] = (wm1 >> 16) & 0xff;
    vp8xData[7] = hm1 & 0xff;
    vp8xData[8] = (hm1 >> 8) & 0xff;
    vp8xData[9] = (hm1 >> 16) & 0xff;
    outChunks.push(makeChunk('VP8X', vp8xData));
    for (const c of filtered) {
      outChunks.push(makeChunk(c.fourcc, c.data));
    }
  }

  const exifBuf = createExifBuffer(meta);
  outChunks.push(makeChunk('EXIF', exifBuf));

  const body = Buffer.concat(outChunks);
  const riffHeader = Buffer.alloc(12);
  riffHeader.write('RIFF', 0, 4, 'ascii');
  riffHeader.writeUInt32LE(4 + body.length, 4);
  riffHeader.write('WEBP', 8, 4, 'ascii');
  return Buffer.concat([riffHeader, body]);
}

export function readExifFromWebp(webpBuffer) {
  if (!Buffer.isBuffer(webpBuffer) || webpBuffer.length < 12) return null;
  if (webpBuffer.toString('ascii', 0, 4) !== 'RIFF' || webpBuffer.toString('ascii', 8, 12) !== 'WEBP') {
    return null;
  }
  let offset = 12;
  while (offset + 8 <= webpBuffer.length) {
    const fourcc = webpBuffer.toString('ascii', offset, offset + 4);
    const size = webpBuffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = Math.min(dataStart + size, webpBuffer.length);
    if (fourcc === 'EXIF') {
      const exifData = webpBuffer.subarray(dataStart, dataEnd);
      const str = exifData.toString('utf8');
      const jsonStart = str.indexOf('{');
      const jsonEnd = str.lastIndexOf('}');
      if (jsonStart !== -1 && jsonEnd > jsonStart) {
        try {
          const parsed = JSON.parse(str.slice(jsonStart, jsonEnd + 1));
          return {
            packname: parsed['sticker-pack-name'] || '',
            author: parsed['sticker-pack-publisher'] || '',
            packId: parsed['sticker-pack-id'] || '',
            emojis: parsed.emojis || [],
          };
        } catch {}
      }
    }
    offset = dataStart + size + (size % 2);
  }
  return null;
}

function readIndex() {
  ensureDirs();
  if (!fs.existsSync(STICKERS_INDEX)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(STICKERS_INDEX, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeIndex(list) {
  ensureDirs();
  fs.writeFileSync(STICKERS_INDEX, JSON.stringify(list, null, 2), 'utf8');
}

export function listSavedStickers() {
  return readIndex().map((item) => ({
    ...item,
    hasAudio: Boolean(item.hasAudio && fs.existsSync(path.join(STICKERS_DIR, `${item.id}.ogg`))),
  }));
}

export function saveStickerToCollection(
  webpBuffer,
  { packname = 'WA Lite', author = 'WA Lite', sourceWaStickerId = null, audioBuffer = null, seconds = 10 } = {}
) {
  ensureDirs();
  const list = readIndex();
  const sourceId = sourceWaStickerId
    ? String(sourceWaStickerId).slice(0, 200)
    : null;
  const hasValidAudio = Buffer.isBuffer(audioBuffer) && audioBuffer.length > 0;
  if (sourceId) {
    const existing = list.find((item) => item.sourceWaStickerId === sourceId);
    if (existing) {
      const existingAudioPath = path.join(STICKERS_DIR, `${existing.id}.ogg`);
      if (hasValidAudio && (!existing.hasAudio || !fs.existsSync(existingAudioPath))) {
        fs.writeFileSync(existingAudioPath, audioBuffer);
        existing.hasAudio = true;
        existing.seconds = Number(seconds || 10) || 10;
        writeIndex(list);
        return { ...existing, alreadySaved: false, upgradedAudio: true };
      }
      return { ...existing, alreadySaved: true };
    }
  }

  const id = `stk_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const filePath = path.join(STICKERS_DIR, `${id}.webp`);
  fs.writeFileSync(filePath, webpBuffer);
  if (hasValidAudio) {
    fs.writeFileSync(path.join(STICKERS_DIR, `${id}.ogg`), audioBuffer);
  }

  const item = {
    id,
    packname: String(packname || 'WA Lite').slice(0, 64),
    author: String(author || 'WA Lite').slice(0, 64),
    sourceWaStickerId: sourceId,
    hasAudio: hasValidAudio,
    seconds: hasValidAudio ? (Number(seconds || 10) || 10) : 0,
    createdAt: Date.now(),
  };
  list.unshift(item);

  while (list.length > MAX_SAVED_STICKERS) {
    const removed = list.pop();
    if (removed) {
      const oldPath = path.join(STICKERS_DIR, `${removed.id}.webp`);
      const oldAudioPath = path.join(STICKERS_DIR, `${removed.id}.ogg`);
      if (fs.existsSync(oldPath)) {
        try { fs.unlinkSync(oldPath); } catch {}
      }
      if (fs.existsSync(oldAudioPath)) {
        try { fs.unlinkSync(oldAudioPath); } catch {}
      }
    }
  }
  writeIndex(list);
  return item;
}

export function getSavedStickerMeta(id) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return null;
  return readIndex().find((s) => s.id === id) || null;
}

export function getSavedStickerAudioBuffer(id) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return null;
  const audioPath = path.join(STICKERS_DIR, `${id}.ogg`);
  if (!fs.existsSync(audioPath)) return null;
  return fs.readFileSync(audioPath);
}

export function getSavedStickerBuffer(id) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return null;
  const filePath = path.join(STICKERS_DIR, `${id}.webp`);
  if (!fs.existsSync(filePath)) return null;
  return fs.readFileSync(filePath);
}

export function deleteSavedSticker(id) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return false;
  const list = readIndex();
  const idx = list.findIndex((s) => s.id === id);
  if (idx === -1) return false;
  list.splice(idx, 1);
  writeIndex(list);
  const filePath = path.join(STICKERS_DIR, `${id}.webp`);
  const audioPath = path.join(STICKERS_DIR, `${id}.ogg`);
  if (fs.existsSync(filePath)) {
    try { fs.unlinkSync(filePath); } catch {}
  }
  if (fs.existsSync(audioPath)) {
    try { fs.unlinkSync(audioPath); } catch {}
  }
  return true;
}
