import { MODULE_ID, TallerDeMeixLiveKitClient } from "./livekit-client-wrapper.js";

const SOCKET_NAME = `module.${MODULE_ID}`;
let _langOverrideDict = null;
let _pendingJoinCode = null;

async function loadLangOverride(lang) {
  if (lang !== "en" && lang !== "es") {
    _langOverrideDict = null;
    return;
  }
  try {
    const res = await fetch(`modules/${MODULE_ID}/lang/${lang}.json`);
    if (res.ok) _langOverrideDict = await res.json();
  } catch {
    _langOverrideDict = null;
  }
}

function t(key) {
  const ov = _langOverrideDict?.[key];
  if (typeof ov === "string") return ov;
  return globalThis.game?.i18n?.localize(key) || key;
}

function getPortalUrl() {
  try {
    return (game.settings.get(MODULE_ID, "portalUrl") || "https://tallerdemeix.com").replace(/\/+$/, "");
  } catch {
    return "https://tallerdemeix.com";
  }
}

function getApiKey() {
  try {
    return (game.settings.get(MODULE_ID, "apiKey") || "").trim();
  } catch {
    return "";
  }
}

function getStoredJoinCode() {
  if (_pendingJoinCode) return _pendingJoinCode.trim();
  try {
    return (game.settings.get(MODULE_ID, "activeJoinCode") || "").trim();
  } catch {
    return "";
  }
}

async function setStoredJoinCode(code) {
  if (!game.user?.isGM) return;
  const clean = String(code || "");
  if (!game.ready) {
    _pendingJoinCode = clean;
    return;
  }
  _pendingJoinCode = null;
  try {
    await game.settings.set(MODULE_ID, "activeJoinCode", clean);
  } catch (err) {
    console.warn(`${MODULE_ID} | No se pudo guardar activeJoinCode:`, err);
  }
}

async function requestGMSession() {
  const apiKey = getApiKey();
  if (!apiKey) {
    ui.notifications?.warn(t("TDM_LIVEKIT.Notify.MissingKey"));
    return null;
  }
  const url = `${getPortalUrl()}/api/livekit/session`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      apiKey,
      worldId: game.world?.id || "world",
      worldTitle: game.world?.title || "Foundry VTT",
      userId: game.user?.id,
      userName: game.user?.name || "GM"
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    const msg = data.error || `HTTP ${res.status}`;
    ui.notifications?.error(`${t("TDM_LIVEKIT.Notify.SessionError")} (${msg})`);
    return null;
  }
  await setStoredJoinCode(data.joinCode);
  game.socket?.emit(SOCKET_NAME, { action: "joinCodeReady", joinCode: data.joinCode });
  return data;
}

async function requestPlayerJoin(joinCode) {
  if (!joinCode) return null;
  const url = `${getPortalUrl()}/api/livekit/join`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      joinCode,
      userId: game.user?.id,
      userName: game.user?.name || "Jugador"
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    console.warn(`${MODULE_ID} | Join fallido:`, data.error || res.status);
    return null;
  }
  return data;
}

const BaseAVClient = foundry?.av?.AVClient ?? globalThis.AVClient;

export class TallerDeMeixAVClient extends BaseAVClient {
  constructor(master, settings) {
    super(master, settings);
    this._liveKitClient = new TallerDeMeixLiveKitClient(this);
    this._socketBound = false;
    this._connecting = false;
    Hooks.callAll("liveKitClientAvailable", this._liveKitClient);
  }

  async initialize() {
    this._bindSocket();
    this._liveKitClient.initializeRoom();
    Hooks.callAll("liveKitClientInitialized", this._liveKitClient);
    return true;
  }

