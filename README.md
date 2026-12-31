# Claude Code G2: Claude Code on Even Realities G2 glasses

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue.svg)](https://www.typescriptlang.org/)
[![Bun](https://img.shields.io/badge/Runtime-Bun-black.svg)](https://bun.sh)
[![Even Realities G2](https://img.shields.io/badge/Hardware-Even%20Realities%20G2-orange.svg)](https://www.evenrealities.com)

See and control the **Claude Code** terminals on all your computers from your **Even Realities G2** glasses. Open a session, read its real screen, answer Claude's questions with a swipe and a tap, and talk to it.

It is an Even Hub app. It runs on the glasses' normal firmware.

**Want a whole OS?** [SamOS](https://github.com/sam-siavoshian/even-realities-g2-os) is my open source custom OS for the Even Realities G2: a Claude Code terminal, Spotify, navigation, live translation, a teleprompter and an Apple Watch remote. It needs an iPhone and custom firmware on the glasses.

![A Claude Code terminal on the glasses, asking whether to make an edit](docs/images/question.png)

```
┌──────────────┐      ┌──────────────┐      ┌──────────────┐ ssh over  ┌──────────────┐
│  G2 glasses  │◄────►│  Your phone  │◄────►│  Your Mac    │◄─────────►│ Your other   │
│  mic + HUD   │  BT  │  (WebView)   │ HTTP │  tmux+claude │ Tailscale │ computers    │
└──────────────┘      └──────────────┘      └──────────────┘           └──────────────┘
```

It uses the `claude` command line tool that you are logged in to, so it works with a Claude Pro or Max subscription.

## What it does

- **Your computers in one list.** The backend finds them with Tailscale. It shows which are offline and why one cannot be reached.
- **Every tmux session.** Claude sessions carry the Claude logo and say whether Claude is working, idle or waiting for you.
- **The real terminal.** You see the session's own screen, 80 columns by 22 rows, live, with cursor and scrollback.
- **Answers.** When Claude asks you to choose, swipes move and a tap chooses.
- **Voice.** Tap, speak, check the text, tap to send it.
- **Start and end sessions** from the glasses or the phone. Ending asks first.
- **Voice sessions.** The first version's mode is still there: Claude without a terminal, shown as a short transcript.

## Pictures

These are renders of the app in a browser, not photos of glasses. The computers and sessions are invented. Terminal screens and icons are drawn pixel for pixel. The other text uses a similar font, because the glasses' own font is not public.

| | |
|---|---|
| ![List of computers](docs/images/home.png)<br>Computers | ![Sessions of one computer](docs/images/sessions.png)<br>Sessions on one computer |
| ![Claude at work in the terminal](docs/images/working.png)<br>Claude at work | ![Claude asks before an edit](docs/images/question.png)<br>Claude asks: swipe and tap |
| ![Recognised speech before it is sent](docs/images/speak.png)<br>Check what you said, then send it | ![Older lines of a session](docs/images/scrollback.png)<br>Scrolled back |
| ![Larger terminal text](docs/images/large.png)<br>Larger text, 62 by 16 | ![Terminal as plain text](docs/images/plain.png)<br>Plain text |
| ![Menu with keys](docs/images/menu.png)<br>Menu: double tap | ![Confirm ending a session](docs/images/end.png)<br>Ending asks first |
| ![A computer ssh does not trust yet](docs/images/unreachable.png)<br>A computer that cannot be reached | ![Connection lost](docs/images/reconnecting.png)<br>Connection lost: it tries again |
| ![A voice session](docs/images/voice.png)<br>A voice session | <img src="docs/images/phone.png" width="240" alt="The phone page"><br>The phone page |

## Quick Start

```bash
git clone https://github.com/sam-siavoshian/claude-code-g2.git
cd claude-code-g2
cp backend/.env.example backend/.env   # then put your OpenAI key in it
./dev.sh
```

The script installs what is missing, starts the backend, a tunnel and the frontend, and prints a QR code. Scan it with the Even Realities App.

### Requirements

- **macOS** with Claude Code logged in via `claude auth login` ([install Claude Code](https://code.claude.com))
- **[Homebrew](https://brew.sh)** (the dev script uses it to install `tmux`, `cloudflared`, `qrencode`)
- **tmux 3.2 or newer** on every computer you want to see
- **OpenAI API key** for Whisper transcription (~$0.006/min), set in `backend/.env`
- **Even Realities G2 glasses** and the Even Realities App on your phone
- Optional: [Tailscale](https://tailscale.com), to reach your other computers

### Your sessions

The app shows what runs inside tmux. To have a session on your desk and on your glasses, start it in tmux:

```bash
tmux new -s shop
claude
```

You can also start one from the glasses. To open that one on your computer, run `tmux attach` and pick it with `Ctrl-b s`.

### Your other computers

The backend asks `tailscale status` for your computers and connects to them with your normal `ssh`. For each computer:

1. Install Tailscale, tmux and Claude Code on it.
2. Turn on its ssh server. On a Mac: System Settings, General, Sharing, Remote Login.
3. Make sure your ssh key works without a password prompt. `ssh-copy-id user@computer` sets that up.
4. Connect once by hand with `ssh computer`, to accept its host key.

If the user name differs there, set it in `~/.ssh/config` or in the config below. Only macOS, Linux, FreeBSD and OpenBSD computers that belong to your own Tailscale user are listed. Others appear only if you add them.

## Controls

| Gesture | In a list | In a terminal | In a terminal, when Claude asks |
|---|---|---|---|
| **Swipe** | Move | Scroll one page | Move between the answers |
| **Tap** | Open | Speak | Choose |
| **Double tap** | Back | Back to the live screen if scrolled, else the menu | Menu |

A tap answers only after the question has been on the glasses for one second, so a second tap cannot approve something you have not seen. Earlier taps do nothing.

The menu has Speak, Enter, Escape, Tab, Shift + Tab, Up, Down, Ctrl + C, the text size, plain text, and End session.

Full-screen programs that keep no scrollback, such as `vim` or `less`, get Page Up and Page Down from a swipe.

In a voice session a tap speaks and a double tap goes to the newest line or opens its menu. In the list of voice sessions a double tap on one deletes it, after asking.

## Configure

### `backend/.env`

```bash
OPENAI_API_KEY=sk-...   # required for Whisper
PORT=8787               # optional, default 8787
```

### `~/.cc-g2/config.json` (made on first start)

```json
{
  "token": "<auto-generated bearer token>",
  "projects": [
    { "name": "myapp", "path": "/Users/you/code/myapp" }
  ],
  "defaultProjectName": "myapp",
  "permissionMode": "bypassPermissions",
  "model": "sonnet",
  "terminal": {
    "devices": [
      { "name": "homelab", "user": "dev" },
      { "name": "buildbox", "host": "buildbox.example.com", "port": 2222 }
    ],
    "hidden": ["old-laptop"]
  }
}
```

`projects`, `permissionMode` and `model` are for voice sessions. A new terminal session on this computer starts in the default project. On another computer it starts in the home folder.

The `terminal` part is optional. Restart the backend after a change.

| Field | Default | Meaning |
|---|---|---|
| `tailscale` | `true` | Find computers with Tailscale |
| `devices` | `[]` | Add a computer, or change how a found one is reached: `name`, `host`, `user`, `port`, `tmuxSocket` (for `tmux -L`) |
| `hidden` | `[]` | Names to leave out. The backend's own computer always stays |
| `claudePermissionMode` | `"default"` | For new Claude terminals: `default`, `acceptEdits`, `plan` or `bypassPermissions` |
| `resizeWindows` | `true` | Give the tmux window the size of the glasses while you look at it |

## How It Works

```
┌──────────────────────────────┐
│  frontend/ (Vite + React)    │
│  runs in phone WebView       │
│  • terminal/ computers,      │
│              live screens    │
│  • glass/    HUD drawing     │
│  • audio.ts  mic capture     │
└──────────────┬───────────────┘
               │ HTTP(S) + Bearer token
               ▼
┌──────────────────────────────┐
│  backend/ (Bun + Express)    │
│  • /transcribe  → Whisper    │
│  • /terminal    → tmux, ssh  │
│  • /sessions    → voice mode │
│  • /events      → SSE stream │
└──────────────────────────────┘
```

**Terminals.** tmux already keeps an exact copy of each screen. The backend attaches to a session as a tmux control client, locally or through `ssh`. When the session prints something, it reads the screen and sends the lines that changed. The phone draws them with a bitmap font and sends them to the glasses as four pictures, and only those that changed.

**Voice sessions.** The backend runs `claude -p` with JSON in and out, saves the events in `~/.cc-g2/sessions.json`, and streams them to the phone.

## How close is it to the real terminal?

The app asks tmux for a window of exactly 80 by 22, so programs lay themselves out for the glasses. What you read is what the program drew, cell for cell. The tests compare the streamed screen with tmux's own.

These things differ:

- **Size.** 80 by 22 is the most that fits the 576 by 288 display with this font. While you look at a session, its window has that size on your computer too. When you leave, a window that is open elsewhere gets its size back. Set `resizeWindows` to `false` to keep the size. You then see the part around the cursor.
- **Colour.** The display has 16 shades of green. Colours become shades.
- **Speed.** The glasses take pictures one at a time, four for a full screen. [Community notes](https://github.com/nickustinov/even-g2-notes) put one at about 0.2 seconds, so a full redraw would take most of a second and a small change less. In-between frames are skipped, so you always get the newest one.
- **Some characters.** Emoji and other scripts are drawn with the phone's fonts and may look rough. Right-to-left text is not reordered.

If the glasses refuse the pictures, the app changes to plain text by itself.

## Limits

- **The terminal has not been tested on real glasses yet.** Its automated tests use a real tmux, but stand-ins for the Even app, `ssh` and Claude Code. Expect rough edges, and please report them.
- Only sessions inside tmux are visible.
- The backend and `dev.sh` are made for macOS. The other computers can run Linux.
- Whether Claude waits or works is read from its screen. A new Claude Code version can change that text and make the status wrong. The terminal itself keeps working.
- At most 6 open terminals and 12 connected apps at a time.
- Live streams through the Cloudflare tunnel are untested. The same network, or your Mac's Tailscale address, is the surer way.

## Security

**The bearer token gives full shell access to this computer and to every computer in the list.** Treat it like an SSH private key.

- The token is made on first start and stored in `~/.cc-g2/config.json` with file mode `0600`. If it leaks, delete that file and restart. A new one is made.
- The backend listens on all network interfaces, and `dev.sh` also opens a public Cloudflare tunnel to it. The token is what protects it. On a network you do not trust, use the tunnel address, because plain HTTP does not hide the token.
- If you do not want the backend to reach other computers, set `"terminal": { "tailscale": false }`.
- Terminal routes accept the token only in the `Authorization` header, never in a URL.
- ssh uses your keys only. The app never asks for or stores a password. It does not accept unknown host keys, and does not forward your ssh agent.
- Computers and sessions are checked against the known list. Spoken text reaches tmux as plain characters, without control keys.
- New Claude terminals ask for permission as usual, because you can answer on the glasses.
- Voice sessions run with `--dangerously-skip-permissions` by default, since they cannot show those questions. You can change this in the settings on the phone.

## Project Layout

```
backend/src/
  index.ts                Express app + routes
  config.ts               Config & bearer token
  auth.ts                 Bearer middleware
  events.ts               SSE pub-sub hub
  transcribe.ts           Whisper endpoint
  sessions/               Voice sessions: claude process, store
  terminal/
    tailscale.ts          Finds computers
    devices.ts            Tailscale + config = the list
    host.ts               A shell on this computer or over ssh
    tmux.ts               tmux commands and their output
    viewer.ts             Follows one live screen
    hub.ts                Keeps the list of sessions up to date
    routes.ts             /api/terminal

frontend/src/
  terminal/               Terminal pages, gestures, streams
  glass/
    AppGlasses.tsx        Connects pages, gestures and microphone
    display/              Fonts, drawing, and sending to the glasses
    screens/              Voice session pages
  screens/                Phone pages

frontend/preview/         The glasses display in a browser
```

## Manual Run (without `./dev.sh`)

```bash
# terminal 1: backend
cd backend && bun install && bun run dev

# terminal 2: tunnel
cloudflared tunnel --url http://127.0.0.1:8787

# terminal 3: frontend
cd frontend && bun install && bun run dev

# terminal 4: sideload
cd frontend && bunx @evenrealities/evenhub-cli qr --url "http://<lan-ip>:5173"
```

### Try it without glasses

With backend and frontend running, open `http://localhost:5173/preview/` in a browser and enter the backend address and token on the page. Arrow keys swipe, Enter taps, Escape double taps.

Or use Even's own simulator:

```bash
bun i -g @evenrealities/evenhub-simulator
evenhub-simulator http://localhost:5173
```

## Contributing

PRs welcome. Keep them small. See [CONTRIBUTING.md](./CONTRIBUTING.md).

```bash
cd backend && bun run typecheck && bun test
cd frontend && bun run build && bun test
```

## Built With

- [Claude Code CLI](https://code.claude.com)
- [Even Realities G2](https://www.evenrealities.com)
- [even-toolkit](https://github.com/fabioglimb/even-toolkit), glasses UI helpers
- [tmux](https://github.com/tmux/tmux)
- [Tailscale](https://tailscale.com)
- [Bun](https://bun.sh)
- [OpenAI Whisper](https://openai.com/research/whisper), speech to text
- [Cloudflare Tunnels](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/)
- [misc-fixed](https://www.cl.cam.ac.uk/~mgk25/ucs-fonts.html), Markus Kuhn's public domain terminal fonts

## License

[MIT](./LICENSE) © Saam Siavoshian

## Author

**Saam Siavoshian**
- X: [@samsiavoshian](https://x.com/samsiavoshian)
- Email: samsiavoshian2009@gmail.com
