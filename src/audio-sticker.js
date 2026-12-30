import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  downloadContentFromMessage,
  prepareWAMessageMedia,
  proto,
} from '@whiskeysockets/baileys';
import { addExifToWebp } from './sticker.js';

const execFileAsync = promisify(execFile);

const MAX_AUDIO_DURATION = 25;
const REGISTRY_FILE = path.resolve(process.cwd(), 'data', 'audiosticker-registry.json');
const REGISTRY_MAX = 800;
const BIN_FIELDS = ['mediaKey', 'fileSha256', 'fileEncSha256', 'waveform'];

const toB64 = (v) => (v == null ? null : typeof v === 'string' ? v : Buffer.from(v).toString('base64'));
const toNum = (v) => (v == null ? v : Number(typeof v === 'object' && typeof v.toNumber === 'function' ? v.toNumber() : v));
const stickerKey = (stickerMsg) => toB64(stickerMsg?.fileSha256) || '';

let registryStore = null;
let saveTimer = null;
const idIndex = new Map();

function loadRegistry() {
  if (registryStore) return registryStore;
  registryStore = new Map();
  try {
    const raw = JSON.parse(fsSync.readFileSync(REGISTRY_FILE, 'utf8'));
    for (const [k, v] of Object.entries(raw)) registryStore.set(k, v);
  } catch {}
  return registryStore;
}

function scheduleRegistrySave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fsSync.mkdirSync(path.dirname(REGISTRY_FILE), { recursive: true });
      const tmp = `${REGISTRY_FILE}.tmp`;
      fsSync.writeFileSync(tmp, JSON.stringify(Object.fromEntries(registryStore)));
      fsSync.renameSync(tmp, REGISTRY_FILE);
    } catch {}
  }, 2000);
  saveTimer.unref?.();
}

export function rememberAudioSticker(stickerMsg, audioMsg, msgId) {
  try {
    const key = stickerKey(stickerMsg);
    if (!key || !audioMsg) return;
    const s = loadRegistry();
    const rec = {
      seconds: toNum(audioMsg.seconds) || 5,
      mimetype: audioMsg.mimetype || 'audio/ogg; codecs=opus',
      ptt: true,
      url: audioMsg.url || undefined,
      directPath: audioMsg.directPath || undefined,
      fileLength: toNum(audioMsg.fileLength),
      mediaKeyTimestamp: toNum(audioMsg.mediaKeyTimestamp),
      t: Date.now(),
    };
    for (const f of BIN_FIELDS) rec[f] = toB64(audioMsg[f]);
    s.delete(key);
    s.set(key, rec);
    if (msgId) {
      idIndex.delete(msgId);
      idIndex.set(msgId, key);
      while (idIndex.size > 1000) idIndex.delete(idIndex.keys().next().value);
    }
    while (s.size > REGISTRY_MAX) s.delete(s.keys().next().value);
    scheduleRegistrySave();
  } catch {}
}

export function lookupAudioSticker(stickerMsg) {
  const key = typeof stickerMsg === 'string' ? stickerMsg : stickerKey(stickerMsg);
  if (!key) return null;
  const rec = loadRegistry().get(key);
  if (!rec) return null;
  const out = { ...rec };
  for (const f of BIN_FIELDS) out[f] = rec[f] ? Buffer.from(rec[f], 'base64') : undefined;
  return out;
}

export function lookupAudioStickerById(msgId) {
  const key = msgId && idIndex.get(msgId);
  return key ? lookupAudioSticker(key) : null;
}

const unwrapNext = (c) =>
  c.associatedChildMessage?.message ||
  c.audioStickerMessage?.message ||
  c.ephemeralMessage?.message ||
  c.deviceSentMessage?.message ||
  c.documentWithCaptionMessage?.message ||
  c.editedMessage?.message;
export function captureAudioStickerFromMessage(message, msgId) {
  try {
    let cur = message;
    for (let i = 0; i < 8 && cur; i++) {
      const stk = cur.stickerMessage || cur.audioStickerMessage?.message?.stickerMessage;
      const au = stk?.audioMessage || cur.audioStickerMessage?.message?.stickerMessage?.audioMessage;
      if (stk && au) {
        rememberAudioSticker(stk, au, msgId);
        return true;
      }
      cur = unwrapNext(cur);
    }
  } catch {}
  return false;
}

