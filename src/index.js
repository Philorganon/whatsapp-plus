import fs from 'node:fs';
import path from 'node:path';
import { AccountManager } from './accounts.js';
import { MessageScheduler } from './scheduler.js';
import { PluginManager } from './plugins.js';
import { createServer } from './server.js';

const ERR_LOG = path.resolve(process.cwd(), 'data', 'backend-error.log');
function logFatal(kind, err) {
  const msg = `[${new Date().toISOString()}] [${kind}] ${err?.stack || err?.message || String(err)}\n`;
  try {
    fs.mkdirSync(path.dirname(ERR_LOG), { recursive: true });
    fs.appendFileSync(ERR_LOG, msg, 'utf8');
  } catch {}
  console.error(msg);
}

process.on('uncaughtException', (err) => logFatal('uncaughtException', err));
process.on('unhandledRejection', (err) => logFatal('unhandledRejection', err));

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 62579);

let broadcaster = null;
let pluginManager = null;

const accountManager = new AccountManager((evt) => {
  if (broadcaster) broadcaster(evt);
  if (pluginManager) pluginManager.dispatchEvent(evt).catch(() => {});
});

pluginManager = new PluginManager(accountManager);

const scheduler = new MessageScheduler(accountManager, (evt) => {
  if (broadcaster) broadcaster(evt);
});

const appServer = createServer(accountManager, scheduler, pluginManager, { host: HOST, port: PORT });
broadcaster = appServer.broadcast;

async function main() {
  try {
    await pluginManager.loadAll();
    await appServer.start();
    scheduler.start();
    console.log(`[WA Lite] Server berjalan di http://${HOST}:${PORT}`);
    await accountManager.startAutoConnect();
  } catch (err) {
    console.error('[WA Lite] Gagal memulai server:', err?.message || err);
    process.exit(1);
  }
}

function shutdown() {
  scheduler.stop();
  accountManager.shutdownAll();
  appServer.close();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main();
