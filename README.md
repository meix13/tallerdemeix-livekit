# El Taller de Meix — LiveKit A/V (`tallerdemeix-livekit`)

Modern, lightweight **LiveKit A/V Client** for **Foundry VTT v12, v13 & v14** with simulcast, dynacast, adaptive streaming, and bilingual UI (**EN / ES**).

## Two Server Modes

### 1. Custom Server / LiveKit Cloud (100% Free — BYOS)
Connect to any self-hosted [LiveKit](https://livekit.io/) server or LiveKit Cloud instance:
1. Open **Module Settings → El Taller de Meix - LiveKit A/V**.
2. Set **LiveKit Server Mode** to **Custom Server / LiveKit Cloud (Free)**.
3. Enter your **Server URL** (`wss://...`), **API Key**, and **API Secret**.
   - Your API Secret is stored **locally in the GM's browser only** (`scope: "client"`). Room JWTs are signed locally via the browser's Web Crypto API (`crypto.subtle`) and issued per player over Foundry's socket — players never receive your API Secret.

### 2. El Taller de Meix — Dedicated European LiveKit Server (1-Click Setup)
Playing from **Europe** and don't want to self-host or deal with higher latency to US servers?
- Support **El Taller de Meix** on [Patreon](https://www.patreon.com/c/tallerdemeix) to get instant access to our **dedicated European LiveKit server** (`wss://livekit.tallerdemeix.com`, low latency across Europe) plus our full Foundry VTT module suite (Polaroid Cameras & Private Rooms, 1080p Screen Share, Live Audio Stream, Session Recorder, and more).
- Just paste your personal key from [tallerdemeix.com](https://tallerdemeix.com) and your players connect automatically.

## Features
- Native Foundry VTT v12 / v13 / v14 `AVClient` integration.
- Simulcast, Dynacast, Adaptive Stream, and 3 selectable camera quality profiles (`360p`, `480p`, `720p`).
- Clean track separation for screen sharing (`screen_share` / `screen_share_audio`) and live background music (`tdm-bgm-audio`).
- Built-in 2-minute free HTTPS guide (Cloudflare Tunnel) for self-hosted GMs.

## License
MIT License — see [LICENSE](LICENSE). Includes `livekit-client` under Apache 2.0 (`vendor/LICENSE-livekit-client`).