  _bindSocket() {
    if (this._socketBound || !game.socket) return;
    this._socketBound = true;
    game.socket.on(SOCKET_NAME, async (payload) => {
      if (!payload || typeof payload !== "object") return;
      if (payload.action === "requestJoinCode" && game.user?.isGM) {
        const existing = getStoredJoinCode();
        if (existing) {
          game.socket.emit(SOCKET_NAME, { action: "joinCodeReady", joinCode: existing });
        } else if (getApiKey()) {
          await requestGMSession();
        }
      } else if (payload.action === "joinCodeReady" && !game.user?.isGM && payload.joinCode) {
        if (!this._liveKitClient._connected && !this._connecting) {
          this.connect(payload.joinCode);
        }
      }
    });
  }

  async connect(overrideJoinCode = null) {
    if (this._connecting) return false;
    this._connecting = true;
    try {
      this._bindSocket();
      let sessionData = null;

      if (game.user?.isGM) {
        sessionData = await requestGMSession();
      } else {
        const code = overrideJoinCode || getStoredJoinCode();
        if (code) {
          sessionData = await requestPlayerJoin(code);
        }
        if (!sessionData) {
          ui.notifications?.info(t("TDM_LIVEKIT.Notify.WaitingGM"));
          game.socket?.emit(SOCKET_NAME, { action: "requestJoinCode" });
          return false;
        }
      }

      if (!sessionData?.url || !sessionData?.token) return false;

      await this._liveKitClient.connect(sessionData.url, sessionData.token, sessionData.roomName);
      await this.updateLocalStream();
      ui.notifications?.info(t("TDM_LIVEKIT.Notify.Connected"));
      return true;
    } catch (err) {
      console.error(`${MODULE_ID} | Error conectando a LiveKit:`, err);
      ui.notifications?.error(`${t("TDM_LIVEKIT.Notify.SessionError")} (${err.message})`);
      return false;
    } finally {
      this._connecting = false;
    }
  }

  async disconnect() {
    await this._liveKitClient.disconnect();
    return true;
  }

  getConnectedUsers() {
    return Array.from(this._liveKitClient.liveKitParticipants.keys());
  }

  getMediaStreamForUser(userId) {
    return this._liveKitClient.getMediaStreamForUser(userId);
  }

  getLevelsStreamForUser(userId) {
    return this._liveKitClient.getMediaStreamForUser(userId);
  }

  isAudioEnabled() {
    const mode = this.settings?.world?.mode ?? 0;
    const worldAllowsAudio = mode === 1 || mode === 3;
    return Boolean(this._liveKitClient?._connected && worldAllowsAudio);
  }

  isVideoEnabled() {
    const mode = this.settings?.world?.mode ?? 0;
    const worldAllowsVideo = mode === 2 || mode === 3;
    return Boolean(this._liveKitClient?._connected && worldAllowsVideo);
  }

  async toggleAudio(enable) {
    const target = enable === undefined ? !this._liveKitClient.isAudioEnabled() : Boolean(enable);
    const deviceId = this.settings?.client?.audioSrc;
    await this._liveKitClient.setMicrophoneEnabled(target, deviceId);
  }

  async toggleBroadcast(broadcast) {
    await this.toggleAudio(Boolean(broadcast));
  }

  async toggleBroadcastAudio(broadcast) {
    await this.toggleAudio(Boolean(broadcast));
  }

  async toggleVideo(enable) {
    const target = enable === undefined ? !this._liveKitClient.isVideoEnabled() : Boolean(enable);
    const deviceId = this.settings?.client?.videoSrc;
    await this._liveKitClient.setCameraEnabled(target, deviceId);
  }

  async toggleBroadcastVideo(broadcast) {
    await this.toggleVideo(Boolean(broadcast));
  }

