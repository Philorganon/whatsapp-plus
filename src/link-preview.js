// Ambil judul/deskripsi/gambar sebuah tautan untuk kartu preview.
// Alamat lokal/LAN ditolak agar pesan dari orang lain tidak bisa memicu akses ke jaringan sendiri.
import dns from 'node:dns/promises';
import net from 'node:net';

const MAX_BYTES = 512 * 1024;
const MAX_CACHE = 300;
const cache = new Map();

export function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19));
  }
  // IPv6: hanya alamat unicast global (2000::/3) yang diizinkan.
  return !/^[23]/i.test(ip);
}

async function assertPublic(url) {
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Protokol tidak didukung.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (!addresses.length || addresses.some((a) => isPrivateAddress(a.address))) {
    throw new Error('Alamat lokal tidak dipratinjau.');
  }
}

function decodeEntities(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, code) => {
    if (code[0] !== '#') return named[code.toLowerCase()] ?? all;
    const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
  });
}

export function parsePreview(html, pageUrl) {
  const meta = {};
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    const attrs = {};
    for (const a of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
      attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? '';
    }
    const key = (attrs.property || attrs.name || '').toLowerCase();
    if (key && attrs.content && !meta[key]) meta[key] = decodeEntities(attrs.content).trim();
  }
  const titleTag = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1];
  const title = meta['og:title'] || meta['twitter:title'] || decodeEntities(titleTag || '').trim();
  const description = meta['og:description'] || meta['twitter:description'] || meta.description || '';
  let image = meta['og:image'] || meta['twitter:image'] || '';
  try { image = image ? new URL(image, pageUrl).href : ''; } catch { image = ''; }
  return { title: title.slice(0, 200), description: description.slice(0, 300), image };
}

async function readLimited(res) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    chunks.push(chunk);
    size += chunk.length;
    if (size >= MAX_BYTES) break;
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function load(rawUrl) {
  let url = new URL(rawUrl);
  const signal = AbortSignal.timeout(8000);
  for (let hop = 0; hop < 5; hop++) {
    await assertPublic(url);
    const res = await fetch(url, {
      redirect: 'manual',
      signal,
      headers: { 'User-Agent': 'WhatsApp/2.23.20.0', Accept: 'text/html' },
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      await res.body?.cancel();
      url = new URL(res.headers.get('location'), url);
      continue;
    }
    if (!res.ok || !/text\/html|xhtml/i.test(res.headers.get('content-type') || '')) {
      await res.body?.cancel();
      return null;
    }
    const preview = parsePreview(await readLimited(res), url.href);
    if (preview.image) {
      try { await assertPublic(new URL(preview.image)); } catch { preview.image = ''; }
    }
    return preview.title ? preview : null;
  }
  return null;
}

export async function getLinkPreview(rawUrl) {
  if (cache.has(rawUrl)) return cache.get(rawUrl);
  let result = null;
  try { result = await load(rawUrl); } catch {}
  if (result) {
    cache.set(rawUrl, result);
    if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
  }
  return result;
}
