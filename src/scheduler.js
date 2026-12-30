import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SCHEDULES_FILE = path.resolve(process.cwd(), 'data', 'schedules.json');

export class MessageScheduler {
  constructor(accountManager, onEvent) {
    this.accountManager = accountManager;
    this.onEvent = onEvent;
    this.items = [];
    this.timer = null;
    this.load();
  }

  load() {
    if (!fs.existsSync(SCHEDULES_FILE)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(SCHEDULES_FILE, 'utf8'));
      if (Array.isArray(parsed)) this.items = parsed;
    } catch {}
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(SCHEDULES_FILE), { recursive: true });
      fs.writeFileSync(SCHEDULES_FILE, JSON.stringify(this.items, null, 2), 'utf8');
    } catch {}
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 5000);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  list(accountId = null) {
    const filtered = accountId
      ? this.items.filter((i) => i.accountId === accountId)
      : this.items;
    return filtered.slice().sort((a, b) => a.sendAt - b.sendAt);
  }

  add({ accountId, jid, chatName, text, sendAt }) {
    const ts = Number(sendAt);
    if (!accountId || !jid || !String(text || '').trim() || !Number.isFinite(ts)) {
      throw new Error('Data jadwal pesan tidak lengkap.');
    }
    if (ts <= Date.now() + 5000) {
      throw new Error('Waktu kirim harus minimal beberapa detik di masa depan.');
    }
    const item = {
      id: `sch_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      accountId,
      jid,
      chatName: chatName || jid,
      text: String(text).trim(),
      sendAt: ts,
      status: 'pending', // pending | sent | failed
      error: null,
      createdAt: Date.now(),
    };
    this.items.push(item);
    this.save();
    this.emitUpdate(accountId);
    return item;
  }

  remove(id) {
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx === -1) return false;
    const [removed] = this.items.splice(idx, 1);
    this.save();
    this.emitUpdate(removed.accountId);
    return true;
  }

  emitUpdate(accountId) {
    if (this.onEvent) {
      this.onEvent({ type: 'schedules_update', accountId, schedules: this.list(accountId) });
    }
  }

  async tick() {
    const now = Date.now();
    let changed = false;

    for (const item of this.items) {
      if (item.status !== 'pending' || item.sendAt > now) continue;
      item.status = 'sending';
      try {
        const engine = this.accountManager.getEngine(item.accountId);
        await engine.sendText(item.jid, item.text);
        item.status = 'sent';
        item.sentAt = Date.now();
      } catch (err) {
        item.status = 'failed';
        item.error = err?.message || 'Gagal mengirim';
      }
      changed = true;
      this.emitUpdate(item.accountId);
    }

    // Keep list tidy (auto-prune old sent/failed items > 24h)
    const cutoff = now - 24 * 60 * 60 * 1000;
    const beforeLen = this.items.length;
    this.items = this.items.filter((i) => i.status === 'pending' || (i.sentAt || i.createdAt) > cutoff);
    if (changed || this.items.length !== beforeLen) {
      this.save();
    }
  }
}