  async updateLocalStream() {
    const mode = this.settings?.world?.mode ?? 0;
    const selfUser = this.settings?.client?.users?.[game.user?.id] || {};
    const isMuted = Boolean(selfUser.muted ?? this.settings?.client?.muted);
    const isHidden = Boolean(selfUser.hidden ?? this.settings?.client?.hidden);
    const wantAudio = (mode === 1 || mode === 3) && !isMuted;
    const wantVideo = (mode === 2 || mode === 3) && !isHidden;
    try {
      await this.toggleAudio(wantAudio);
    } catch (err) {
      console.warn(`${MODULE_ID} | No se pudo activar micrófono:`, err?.message || err);
    }
    try {
      await this.toggleVideo(wantVideo);
    } catch (err) {
      console.warn(`${MODULE_ID} | No se pudo activar cámara:`, err?.message || err);
    }
  }

  async setUserVideo(userId, videoElement) {
    const el = videoElement instanceof HTMLElement ? videoElement : videoElement?.[0];
    if (!el) return;
    const track = this._liveKitClient.getUserVideoTrack(userId);
    if (track) {
      track.attach(el);
      el.muted = true;
      el.playsInline = true;
      try {
        await el.play();
      } catch {
        // autoplay policy
      }
    } else {
      el.srcObject = null;
    }
  }

  async onSettingsChanged(changed) {
    try {
      super.onSettingsChanged?.(changed);
    } catch {
      // ignore
    }
    const keys = new Set(Object.keys(foundry.utils.flattenObject(changed || {})));
    const uid = game.user?.id;

    // Cambio de dispositivo de cámara o micrófono
    if (keys.has("client.videoSrc") || keys.has("client.audioSrc")) {
      await this.updateLocalStream();
    }

    // Cambio de mute propio o modo de voz
    if (uid && (keys.has(`client.users.${uid}.muted`) || keys.has("client.voice.mode"))) {
      const mode = this.settings?.world?.mode ?? 0;
      const selfUser = this.settings?.client?.users?.[uid] || {};
      const wantAudio = (mode === 1 || mode === 3) && !selfUser.muted;
      try {
        await this.toggleAudio(wantAudio);
      } catch (err) {
        console.warn(`${MODULE_ID} | Error cambiando estado de micrófono:`, err?.message || err);
      }
    }

    // Cambio de ocultar/mostrar cámara propia
    if (uid && keys.has(`client.users.${uid}.hidden`)) {
      const mode = this.settings?.world?.mode ?? 0;
      const selfUser = this.settings?.client?.users?.[uid] || {};
      const wantVideo = (mode === 2 || mode === 3) && !selfUser.hidden;
      try {
        await this.toggleVideo(wantVideo);
      } catch (err) {
        console.warn(`${MODULE_ID} | Error cambiando estado de cámara:`, err?.message || err);
      }
    }

    const sinkId = this.settings?.client?.audioSink;
    if (sinkId && this._liveKitClient?._audioElements) {
      for (const el of this._liveKitClient._audioElements.values()) {
        if (typeof el.setSinkId === "function") {
          el.setSinkId(sinkId).catch(() => {});
        }
      }
    }
  }

  async _enumerate(kind) {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const map = { default: "Default" };
      for (const d of devices) {
        if (d.kind === kind && d.deviceId) {
          map[d.deviceId] = d.label || `${kind} (${d.deviceId.slice(0, 6)})`;
        }
      }
      return map;
    } catch {
      return { default: "Default" };
    }
  }

  async getAudioSinks() {
    return this._enumerate("audiooutput");
  }

  async getAudioSources() {
    return this._enumerate("audioinput");
  }

  async getVideoDevices() {
    return this._enumerate("videoinput");
  }
}

