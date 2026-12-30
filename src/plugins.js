import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PLUGINS_DIR = path.resolve(process.cwd(), 'plugins');
const PLUGINS_STATE_FILE = path.resolve(process.cwd(), 'data', 'plugins.json');

export class PluginManager {
  constructor(accountManager) {
    this.accountManager = accountManager;
    this.plugins = new Map(); // id -> { id, name, description, version, file, enabled, module, error }
    this.savedState = {};
    this.loadSavedState();
  }

  loadSavedState() {
    if (!fs.existsSync(PLUGINS_STATE_FILE)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(PLUGINS_STATE_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') this.savedState = parsed;
    } catch {}
  }

  saveState() {
    try {
      fs.mkdirSync(path.dirname(PLUGINS_STATE_FILE), { recursive: true });
      fs.writeFileSync(PLUGINS_STATE_FILE, JSON.stringify(this.savedState, null, 2), 'utf8');
    } catch {}
  }

  async loadAll() {
    fs.mkdirSync(PLUGINS_DIR, { recursive: true });
    this.plugins.clear();

    const files = fs.readdirSync(PLUGINS_DIR).filter((f) => f.endsWith('.js') && !f.startsWith('_'));
    for (const file of files) {
      const fullPath = path.join(PLUGINS_DIR, file);
      const fallbackId = file.replace(/\.js$/, '');
      try {
        const modUrl = `${pathToFileURL(fullPath).href}?t=${Date.now()}`;
        const imported = await import(modUrl);
        const def = imported.default || imported;
        const id = String(def.id || fallbackId);
        const enabled = Object.prototype.hasOwnProperty.call(this.savedState, id)
          ? !!this.savedState[id]
          : !!def.enabledByDefault;

        this.plugins.set(id, {
          id,
          name: def.name || id,
          description: def.description || 'Plugin tambahan WhatsApp Lite',
          version: def.version || '1.0.0',
          file,
          enabled,
          module: def,
          error: null,
        });
      } catch (err) {
        this.plugins.set(fallbackId, {
          id: fallbackId,
          name: fallbackId,
          description: 'Gagal memuat plugin',
          version: '0.0.0',
          file,
          enabled: false,
          module: null,
          error: err?.message || 'Error load plugin',
        });
      }
    }
    return this.list();
  }

  list() {
    return Array.from(this.plugins.values()).map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      version: p.version,
      file: p.file,
      enabled: p.enabled,
      error: p.error,
    }));
  }

  setEnabled(id, enabled) {
    const p = this.plugins.get(id);
    if (!p) throw new Error('Plugin tidak ditemukan.');
    p.enabled = !!enabled;
    this.savedState[id] = p.enabled;
    this.saveState();
    return this.list();
  }

  async dispatchEvent(evt) {
    if (!evt || evt.type !== 'message' || !evt.isRealtime || !evt.message) return;
    let engine;
    try {
      engine = this.accountManager.getEngine(evt.accountId);
    } catch {
      return;
    }

    const ctx = {
      accountId: evt.accountId,
      accountLabel: evt.accountLabel,
      message: evt.message,
      chat: evt.chat,
      reply: (text) => engine.sendText(evt.message.jid, text, evt.message.id),
      send: (jid, text) => engine.sendText(jid, text),
      react: (emoji) => engine.sendReaction(evt.message.jid, evt.message.id, emoji),
    };

    for (const p of this.plugins.values()) {
      if (!p.enabled || !p.module) continue;
      if (typeof p.module.onMessage === 'function') {
        try {
          await p.module.onMessage(ctx);
        } catch (err) {
          console.error(`[Plugin:${p.id}]`, err?.message || err);
        }
      }
    }
  }
}
