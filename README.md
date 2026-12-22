# El Taller de Meix — LiveKit A/V (`tallerdemeix-livekit`)

Modern, lightweight, **100% free LiveKit A/V Client** for **Foundry VTT v12, v13 & v14** with **Simulcast**, **Dynacast**, **Smart Bandwidth Saver**, and bilingual UI (**EN / ES**).

- **Foundry VTT Package:** [foundryvtt.com/packages/tallerdemeix-livekit](https://foundryvtt.com/packages/tallerdemeix-livekit)
- **Dedicated European LiveKit Server (Spain & EU, low latency):** [Servidor LiveKit para Foundry VTT en Europa y España — El Taller de Meix](https://tallerdemeix.com/livekit-foundryvtt-europa)
- **Video Tutorial:** [Watch on YouTube](https://www.youtube.com/watch?v=WxdUHlhqjYE)

## Two Server Modes

### 1. Custom Server / LiveKit Cloud (100% Free — BYOS)
Connect to any self-hosted [LiveKit](https://livekit.io/) server or **LiveKit Cloud** instance:
1. Open **Module Settings → El Taller de Meix - LiveKit A/V**.
2. Set **LiveKit Server Mode** to **Custom Server / LiveKit Cloud (Free)**.
3. Enter your **Server URL** (`wss://...`), **API Key**, and **API Secret**.
   - Your API Secret is stored **locally in the GM's browser only** (`scope: "client"`). Room JWTs are signed locally via the browser's Web Crypto API (`crypto.subtle`) and issued per player over Foundry's socket — players never receive your API Secret.

### 2. El Taller de Meix — Dedicated European LiveKit Server (1-Click Setup · Spain & EU)
Playing from **Spain or Europe** and don't want to self-host, configure TURN/SSL, or hit LiveKit Cloud's 50 GB/month free tier limit?
- Support **El Taller de Meix** on [Patreon](https://www.patreon.com/c/tallerdemeix) to get instant 1-click access to our **dedicated European LiveKit server** (`wss://livekit.tallerdemeix.com`, ~30–45 ms RTT across Spain & EU) plus our full Foundry VTT audiovisual suite.
- Just paste your personal key from [tallerdemeix.com/livekit-foundryvtt-europa](https://tallerdemeix.com/livekit-foundryvtt-europa) and your players connect automatically.

## Features
- Native Foundry VTT **v12 / v13 / v14** `AVClient` integration.
- **Smart Bandwidth Saver (enabled by default):** automatically requests low-bitrate simulcast layers (~160 kbps) when cameras are small in the sidebar and upgrades to HD when cameras are enlarged (Conversation Mode, Spotlight, or External Window) — works on LiveKit Cloud and self-hosted servers without pausing cameras.
- **4 selectable camera quality profiles:** Data Saver / LiveKit Cloud (`240p · 180 kbps · 15 fps`), Low (`360p · 350 kbps · 20 fps`), Medium (`540p · 650 kbps · 24 fps`), and High (`720p · 1200 kbps · 30 fps`), with Simulcast, Dynacast, and Audio DTX.
- **Spectator / Recorder Mode:** hide your own camera/tile while still seeing and hearing everyone else (great for recording sessions).
- Clean track separation for [1080p Screen Share](https://foundryvtt.com/packages/tallerdemeix-compartir-pantalla), [Cameras & Private Rooms](https://foundryvtt.com/packages/tallerdemeix-camaras), and live stereo background music (`tdm-bgm-audio`).
- Built-in 2-minute free HTTPS guide (**Cloudflare Tunnel**) for self-hosted GMs without SSL.

---

## 🇪🇸 En Español — Servidor LiveKit para Foundry VTT en España y Europa

**El Taller de Meix - LiveKit A/V** es un cliente LiveKit **100% gratuito** para **Foundry VTT (v12, v13 y v14)** pensado para partidas de rol online con audio y vídeo HD estables sin sobrecargar el PC de los jugadores:

- **Modo gratuito (Servidor propio / LiveKit Cloud):** incluye **Ahorro Inteligente de ancho de banda** y modo **Ahorro (240p · 180 kbps)** para estirar al máximo la cuota gratuita de LiveKit Cloud.
- **Servidor LiveKit dedicado en Europa (baja latencia desde España):** si no quieres montar servidor ni preocuparte por los 50 GB/mes de LiveKit Cloud, puedes conectar en **1 clic** a nuestro servidor europeo desde **[tallerdemeix.com/livekit-foundryvtt-europa](https://tallerdemeix.com/livekit-foundryvtt-europa)**.

## License
MIT License — see [LICENSE](LICENSE). Includes `livekit-client` under Apache 2.0 (`vendor/LICENSE-livekit-client`).
