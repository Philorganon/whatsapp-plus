export default {
  id: 'auto-reply',
  name: 'Auto-Reply Sederhana',
  description: 'Contoh plugin balasan otomatis saat seseorang mengirim pesan "halo bot" atau ".menu".',
  version: '1.0.0',
  enabledByDefault: false,

  async onMessage({ message, reply }) {
    if (message.fromMe || message.type !== 'text') return;
    const text = (message.text || '').trim().toLowerCase();
    if (text === 'halo bot' || text === '.menu') {
      await reply('Halo! Ini balasan otomatis dari plugin Auto-Reply WhatsApp Lite. Anda bisa edit file plugins/auto-reply.js sesuai kebutuhan.');
    }
  },
};
