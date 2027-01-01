# OpenClaw HUB

A self-hosted web interface for your OpenClaw agents. Bring several gateways into
one place, with streaming chat, conversation history, projects, search, files and
per-user access.

**Independent community project. Not an official OpenClaw product.**
This is the community preview: a standalone **web + optional Linux desktop
edition**, based on Hub 1.10.3. The interface is currently Spanish-first. A
running OpenClaw gateway and its model configuration are required; this
repository does not include models, API credits or a gateway.

## Features

- Multiple agents/gateways, persistent conversations, history and search.
- A dedicated agent rail with stable vector marks for the bundled designs and
  deterministic initials and tones for any other configured agent.
- Streaming responses, native progress, pending inputs and confirmed STOP.
- Model and reasoning controls using capabilities advertised by your gateway.
- Global search (Ctrl/Cmd + K) for agents, titles, messages and recent work,
  always filtered through the same permissions as the conversation list.
- Account-scoped projects that group conversations, deliverables and decisions
  without copying messages or sharing them with other accounts.
- Blocking and optional questions, tool approvals and reconnect recovery.
- Uploads, previews and authorized native deliverables.
- **Work** gathers pending requests, active chats and recent files across the
  agents you can already access. Read PDF, Word, Excel and HTML safely; view
  images and play compatible videos without leaving the conversation.
- Zoom the photo, not the chat: pinch on mobile, use the wheel on desktop,
  or use the viewer buttons. Drag to pan and choose **Ajustar** to fit again.
- One **⋯** menu with **Work**, **Doc** and **Skill**. The document editor and
  skill review appear only when enabled for your account and agent.
