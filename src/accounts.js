import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ChatStore } from './store.js';
import { WhatsAppEngine } from './engine.js';
import { GroupTools } from './group-tools.js';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const AUTH_DIR = path.resolve(process.cwd(), 'auth_info');
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');

export class AccountManager {
  constructor(onEvent) {
    this.onEvent = onEvent;
    this.accountsMeta = new Map(); // id -> { id, label, autoConnect, createdAt }
    this.engines = new Map(); // id -> WhatsAppEngine
    this.stores = new Map();
    this.groupTools = new Map();
    this.init();
  }

  init() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(AUTH_DIR, { recursive: true });

    let loaded = [];
    if (fs.existsSync(ACCOUNTS_FILE)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
        if (Array.isArray(parsed)) loaded = parsed;
      } catch {}
    }

    if (loaded.length === 0) {
      loaded = [
        {
          id: 'acc_default',
          label: 'Akun Utama',
          autoConnect: true,
          createdAt: Date.now(),
        },
      ];
    }

    for (const meta of loaded) {
      this.registerAccount(meta);
    }
    this.saveAccountsMeta();
  }

  registerAccount(meta) {
    const clean = {
      id: meta.id,
      label: String(meta.label || 'Akun WA').slice(0, 40),
      autoConnect: meta.autoConnect !== false,
      createdAt: meta.createdAt || Date.now(),
    };
    this.accountsMeta.set(clean.id, clean);
    const store = new ChatStore(clean.id, DATA_DIR);
    this.groupTools.set(clean.id, new GroupTools(clean.id, DATA_DIR));
    const engine = new WhatsAppEngine(clean.id, AUTH_DIR, store, (evt) => {
      if (this.onEvent) {
        this.onEvent({ ...evt, accountLabel: this.accountsMeta.get(clean.id)?.label || clean.id });
      }
    }, this.groupTools.get(clean.id));
    this.stores.set(clean.id, store);
    this.engines.set(clean.id, engine);
    return clean;
  }

  saveAccountsMeta() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const list = Array.from(this.accountsMeta.values());
    fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(list, null, 2), 'utf8');
  }

  async startAutoConnect() {
    for (const meta of this.accountsMeta.values()) {
      if (meta.autoConnect) {
        const engine = this.engines.get(meta.id);
        if (engine) {
          engine.connect().catch(() => {});
        }
      }
    }
  }

  listAccounts() {
    return Array.from(this.accountsMeta.values()).map((meta) => {
      const engine = this.engines.get(meta.id);
      const state = engine ? engine.getState() : { status: 'sleeping', user: null, totalUnread: 0, qr: null };
      return {
        ...meta,
        status: state.status,
        user: state.user,
        qr: state.qr,
        totalUnread: state.totalUnread,
      };
    });
  }

  getFirstAccountId() {
    return this.accountsMeta.keys().next().value || null;
  }

  getEngine(accountId) {
    const id = accountId || this.getFirstAccountId();
    const engine = id ? this.engines.get(id) : null;
    if (!engine) throw new Error('Akun tidak ditemukan.');
    return engine;
  }

  getStore(accountId) {
    const id = accountId || this.getFirstAccountId();
    const store = id ? this.stores.get(id) : null;
    if (!store) throw new Error('Akun tidak ditemukan.');
    return store;
  }

  getGroupTools(accountId) {
    const id = accountId || this.getFirstAccountId();
    const tools = id ? this.groupTools.get(id) : null;
    if (!tools) throw new Error('Akun tidak ditemukan.');
    return tools;
  }

  async createAccount(label) {
    const count = this.accountsMeta.size + 1;
    const id = `acc_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const meta = this.registerAccount({
      id,
      label: String(label || `Akun ${count}`).trim().slice(0, 40) || `Akun ${count}`,
      autoConnect: true,
      createdAt: Date.now(),
    });
    this.saveAccountsMeta();
    const engine = this.engines.get(id);
    engine.connect().catch(() => {});
    this.emitAccountsList();
    return meta;
  }

  updateAccount(id, { label, autoConnect }) {
    const meta = this.accountsMeta.get(id);
    if (!meta) throw new Error('Akun tidak ditemukan.');
    if (typeof label === 'string' && label.trim()) {
      meta.label = label.trim().slice(0, 40);
    }
    if (typeof autoConnect === 'boolean') {
      meta.autoConnect = autoConnect;
    }
    this.saveAccountsMeta();
    this.emitAccountsList();
    return meta;
  }

  async connectAccount(id) {
    const engine = this.getEngine(id);
    const meta = this.accountsMeta.get(id);
    if (meta) {
      meta.autoConnect = true;
      this.saveAccountsMeta();
    }
    await engine.connect();
    this.emitAccountsList();
  }

  disconnectAccount(id) {
    const engine = this.getEngine(id);
    const meta = this.accountsMeta.get(id);
    if (meta) {
      meta.autoConnect = false;
      this.saveAccountsMeta();
    }
    engine.disconnect();
    this.emitAccountsList();
  }

  async logoutAccount(id) {
    const engine = this.getEngine(id);
    await engine.logout();
    this.emitAccountsList();
  }

  async deleteAccount(id) {
    const engine = this.engines.get(id);
    if (!engine) throw new Error('Akun tidak ditemukan.');
    await engine.logout();
    this.engines.delete(id);
    this.stores.delete(id);
    this.groupTools.delete(id);
    this.accountsMeta.delete(id);

    if (this.accountsMeta.size === 0) {
      this.registerAccount({
        id: 'acc_default',
        label: 'Akun Utama',
        autoConnect: true,
        createdAt: Date.now(),
      });
    }
    this.saveAccountsMeta();
    this.emitAccountsList();
  }

  emitAccountsList() {
    if (this.onEvent) {
      this.onEvent({ type: 'accounts_list', accounts: this.listAccounts() });
    }
  }

  shutdownAll() {
    for (const store of this.stores.values()) {
      store.saveNow();
    }
    for (const engine of this.engines.values()) {
      engine.disconnect();
    }
  }
}
