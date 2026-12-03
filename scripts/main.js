import { MODULE_ID, TallerDeMeixLiveKitClient } from "./livekit-client-wrapper.js";

const SOCKET_NAME = `module.${MODULE_ID}`;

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
  try {
    return (game.settings.get(MODULE_ID, "activeJoinCode") || "").trim();
  } catch {
    return "";
  }
}

async function setStoredJoinCode(code) {
  if (!game.user?.isGM) return;
  try {
    await game.settings.set(MODULE_ID, "activeJoinCode", String(code || ""));
  } catch (err) {
    console.warn(`${MODULE_ID} | No se pudo guardar activeJoinCode:`, err);
  }
}

async function requestGMSession() {
  const apiKey = getApiKey();
  if (!apiKey) {
    ui.notifications?.warn(game.i18n.localize("TDM_LIVEKIT.Notify.MissingKey"));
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
    ui.notifications?.error(`${game.i18n.localize("TDM_LIVEKIT.Notify.SessionError")} (${msg})`);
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
          ui.notifications?.info(game.i18n.localize("TDM_LIVEKIT.Notify.WaitingGM"));
          game.socket?.emit(SOCKET_NAME, { action: "requestJoinCode" });
          return false;
        }
      }

      if (!sessionData?.url || !sessionData?.token) return false;

      await this._liveKitClient.connect(sessionData.url, sessionData.token);
      await this.updateLocalStream();
      ui.notifications?.info(game.i18n.localize("TDM_LIVEKIT.Notify.Connected"));
      return true;
    } catch (err) {
      console.error(`${MODULE_ID} | Error conectando a LiveKit:`, err);
      ui.notifications?.error(`${game.i18n.localize("TDM_LIVEKIT.Notify.SessionError")} (${err.message})`);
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
    return this._liveKitClient.isAudioEnabled();
  }

  isVideoEnabled() {
    return this._liveKitClient.isVideoEnabled();
  }

  async toggleAudio(enable) {
    const deviceId = this.settings?.client?.audioSrc;
    await this._liveKitClient.setMicrophoneEnabled(enable, deviceId);
  }

  async toggleBroadcastAudio(broadcast) {
    await this.toggleAudio(broadcast);
  }

  async toggleVideo(enable) {
    const deviceId = this.settings?.client?.videoSrc;
    await this._liveKitClient.setCameraEnabled(enable, deviceId);
  }

  async toggleBroadcastVideo(broadcast) {
    await this.toggleVideo(broadcast);
  }

  async updateLocalStream() {
    const mode = this.settings?.world?.mode ?? 0;
    const wantAudio = mode !== 0 && !this.settings?.client?.muted;
    const wantVideo = mode === 2 || mode === 3;
    try {
      await this.toggleAudio(wantAudio);
    } catch (err) {
      console.warn(`${MODULE_ID} | No se pudo activar micrófono:`, err?.message || err);
    }
    try {
      if (wantVideo && !this.settings?.client?.hidden) {
        await this.toggleVideo(true);
      } else {
        await this.toggleVideo(false);
      }
    } catch (err) {
      console.warn(`${MODULE_ID} | No se pudo activar cámara:`, err?.message || err);
    }
  }

  async setUserVideo(userId, videoElement) {
    if (!videoElement) return;
    const track = this._liveKitClient.getUserVideoTrack(userId);
    if (track) {
      track.attach(videoElement);
      videoElement.muted = true;
      videoElement.playsInline = true;
      try {
        await videoElement.play();
      } catch {
        // autoplay policy
      }
    } else {
      videoElement.srcObject = null;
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
});