Hooks.once("init", () => {
  console.log(`${MODULE_ID} | Registrando TallerDeMeixAVClient en CONFIG.WebRTC.clientClass`);
  if (CONFIG?.WebRTC) {
    CONFIG.WebRTC.clientClass = TallerDeMeixAVClient;
  }

  game.settings.register(MODULE_ID, "language", {
    name: "TDM_LIVEKIT.Settings.Language.Name",
    hint: "TDM_LIVEKIT.Settings.Language.Hint",
    scope: "client",
    config: true,
    type: String,
    choices: {
      auto: "TDM_LIVEKIT.Settings.Language.Auto",
      en: "English",
      es: "Español"
    },
    default: "auto",
    onChange: (val) => loadLangOverride(val)
  });

  game.settings.register(MODULE_ID, "apiKey", {
    name: "TDM_LIVEKIT.Settings.ApiKey.Name",
    hint: "TDM_LIVEKIT.Settings.ApiKey.Hint",
    scope: "client",
    config: true,
    type: String,
    default: "",
    onChange: () => {
      if (game.user?.isGM && game.webrtc?.client instanceof TallerDeMeixAVClient) {
        game.webrtc.connect?.();
      }
    }
  });

  game.settings.register(MODULE_ID, "portalUrl", {
    name: "TDM_LIVEKIT.Settings.PortalUrl.Name",
    hint: "TDM_LIVEKIT.Settings.PortalUrl.Hint",
    scope: "world",
    config: true,
    type: String,
    default: "https://tallerdemeix.com"
  });

  game.settings.register(MODULE_ID, "videoQuality", {
    name: "TDM_LIVEKIT.Settings.VideoQuality.Name",
    hint: "TDM_LIVEKIT.Settings.VideoQuality.Hint",
    scope: "client",
    config: true,
    type: String,
    choices: {
      low: "TDM_LIVEKIT.Settings.VideoQuality.Low",
      medium: "TDM_LIVEKIT.Settings.VideoQuality.Medium",
      high: "TDM_LIVEKIT.Settings.VideoQuality.High"
    },
    default: "medium"
  });

  game.settings.register(MODULE_ID, "activeJoinCode", {
    scope: "world",
    config: false,
    type: String,
    default: ""
  });

  const BaseMenuApp = foundry?.applications?.api?.ApplicationV2 ?? globalThis.FormApplication;
  if (BaseMenuApp) {
    class TdmLiveKitSslGuideMenu extends BaseMenuApp {
      render() {
        openSslGuideModal();
        return this;
      }
    }
    game.settings.registerMenu(MODULE_ID, "sslGuide", {
      name: "TDM_LIVEKIT.Settings.SslGuide.Name",
      label: "TDM_LIVEKIT.Settings.SslGuide.Label",
      hint: "TDM_LIVEKIT.Settings.SslGuide.Hint",
      icon: "fas fa-lock",
      type: TdmLiveKitSslGuideMenu,
      restricted: false
    });
  }

  loadLangOverride(game.settings.get(MODULE_ID, "language"));
});

Hooks.once("ready", async () => {
  if (_pendingJoinCode && game.user?.isGM) {
    await setStoredJoinCode(_pendingJoinCode);
  }
  if (!window.isSecureContext) {
    ui.notifications?.warn(t("TDM_LIVEKIT.Ssl.WarnNotify"), { permanent: true });
  }
  if (game.user?.isGM && !game.scenes?.active && !canvas?.scene && !window.__tdmNoSceneWarned) {
    window.__tdmNoSceneWarned = true;
    ui.notifications?.info(t("TDM_LIVEKIT.Notify.NoActiveScene"), { permanent: true });
  }
});