export function patchAudioStickerProto(p = proto) {
  const M = p?.Message;
  if (!M || M.__audioStickerPatched) return;
  // Baileys v7.2+ (protococktail) natively defines audioStickerMessage & StickerMessage.audioMessage
  if ('audioStickerMessage' in M.prototype && M.StickerMessage && 'audioMessage' in M.StickerMessage.prototype) {
    M.__audioStickerPatched = true;
    return;
  }

  if (M.StickerMessage) {
    const prevEncode = M.StickerMessage.encode;
    M.StickerMessage.encode = function (message, writer) {
      const audio = message?.audioMessage;
      if (audio && Object.prototype.hasOwnProperty.call(message, 'audioMessage')) {
        delete message.audioMessage;
      }
      const w = prevEncode.call(this, message, writer);
      if (audio && M.AudioMessage) {
        message.audioMessage = audio;
        M.AudioMessage.encode(audio, w.uint32(210).fork()).ldelim();
      }
      return w;
    };
  }

  const prevMsgEncode = M.encode;
  M.encode = function (message, writer) {
    const asm = message?.audioStickerMessage;
    if (asm) {
      if (Object.prototype.hasOwnProperty.call(message, 'stickerMessage')) delete message.stickerMessage;
      if (Object.prototype.hasOwnProperty.call(message, 'audioStickerMessage')) delete message.audioStickerMessage;
    }
    const w = prevMsgEncode.call(this, message, writer);
    if (asm && M.FutureProofMessage) {
      message.audioStickerMessage = asm;
      M.FutureProofMessage.encode(asm, w.uint32(1074).fork()).ldelim();
    }
    return w;
  };

  M.__audioStickerPatched = true;
}

function generateWaveform(seedBuf, length = 64) {
  const wf = Buffer.alloc(length);
  for (let i = 0; i < length; i++) {
    const b = seedBuf?.length ? seedBuf[(i * 19 + 7) % seedBuf.length] : i * 11;
    wf[i] = 18 + (b % 76);
  }
  return wf;
}

export async function downloadAudioFromObj(audioObj, { throwOnError = false } = {}) {
  if (!audioObj || !(audioObj.mediaKey || audioObj.directPath || audioObj.url)) return null;
  const sources = [];
  if (audioObj.url) sources.push({ ...audioObj, directPath: undefined });
  if (audioObj.directPath) sources.push({ ...audioObj, url: undefined });
  let lastError = null;
  for (const source of sources) {
    try {
      const stream = await downloadContentFromMessage(source, 'audio');
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      const buffer = Buffer.concat(chunks);
      if (buffer.length) return buffer;
    } catch (error) {
      lastError = error;
    }
  }
  if (throwOnError && lastError) throw lastError;
  return null;
}


async function extractOggOpus(inPath, outPath, maxSec = MAX_AUDIO_DURATION) {
  await execFileAsync('ffmpeg', [
    '-y', '-i', inPath, '-vn', '-map', '0:a:0', '-t', String(maxSec),
    '-af', 'aresample=48000:async=1:first_pts=0',
    '-c:a', 'libopus', '-b:a', '48k', '-vbr', 'on',
    '-ac', '1', '-ar', '48000', '-f', 'ogg', outPath,
  ]);
  return await fs.readFile(outPath);
}

async function videoToSquareWebp(inPath, outPath, maxSec = MAX_AUDIO_DURATION) {
  await execFileAsync('ffmpeg', [
    '-y', '-i', inPath, '-t', String(maxSec),
    '-vf', 'fps=10,scale=512:512:force_original_aspect_ratio=increase,crop=512:512,setsar=1',
    '-c:v', 'libwebp', '-lossless', '0', '-q:v', '45',
    '-loop', '0', '-preset', 'picture', '-an', '-fps_mode', 'passthrough', outPath,
  ]);
  return await fs.readFile(outPath);
}

async function imageToAnimatedWebp(inPath, outPath) {
  await execFileAsync('ffmpeg', [
    '-y', '-loop', '1', '-t', '1', '-i', inPath,
    '-vf', 'fps=2,scale=512:512:force_original_aspect_ratio=increase,crop=512:512,eq=brightness=0.01*mod(n\\,2),setsar=1',
    '-c:v', 'libwebp', '-lossless', '0', '-q:v', '70',
    '-loop', '0', '-an', '-fps_mode', 'passthrough', outPath,
  ]);
  return await fs.readFile(outPath);
}

