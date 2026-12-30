import fs from 'node:fs';
import path from 'node:path';

const FEATURES = ['hidetag', 'tagall', 'tagadmin', 'ftag', 'antidelete', 'antiedit'];

export class GroupTools {
  constructor(accountId, dataDir) {
    this.file = path.join(dataDir, `group-tools-${accountId}.json`);
    this.data = {
      features: {
        ...Object.fromEntries(FEATURES.map((key) => [key, false])),
        hidetag: true,
      },
      groups: {},
      tags: {},
      historyLimit: 100,
    };
    this.load();
  }

  load() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data = {
        ...this.data,
        ...saved,
        features: { ...this.data.features, ...(saved.features || {}) },
        groups: saved.groups || {},
        tags: saved.tags || {},
      };
    } catch {}
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2), 'utf8');
  }

  snapshot(jid = null) {
    const group = jid ? this.data.groups[jid] || {} : {};
    return {
      features: { ...this.data.features, ...group },
      tags: jid ? this.data.tags[jid] || [] : [],
      historyLimit: this.data.historyLimit,
    };
  }

  enabled(feature, jid) {
    const group = jid ? this.data.groups[jid] || {} : {};
    return (group[feature] ?? this.data.features[feature]) === true;
  }

  setFeature(feature, enabled, jid = null) {
    if (!FEATURES.includes(feature)) throw new Error('Fitur tidak dikenal.');
    if (jid) {
      this.data.groups[jid] ||= {};
      this.data.groups[jid][feature] = !!enabled;
    } else {
      this.data.features[feature] = !!enabled;
    }
    this.save();
    return this.snapshot(jid);
  }

  saveTag(jid, tag) {
    const name = String(tag?.name || '').trim().slice(0, 32);
    const members = [...new Set((tag?.members || []).filter((id) =>
      typeof id === 'string' &&
      (id.endsWith('@s.whatsapp.net') || id.endsWith('@lid'))
    ))].slice(0, 256);
    if (!jid || !jid.endsWith('@g.us')) throw new Error('Pilih grup terlebih dahulu.');
    if (!name || !members.length) throw new Error('Nama tag dan anggota wajib dipilih.');
    const tags = this.data.tags[jid] || [];
    const id = String(tag.id || name.toLowerCase().replace(/[^a-z0-9]+/g, '-'));
    const next = { id, name, members };
    const index = tags.findIndex((item) => item.id === id);
    if (index >= 0) tags[index] = next;
    else tags.push(next);
    this.data.tags[jid] = tags.slice(-50);
    this.save();
    return this.snapshot(jid).tags;
  }

  deleteTag(jid, id) {
    this.data.tags[jid] = (this.data.tags[jid] || []).filter((tag) => tag.id !== id);
    this.save();
    return this.snapshot(jid).tags;
  }
}