function openSslGuideModal() {
  document.getElementById("tdm-lk-ssl-modal")?.remove();
  const overlay = document.createElement("div");
  overlay.id = "tdm-lk-ssl-modal";
  overlay.style.cssText =
    "position:fixed;inset:0;z-index:100000;background:rgba(6,8,13,0.78);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:18px;";

  const cmd1 = "winget install --id Cloudflare.cloudflared -e";
  const cmd2 = "cloudflared tunnel --url http://localhost:30000";

  overlay.innerHTML = `
    <div style="width:min(680px,96vw);max-height:90vh;overflow:auto;border-radius:12px;border:1px solid rgba(56,189,248,0.5);border-top:3px solid #38bdf8;background:linear-gradient(180deg,#161b26 0%,#0e121a 100%);color:#efe6d8;padding:22px 24px;box-shadow:0 20px 60px rgba(0,0,0,0.65);font-family:var(--font-primary,sans-serif);line-height:1.55;">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:12px;padding-bottom:12px;border-bottom:1px solid rgba(148,163,184,0.2);">
        <div style="display:flex;align-items:center;gap:10px;">
          <img src="modules/tallerdemeix-livekit/assets/tdm-logo.svg" alt="El Taller de Meix" style="width:28px;height:28px;object-fit:contain;" />
          <h2 style="margin:0;font-size:1.18rem;color:#e0f2fe;border:none;">${t("TDM_LIVEKIT.Ssl.ModalTitle")}</h2>
        </div>
        <button type="button" data-close style="background:rgba(148,163,184,0.16);color:#e2e8f0;border:1px solid rgba(148,163,184,0.3);border-radius:6px;padding:4px 10px;cursor:pointer;font-weight:700;">✕</button>
      </div>
      <p style="margin:0 0 14px;font-size:0.92rem;color:#cbd5e1;">${t("TDM_LIVEKIT.Ssl.ModalIntro")}</p>

      <div style="display:flex;flex-direction:column;gap:12px;">
        <div style="padding:12px 14px;border-radius:9px;background:rgba(0,0,0,0.32);border:1px solid rgba(148,163,184,0.2);">
          <div style="font-weight:700;color:#7dd3fc;margin-bottom:4px;">${t("TDM_LIVEKIT.Ssl.Step1Title")}</div>
          <p style="margin:0 0 8px;font-size:0.88rem;color:#cbd5e1;">${t("TDM_LIVEKIT.Ssl.Step1Desc")}</p>
          <div style="display:flex;align-items:center;gap:8px;background:rgba(0,0,0,0.5);padding:8px 10px;border-radius:6px;border:1px solid rgba(148,163,184,0.2);">
            <code style="flex:1;font-size:0.82rem;color:#f8fafc;word-break:break-all;">${cmd1}</code>
            <button type="button" data-copy="${cmd1}" style="background:#0284c7;color:#fff;border:none;border-radius:5px;padding:4px 10px;cursor:pointer;font-size:0.78rem;font-weight:700;">${t("TDM_LIVEKIT.Ssl.CopyBtn")}</button>
          </div>
          <p style="margin:6px 0 0;font-size:0.8rem;color:#94a3b8;">${t("TDM_LIVEKIT.Ssl.Step1Alt")}</p>
        </div>

        <div style="padding:12px 14px;border-radius:9px;background:rgba(0,0,0,0.32);border:1px solid rgba(148,163,184,0.2);">
          <div style="font-weight:700;color:#7dd3fc;margin-bottom:4px;">${t("TDM_LIVEKIT.Ssl.Step2Title")}</div>
          <p style="margin:0 0 8px;font-size:0.88rem;color:#cbd5e1;">${t("TDM_LIVEKIT.Ssl.Step2Desc")}</p>
          <div style="display:flex;align-items:center;gap:8px;background:rgba(0,0,0,0.5);padding:8px 10px;border-radius:6px;border:1px solid rgba(148,163,184,0.2);">
            <code style="flex:1;font-size:0.82rem;color:#f8fafc;word-break:break-all;">${cmd2}</code>
            <button type="button" data-copy="${cmd2}" style="background:#0284c7;color:#fff;border:none;border-radius:5px;padding:4px 10px;cursor:pointer;font-size:0.78rem;font-weight:700;">${t("TDM_LIVEKIT.Ssl.CopyBtn")}</button>
          </div>
          <p style="margin:6px 0 0;font-size:0.8rem;color:#94a3b8;">${t("TDM_LIVEKIT.Ssl.Step2Note")}</p>
        </div>

        <div style="padding:12px 14px;border-radius:9px;background:rgba(0,0,0,0.32);border:1px solid rgba(148,163,184,0.2);">
          <div style="font-weight:700;color:#7dd3fc;margin-bottom:4px;">${t("TDM_LIVEKIT.Ssl.Step3Title")}</div>
          <p style="margin:0;font-size:0.88rem;color:#cbd5e1;">${t("TDM_LIVEKIT.Ssl.Step3Desc")}</p>
        </div>
      </div>

      <div style="display:flex;justify-content:flex-end;margin-top:16px;">
        <button type="button" data-close style="background:#d98a47;color:#14100d;border:none;border-radius:7px;padding:7px 18px;cursor:pointer;font-weight:700;">${t("TDM_LIVEKIT.Ssl.CloseBtn")}</button>
      </div>
    </div>
  `;

  const close = () => {
    overlay.remove();
    window.removeEventListener("keydown", onKey);
  };
  const onKey = (ev) => {
    if (ev.key === "Escape") close();
  };
  window.addEventListener("keydown", onKey);
  overlay.addEventListener("click", (ev) => {
    if (ev.target === overlay || ev.target.closest("[data-close]")) close();
  });
  overlay.querySelectorAll("[data-copy]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const txt = btn.getAttribute("data-copy") || "";
      try {
        await navigator.clipboard.writeText(txt);
        const prev = btn.textContent;
        btn.textContent = t("TDM_LIVEKIT.Ssl.CopiedBtn");
        setTimeout(() => (btn.textContent = prev), 1400);
      } catch {
        prompt("Copy:", txt);
      }
    });
  });

  document.body.appendChild(overlay);
}

