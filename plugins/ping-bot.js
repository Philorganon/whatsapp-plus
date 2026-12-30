export default {
  id: 'ping-bot',
  name: 'Ping & Status Bot',
  description: 'Membalas perintah .ping dengan status aktif WhatsApp Lite (cocok untuk tes plugin).',
  version: '1.0.0',
  enabledByDefault: false,

  async onMessage({ message, reply }) {
    if (message.type !== 'text') return;
    const text = (message.text || '').trim().toLowerCase();
    if (text === '.ping') {
      const memMb = Math.round(process.memoryUsage().rss / 1024 / 1024);
      await reply(`Pong! WhatsApp Lite aktif (RAM ~${memMb} MB).`);
    }
  },
};
