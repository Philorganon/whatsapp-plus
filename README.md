<div align="center">

<img src="public/logo.svg" alt="WhatsApp Lite logo" width="96">

# WhatsApp Lite (WA+)

A lightweight multi-account WhatsApp desktop app for Windows

![Platform](https://img.shields.io/badge/platform-Windows-0078D6)
![Node](https://img.shields.io/badge/Node.js-20%2B-339933)
![Baileys](https://img.shields.io/badge/Baileys-7.x-25D366)

**English** | [Bahasa Indonesia](README-id.md)

</div>

## Contents

[About](#about) | [Features](#features) | [Installation](#installation) | [Usage](#usage) | [Shortcuts](#keyboard-shortcuts) | [Plugins](#plugins) | [Structure](#project-structure) | [Troubleshooting](#troubleshooting) | [Security](#security)

## About

WA+ runs several WhatsApp numbers side by side without Electron. A Node.js backend uses [Baileys](https://github.com/WhiskeySockets/Baileys), and a small C# shell displays the interface with Edge WebView2.

## Features

### Accounts and chats
- Multiple accounts with QR or pairing-code login and per-account sleep mode
- All, unread and group filters, favorites and archive
- Older history, in-chat search and export to `.txt`
- React, reply, forward, edit, star, pin and delete
- Group mentions and disappearing messages

### Media and status
- Drag and drop, screenshot paste, multiple files and voice notes
- Media tab for photos, documents and links
- View, post and delete text, photo, video and audio status

### Groups, channels and communities
- Contact and group info, member management and invite links
- Per-group mute, channel reading and community list

### Tools
- Sticker studio, audio stickers and scheduled messages
- Plugins with hot reload

### Appearance and desktop
- Carbon (dark) and Paper (light) themes, custom colors, wallpaper and CSS
- English and Indonesian interface
- System tray, native notifications and run at Windows startup

### Privacy
- Last seen, profile picture, about, status and read receipt settings
- Blocked contacts, PIN lock and optional link previews

## Installation

| Requirement | Note |
| --- | --- |
| Windows | Edge WebView2 Runtime for the desktop app |
| Node.js | 20 or newer |
| ffmpeg | Optional, for audio stickers |

```powershell
git clone https://github.com/Philorganon/whatsapp-plus.git
cd whatsapp-plus
npm install
npm start
```

Open http://127.0.0.1:62579 in your browser.

For the desktop app, run (the WebView2 DLLs are downloaded automatically):

```powershell
npm run build:exe
```

## Usage

1. Start the app with `npm start` or `WhatsAppLite.exe`.
2. Scan the QR code from **Linked devices** on your phone, or use a pairing code.
3. Click **+** on the left rail to add another account.
4. Right-click the tray icon for Open, Windows Startup, Restart Engine or Exit.

## Keyboard Shortcuts

| Keys | Action |
| --- | --- |
| `Ctrl+K` | Search chats |
| `Ctrl+F` | Search in chat |
| `Ctrl+N` | New chat |
| `Ctrl+,` | Settings |
| `Alt+1` to `Alt+5` | Switch main tabs |
| `Esc` | Close panel |
| `?` | Shortcut help |

## Plugins

Create `plugins/greeting.js`:

```js
export default {
  id: 'greeting',
  name: 'Auto Greeting',
  description: 'Replies to hello.',
  version: '1.0.0',
  enabledByDefault: false,

  async onMessage({ message, reply }) {
    if (message.fromMe || message.type !== 'text') return;
    if (/^hello/i.test(message.text)) await reply('Hi!');
  },
};
```

Open **Settings > Additional Plugins > Reload Plugins**, then enable it. Samples: `ping-bot.js` and `auto-reply.js`.

## Project Structure

```text
src/
  index.js       entry point
  accounts.js    account manager
  engine.js      Baileys engine
  store.js       chat and status cache
  server.js      local HTTP and WebSocket server
  scheduler.js   scheduled messages
  plugins.js     plugin loader
public/          user interface
desktop/         C# shell and build script
plugins/         sample plugins
test/            tests
```

## Architecture

```text
WhatsAppLite.exe (C# + WebView2)  or  browser
        |  HTTP and WebSocket, 127.0.0.1:62579
Node.js backend  (accounts, scheduler, plugins)
        |  Baileys
WhatsApp
```

## Local API

The interface talks to the backend through these endpoint groups:

| Path | Purpose |
| --- | --- |
| `/api/accounts`, `/api/pair`, `/api/state` | Accounts and login |
| `/api/chats`, `/api/chat/*` | Chat list and chat actions |
| `/api/send`, `/api/send-media`, `/api/react`, `/api/edit`, `/api/forward`, `/api/poll` | Messaging and polls |
| `/api/statuses`, `/api/status/*`, `/api/group-status` | Status |
| `/api/group-tools/*`, `/api/communities`, `/api/channels` | Groups, communities, channels |
| `/api/stickers`, `/api/wa-stickers`, `/api/schedules` | Stickers and schedules |
| `/api/profile`, `/api/privacy`, `/api/plugins`, `/api/health` | Settings and health |

The port can be changed with the `PORT` variable. The desktop app may expect the default.

## Plugin API

Plugins are `.js` files in `plugins/`. Files starting with `_` are ignored. `onMessage` runs for new realtime messages and receives:

| Name | Description |
| --- | --- |
| `message`, `chat` | Message and chat data |
| `accountId`, `accountLabel` | Receiving account |
| `reply(text)` | Reply to the message |
| `send(jid, text)` | Send to any chat |
| `react(emoji)` | React to the message |

## Data Storage

| Location | Content |
| --- | --- |
| `auth_info/` | Login sessions |
| `data/` | Accounts, chat cache, stickers, schedules, plugin state |
| `data/backend-error.log` | Backend errors, check this first |

## Build

`npm run build:exe` downloads the WebView2 DLLs from NuGet if missing, creates the icon if missing, and compiles `WhatsAppLite.exe` with the .NET Framework 4.x compiler (x64).

## Troubleshooting

| Problem | Solution |
| --- | --- |
| Page does not open | Check that the app is still running |
| Audio sticker fails | Install `ffmpeg` |
| Desktop build fails | Check the DLLs in `desktop/lib/` |

**Limitations:** calls and view-once messages must be opened on your phone, and status music cannot be played.

## Security

- The server listens only on `127.0.0.1`.
- `auth_info/` holds login sessions and `data/` holds local data. Never share or commit them.
- Unofficial client, not affiliated with WhatsApp. Using it may get an account restricted.