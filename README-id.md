<div align="center">

<img src="public/logo.svg" alt="Logo WhatsApp Lite" width="96">

# WhatsApp Lite (WA+)

Aplikasi desktop WhatsApp multi-akun yang ringan untuk Windows

![Platform](https://img.shields.io/badge/platform-Windows-0078D6)
![Node](https://img.shields.io/badge/Node.js-20%2B-339933)
![Baileys](https://img.shields.io/badge/Baileys-7.x-25D366)

[English](README.md) | **Bahasa Indonesia**

</div>

## Daftar Isi

[Tentang](#tentang) | [Fitur](#fitur) | [Instalasi](#instalasi) | [Pemakaian](#pemakaian) | [Pintasan](#pintasan-keyboard) | [Plugin](#plugin) | [Struktur](#struktur-proyek) | [Pemecahan Masalah](#pemecahan-masalah) | [Keamanan](#keamanan)

## Tentang

WA+ menjalankan beberapa nomor WhatsApp berdampingan tanpa Electron. Backend Node.js memakai [Baileys](https://github.com/WhiskeySockets/Baileys), dan shell C# kecil menampilkan antarmuka dengan Edge WebView2.

## Fitur

### Akun dan chat
- Multi-akun dengan login QR atau kode pairing dan mode tidur per akun
- Filter semua, belum dibaca, dan grup, serta favorit dan arsip
- Riwayat lama, pencarian di dalam chat, dan ekspor ke `.txt`
- Reaksi, balas, teruskan, edit, bintang, pin, dan hapus
- Sebut anggota grup dan pesan sementara

### Media dan status
- Seret dan lepas, tempel screenshot, banyak file, dan pesan suara
- Tab Media untuk foto, dokumen, dan tautan
- Lihat, buat, dan hapus status teks, foto, video, dan audio

### Grup, saluran, dan komunitas
- Info kontak dan grup, kelola anggota, dan tautan undangan
- Bisukan per grup, baca saluran, dan daftar komunitas

### Alat
- Studio stiker, stiker audio, dan pesan terjadwal
- Plugin yang bisa dimuat ulang

### Tampilan dan desktop
- Tema Carbon (gelap) dan Paper (terang), warna, wallpaper, dan CSS kustom
- Antarmuka bahasa Inggris dan Indonesia
- System tray, notifikasi native, dan jalan saat Windows menyala

### Privasi
- Pengaturan terakhir dilihat, foto profil, tentang, status, dan tanda dibaca
- Kontak diblokir, kunci PIN, dan pratinjau tautan opsional

## Instalasi

| Kebutuhan | Keterangan |
| --- | --- |
| Windows | Edge WebView2 Runtime untuk aplikasi desktop |
| Node.js | 20 atau lebih baru |
| ffmpeg | Opsional, untuk stiker audio |

```powershell
git clone https://github.com/Philorganon/whatsapp-plus.git
cd whatsapp-plus
npm install
npm start
```

Buka http://127.0.0.1:62579 di browser.

Untuk aplikasi desktop, jalankan (DLL WebView2 diunduh otomatis):

```powershell
npm run build:exe
```

## Pemakaian

1. Jalankan aplikasi dengan `npm start` atau `WhatsAppLite.exe`.
2. Pindai kode QR dari **Perangkat tertaut** di HP, atau pakai kode pairing.
3. Klik **+** di bilah kiri untuk menambah akun.
4. Klik kanan ikon tray untuk Buka, jalan saat startup, Restart Engine, atau Keluar.

## Pintasan Keyboard

| Tombol | Fungsi |
| --- | --- |
| `Ctrl+K` | Cari chat |
| `Ctrl+F` | Cari di dalam chat |
| `Ctrl+N` | Chat baru |
| `Ctrl+,` | Pengaturan |
| `Alt+1` sampai `Alt+5` | Pindah tab utama |
| `Esc` | Tutup panel |
| `?` | Bantuan pintasan |

## Plugin

Buat `plugins/salam.js`:

```js
export default {
  id: 'salam',
  name: 'Salam Otomatis',
  description: 'Membalas salam.',
  version: '1.0.0',
  enabledByDefault: false,

  async onMessage({ message, reply }) {
    if (message.fromMe || message.type !== 'text') return;
    if (/assalamu/i.test(message.text)) await reply('Waalaikumsalam!');
  },
};
```

Buka **Pengaturan > Plugin Tambahan > Muat Ulang Plugin**, lalu aktifkan. Contoh bawaan: `ping-bot.js` dan `auto-reply.js`.

## Struktur Proyek

```text
src/
  index.js       titik masuk
  accounts.js    pengelola akun
  engine.js      engine Baileys
  store.js       cache chat dan status
  server.js      server HTTP dan WebSocket lokal
  scheduler.js   pesan terjadwal
  plugins.js     pemuat plugin
public/          antarmuka
desktop/         shell C# dan skrip build
plugins/         contoh plugin
test/            tes
```

## Arsitektur

```text
WhatsAppLite.exe (C# + WebView2)  atau  browser
        |  HTTP and WebSocket, 127.0.0.1:62579
Node.js backend  (akun, penjadwal, plugin)
        |  Baileys
WhatsApp
```

## API Lokal

Antarmuka berkomunikasi dengan backend lewat kelompok endpoint berikut:

| Path | Fungsi |
| --- | --- |
| `/api/accounts`, `/api/pair`, `/api/state` | Akun dan login |
| `/api/chats`, `/api/chat/*` | Daftar dan aksi chat |
| `/api/send`, `/api/send-media`, `/api/react`, `/api/edit`, `/api/forward`, `/api/poll` | Pesan dan polling |
| `/api/statuses`, `/api/status/*`, `/api/group-status` | Status |
| `/api/group-tools/*`, `/api/communities`, `/api/channels` | Grup, komunitas, saluran |
| `/api/stickers`, `/api/wa-stickers`, `/api/schedules` | Stiker dan jadwal |
| `/api/profile`, `/api/privacy`, `/api/plugins`, `/api/health` | Pengaturan dan status server |

Port bisa diubah lewat variabel `PORT`. Aplikasi desktop mungkin mengharapkan port bawaan.

## API Plugin

Plugin berupa file `.js` di `plugins/`. File berawalan `_` diabaikan. `onMessage` berjalan untuk pesan baru dan menerima:

| Nama | Keterangan |
| --- | --- |
| `message`, `chat` | Data pesan dan chat |
| `accountId`, `accountLabel` | Akun penerima |
| `reply(text)` | Balas pesan |
| `send(jid, text)` | Kirim ke chat mana pun |
| `react(emoji)` | Beri reaksi |

## Penyimpanan Data

| Lokasi | Isi |
| --- | --- |
| `auth_info/` | Sesi login |
| `data/` | Akun, cache chat, stiker, jadwal, status plugin |
| `data/backend-error.log` | Log error backend, cek ini dulu |

## Build

`npm run build:exe` mengunduh DLL WebView2 dari NuGet bila belum ada, membuat ikon bila belum ada, lalu mengompilasi `WhatsAppLite.exe` dengan compiler .NET Framework 4.x (x64).

## Pemecahan Masalah

| Masalah | Solusi |
| --- | --- |
| Halaman tidak terbuka | Pastikan aplikasi masih berjalan |
| Stiker audio gagal | Pasang `ffmpeg` |
| Build desktop gagal | Periksa DLL di `desktop/lib/` |

**Keterbatasan:** panggilan dan pesan sekali lihat harus dibuka di HP, dan musik status tidak bisa diputar.

## Keamanan

- Server hanya mendengarkan di `127.0.0.1`.
- `auth_info/` berisi sesi login dan `data/` berisi data lokal. Jangan dibagikan atau di-commit.
- Klien tidak resmi, tidak berafiliasi dengan WhatsApp. Pemakaiannya bisa membuat akun dibatasi.