- Optional chat-local document drafts, explicit first save and cancel, and
  export for supported layouts. [Enable Documents](docs/INSTALL.md#optional-documents).
- Optional private reminders: due items, quiet hours and grouped notices are
  scoped to the authenticated account and its own conversations. Disabled by
  default; the operator configures a private policy and the optional connector.
- Dark controls, native pickers and consistent panel surfaces, including dark
  select menus, focus outlines and touch/accessibility fallbacks.
- File drag-and-drop recovery, including the Linux desktop X11/XWayland file-drop path.
- Optional voice notes and spoken replies using a local voice service you operate.
- Scrypt password hashes, signed login cookies and per-user agent/conversation access.
- Mobile reading-first layout: compact metadata menu when the keyboard reduces height,
  one row for activity/progress/files, and one shared scroll area for questions.
- Supported OpenAI subscription quotas with native conversation token totals
  in their detail view, separate from context usage; absent quota data stays hidden.
- Optional Workshop skill review for explicitly authorized users.
- Responsive layout and installable PWA; optional browser notifications.

Features depend on your gateway's capabilities. The supplied regression tests use
inert local gateways, not real models. This is not a hosted service or a sandbox
for anonymous visitors. Read [security and isolation](SECURITY.md) before sharing
access with other people.

## Quick start — Linux + Docker Compose

Prerequisites: Linux, Docker with Compose v2, and an existing OpenClaw gateway.
Host networking lets the container reach a gateway listening on host loopback.
For macOS/Windows use the [Node installation](docs/INSTALL.md) instead; the supplied
Compose recipe is Linux-only.

```bash
mkdir -m 700 data
cp examples/agents.example.json data/agents.json
cp examples/branding.example.json data/branding.json
cp .env.example .env
chmod 600 data/agents.json .env
```

Edit `data/agents.json`: replace the placeholder token with your gateway token and
check its actual WebSocket URL/port. The sample port is not auto-discovered. `id`
is a unique Hub identifier; `gatewayAgentId` is the native OpenClaw agent ID.
Leave `fileRoots.published` empty unless you explicitly want workspace-file fallback.
It does not disable authorized native deliverables.

```bash
docker compose up -d --build
docker compose logs hub
```

Open **http://127.0.0.1:18900** on the host. The first-start log contains the
generated password for **admin**. Store it privately; there is no default password.
If the gateway asks for device pairing, approve the exact device ID shown in the
log on that gateway's host. Do not disable gateway authentication or pairing.

Keep the loopback default. Remote access, HTTPS, backups, adding users and
troubleshooting: [installation guide](docs/INSTALL.md).

## Development and checks

Requires Node.js 22.13 or newer; Node 22 is the container baseline.

```bash
npm ci
npx playwright-core install --with-deps chromium
npm test
```

Playwright downloads a pinned Chromium for the account-boundary browser check.
On Linux, `--with-deps` may need administrator access to install browser libraries;
use `CHROMIUM_PATH` to select a compatible browser already installed.

Tests exercise the real backend against simulated local gateways: authentication,
user/session isolation, account-scoped projects, private reminder turns, file
boundaries, native question contracts and artifacts. The voice route contract and
local realtime proxy are tested with inert local services. Isolated browser
fixtures check clipboard and drag-and-drop recovery. Public CI also covers usage,
model settings, skill-review authorization, mobile reading space, keyboard
geometry and touch-scrolling questions. With FFmpeg and Google Chrome installed,
`CHROMIUM_PATH="$(command -v google-chrome)" npm run test:viewer` adds single-menu
checks and native playback tests with generated sample media. The same setup with
`npm run test:zoom` checks mouse and emulated touch gestures, with a positive
control to distinguish image magnification from browser zoom. Emulation does not
certify a physical IME or phone. They do not use production credentials or call
models. CI also builds the Docker image. Test fixture credentials and names are
synthetic.

## Optional Linux desktop client

Connect to your local Hub or an existing HTTPS Hub with a separate sandboxed
desktop window, native attachments, download management and notifications:

```bash
bash desktop/install.sh
```

Open **OpenClaw HUB** in the applications menu. It connects to localhost:18900 by
default; set your own server in its private configuration. No gateway credentials
or saved login are bundled. Requires Node 22.12+, npm and a Linux graphical desktop.
The installer downloads the pinned Electron runtime. The desktop client
(1.1.1-community.1) is optional and versioned separately; it adds focus mode,
workspace shortcuts, searchable downloads and a manual, guarded interface refresh.
Its configuration, profile, launcher and application id are separate from an
existing installation; it does not start the server or include models.
Full setup, features and sandbox requirements: [desktop/README.md](desktop/README.md).

## Optional reminders

Private reminders are disabled unless the operator creates private policy files
under `data/` with mode `0600`. Each record is tied to the authenticated account
and its own conversation; shared chats never distribute another user's reminders,
and an installed policy is not a credential for agents. The optional native
connector source is under `integrations/hub-agenda/`; no policy, service token,
mailbox, model or automation is included by default. See the
[installation guide](docs/INSTALL.md#optional-private-reminders).

## Optional voice

Voice is disabled unless you provide `data/voice.json` (mode `0600`) mapping each
Hub agent to a **local** HTTP voice service. The service is not included in this
package, and no model, API credit, cloud account or fallback is provided. Audio
and transcripts are not sent to a model by the Hub; the configured local service
performs STT/TTS. Keep its URL on loopback and never expose its token.

See `examples/voice.example.json` and the voice section in
[docs/INSTALL.md](docs/INSTALL.md). Without this file the microphone controls are
not shown and no voice endpoint is probed. The Linux desktop asks for native
microphone-only consent on first use and can revoke it from its toolbar.

## Compatibility and scope

This implementation targets OpenClaw's 2026.10-era APIs; pending-input handling
was originally verified against 2026.10.3. It uses signed device handshakes and
requests protocols 2–4. Advanced features need native APIs for sessions, artifacts,
questions, progress and queue state. Other releases require verification; protocol
negotiation alone does not prove feature compatibility.

Voice workers, Whisper/Kokoro models and GPU runtime are not part of this export.
The Hub only acts as an authenticated client of a service you operate. Without
such a service, text chat, files and all other features continue to work.

This export excludes operational data, repository history, client-specific public
hosting profiles and production-only test/deploy scripts. `PANEL_TENANT` is
deliberately rejected, not silently ignored. The internal support
integration and its reserved session partition are not included; every
authorized conversation stays in the general view. Use separate Hub instances and
gateways for separate trust boundaries.

## Contributing and license

See [CONTRIBUTING.md](CONTRIBUTING.md). Project code is offered under the
[MIT license](LICENSE); dependencies retain their own licenses, including MPL-2.0
for web-push. See [THIRD_PARTY.md](THIRD_PARTY.md).
`SOURCE.json` identifies the private source revision without including its history.
`MANIFEST.sha256` covers the original source package, excluding itself. Runtime
data, installed dependencies and your edits are not part of that manifest.