export async function convertBufferToOggOpus(inputBuf, maxSec = 300) {
  const tmpId = randomBytes(6).toString('hex');
  const tmpDir = os.tmpdir();
  const inPath = path.join(tmpDir, `walite_st_in_${tmpId}.bin`);
  const outPath = path.join(tmpDir, `walite_st_out_${tmpId}.ogg`);
  try {
    await fs.writeFile(inPath, inputBuf);
    return await extractOggOpus(inPath, outPath, maxSec);
  } finally {
    await fs.unlink(inPath).catch(() => {});
    await fs.unlink(outPath).catch(() => {});
  }
}

export async function buildAudioStickerAssets({ videoBuffer, imageBuffer, audioBuffer }) {
  const tmpId = randomBytes(6).toString('hex');
  const tmpDir = os.tmpdir();
  const inVid = path.join(tmpDir, `walite_v_${tmpId}.bin`);
  const inImg = path.join(tmpDir, `walite_i_${tmpId}.bin`);
  const inAud = path.join(tmpDir, `walite_a_${tmpId}.bin`);
  const outWebp = path.join(tmpDir, `walite_s_${tmpId}.webp`);
  const outOgg = path.join(tmpDir, `walite_o_${tmpId}.ogg`);

  try {
    let webpBuf;
    let oggBuf;

    if (videoBuffer && !audioBuffer) {
      await fs.writeFile(inVid, videoBuffer);
      [webpBuf, oggBuf] = await Promise.all([
        videoToSquareWebp(inVid, outWebp),
        extractOggOpus(inVid, outOgg),
      ]);
    } else if (videoBuffer && audioBuffer) {
      await fs.writeFile(inVid, videoBuffer);
      await fs.writeFile(inAud, audioBuffer);
      [webpBuf, oggBuf] = await Promise.all([
        videoToSquareWebp(inVid, outWebp),
        extractOggOpus(inAud, outOgg),
      ]);
    } else if (imageBuffer && audioBuffer) {
      await fs.writeFile(inImg, imageBuffer);
      await fs.writeFile(inAud, audioBuffer);
      [webpBuf, oggBuf] = await Promise.all([
        imageToAnimatedWebp(inImg, outWebp),
        extractOggOpus(inAud, outOgg),
      ]);
    } else {
      throw new Error('Pilih video, atau kombinasikan foto + audio.');
    }

    return { webpBuf, oggBuf };
  } finally {
    await Promise.all([
      fs.unlink(inVid).catch(() => {}),
      fs.unlink(inImg).catch(() => {}),
      fs.unlink(inAud).catch(() => {}),
      fs.unlink(outWebp).catch(() => {}),
      fs.unlink(outOgg).catch(() => {}),
    ]);
  }
}

export async function relayAudioSticker(sock, jid, webpBuf, oggBuf, { packname = 'WA Lite', author = 'WA Lite', seconds = 10, quoted = null, skipExif = false } = {}) {
  patchAudioStickerProto(proto);

  const stickerWithExif = skipExif ? webpBuf : addExifToWebp(webpBuf, { packname, author });

  const [{ audioMessage }, prepared] = await Promise.all([
    prepareWAMessageMedia(
      { audio: oggBuf, mimetype: 'audio/ogg; codecs=opus', ptt: true },
      { upload: sock.waUploadToServer }
    ),
    prepareWAMessageMedia(
      { sticker: stickerWithExif, isAnimated: true },
      { upload: sock.waUploadToServer }
    ),
  ]);

  audioMessage.seconds = Math.min(seconds || 10, MAX_AUDIO_DURATION);
  audioMessage.ptt = true;
  audioMessage.mimetype = 'audio/ogg; codecs=opus';
  if (!audioMessage.waveform?.length) audioMessage.waveform = generateWaveform(oggBuf);

  prepared.stickerMessage.isAnimated = true;
  prepared.stickerMessage.audioMessage = audioMessage;
  if (quoted?.key?.id && quoted?.message) {
    prepared.stickerMessage.contextInfo = {
      stanzaId: quoted.key.id,
      participant: quoted.key.participant || jid,
      quotedMessage: quoted.message,
    };
  }

  const sentMsgId = await sock.relayMessage(
    jid,
    {
      audioStickerMessage: { message: prepared },
      messageContextInfo: { messageSecret: randomBytes(32) },
    },
    {}
  );

  rememberAudioSticker(prepared.stickerMessage, audioMessage, sentMsgId);
  return { sentMsgId, stickerWithExif, prepared, audioMessage };
}