// Personalizar la pestaña "Server" de Audio/Video Configuration para evitar confusiones
// y mostrar en vivo el estado de conexión con El Taller de Meix (LiveKit).
Hooks.on("renderAVConfig", (_app, html) => {
  const root = html instanceof HTMLElement ? html : html?.[0];
  if (!root) return;

  const serverTab =
    root.querySelector('section[data-tab="server"]') ||
    root.querySelector('.tab[data-tab="server"]') ||
    root.querySelector('[data-tab="server"]:not(a):not(button)');

  if (!serverTab) return;

  // Ocultar los campos nativos de servidor (se conservan en el DOM por si el formulario los serializa)
  Array.from(serverTab.children).forEach((child) => {
    if (!child.classList.contains("tdm-livekit-server-panel")) {
      child.style.display = "none";
    }
  });

  serverTab.querySelector(".tdm-livekit-server-panel")?.remove();

  const lkClient = game.webrtc?.client?._liveKitClient;
  const isConnected = Boolean(lkClient?._connected);
  const url = lkClient?.connectedUrl || "wss://livekit.tallerdemeix.com";
  const roomName = lkClient?.connectedRoomName || lkClient?.liveKitRoom?.name || "—";
  const count = lkClient?.liveKitParticipants?.size || 0;

  const panel = document.createElement("div");
  panel.className = "tdm-livekit-server-panel";
  panel.style.cssText =
    "padding:14px 16px;border-radius:9px;border:1px solid rgba(217,138,71,0.55);border-left:3px solid #d98a47;background:linear-gradient(180deg, rgba(28,22,37,0.94) 0%, rgba(16,13,22,0.96) 100%);color:#efe6d8;margin:8px 0;line-height:1.5;box-shadow:0 4px 16px rgba(0,0,0,0.45);";

  const statusBadge = isConnected
    ? `<span style="color:#86efac;background:rgba(34,197,94,0.15);border:1px solid rgba(74,222,128,0.45);padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700;">${t("TDM_LIVEKIT.ServerPanel.Connected")}</span>`
    : `<span style="color:#f3c083;background:rgba(217,138,71,0.16);border:1px solid rgba(217,138,71,0.55);padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700;">${t("TDM_LIVEKIT.ServerPanel.Disconnected")}</span>`;

  const hintHtml = game.user?.isGM
    ? `<p style="margin:10px 0 0;font-size:0.86em;color:#a69b90;">${t("TDM_LIVEKIT.ServerPanel.HintGM")}</p>`
    : `<p style="margin:10px 0 0;font-size:0.86em;color:#a69b90;">${t("TDM_LIVEKIT.ServerPanel.HintPlayer")}</p>`;

  const isHttps = window.location.protocol === "https:";
  const isSecure = Boolean(window.isSecureContext);
  let sslAlertHtml = "";
  if (!isSecure) {
    sslAlertHtml = `
      <div style="margin-top:12px;padding:10px 12px;border-radius:7px;border:1px solid rgba(248,113,113,0.55);background:rgba(127,29,29,0.28);color:#fecaca;font-size:0.86em;">
        <div style="font-weight:700;margin-bottom:4px;">${t("TDM_LIVEKIT.Ssl.BannerNoSslTitle")}</div>
        <div>${t("TDM_LIVEKIT.Ssl.BannerNoSslText")}</div>
      </div>`;
  } else if (!isHttps && game.user?.isGM) {
    sslAlertHtml = `
      <div style="margin-top:12px;padding:10px 12px;border-radius:7px;border:1px solid rgba(56,189,248,0.45);background:rgba(14,116,144,0.22);color:#bae6fd;font-size:0.86em;">
        <div style="font-weight:700;margin-bottom:4px;">${t("TDM_LIVEKIT.Ssl.BannerLocalTitle")}</div>
        <div>${t("TDM_LIVEKIT.Ssl.BannerLocalText")}</div>
      </div>`;
  }

  panel.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px;padding-bottom:9px;border-bottom:1px solid rgba(217,138,71,0.28);">
      <div style="display:flex;align-items:center;gap:9px;">
        <img src="modules/tallerdemeix-livekit/assets/tdm-logo.svg" alt="El Taller de Meix" style="width:26px;height:26px;object-fit:contain;filter:drop-shadow(0 1px 4px rgba(0,0,0,0.65));" />
        <strong style="font-size:1.02em;color:#f0ab67;">${t("TDM_LIVEKIT.ServerPanel.Title")}</strong>
      </div>
      <div style="display:flex;align-items:center;gap:6px;">
        <span style="font-size:9.5px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#f0ab67;background:rgba(217,138,71,0.14);border:1px solid rgba(217,138,71,0.55);padding:2px 7px;border-radius:999px;">El Taller de Meix</span>
        ${statusBadge}
      </div>
    </div>
    <div style="font-size:0.9em;color:#efe6d8;display:flex;flex-direction:column;gap:4px;">
      <div><strong style="color:#a69b90;">${t("TDM_LIVEKIT.ServerPanel.Server")}</strong> <code>${url}</code></div>
      <div><strong style="color:#a69b90;">${t("TDM_LIVEKIT.ServerPanel.Room")}</strong> <code>${roomName}</code></div>
      <div><strong style="color:#a69b90;">${t("TDM_LIVEKIT.ServerPanel.Participants")}</strong> ${count}</div>
    </div>
    ${hintHtml}
    ${sslAlertHtml}
    <div style="margin-top:11px;">
      <button type="button" class="tdm-lk-open-ssl-guide" style="background:rgba(56,189,248,0.16);color:#7dd3fc;border:1px solid rgba(56,189,248,0.48);border-radius:6px;padding:6px 12px;cursor:pointer;font-size:0.84em;font-weight:600;">${t("TDM_LIVEKIT.Ssl.OpenGuideBtn")}</button>
    </div>
  `;

  panel.querySelector(".tdm-lk-open-ssl-guide")?.addEventListener("click", (ev) => {
    ev.preventDefault();
    openSslGuideModal();
  });

  serverTab.prepend(panel);
});
