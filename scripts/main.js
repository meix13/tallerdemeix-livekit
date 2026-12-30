import { MODULE_ID, TallerDeMeixLiveKitClient } from "./livekit-client-wrapper.js";

const SOCKET_NAME = `module.${MODULE_ID}`;
const PATREON_URL = "https://www.patreon.com/c/tallerdemeix";
let _langOverrideDict = null;
let _pendingJoinCode = null;
let _pendingCustomTokenResolvers = [];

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

function getServerMode() {
  try {
    return game.settings.get(MODULE_ID, "serverMode") === "custom" ? "custom" : "managed";
  } catch {
    return "managed";
  }
}

function getCustomServerUrl() {
  try {
    return (game.settings.get(MODULE_ID, "customServerUrl") || "").trim().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function getCustomApiKey() {
  try {
    return (game.settings.get(MODULE_ID, "customApiKey") || "").trim();
  } catch {
    return "";
  }
}

function getCustomApiSecret() {
  try {
    return (game.settings.get(MODULE_ID, "customApiSecret") || "").trim();
  } catch {
    return "";
  }
}

function getCustomRoomName() {
  const raw = String(game.world?.id || "foundry-world").toLowerCase().replace(/[^a-z0-9_-]/g, "-");
  return `foundry-${raw || "world"}`;
}

function base64UrlEncodeBytes(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlEncodeJson(obj) {
  return base64UrlEncodeBytes(new TextEncoder().encode(JSON.stringify(obj)));
}

async function signLiveKitJwt({ apiKey, apiSecret, roomName, identity, name, metadata, ttlSeconds = 21600 }) {
  if (!globalThis.crypto?.subtle) {
    throw new Error("Web Crypto API (HTTPS) is required to sign LiveKit tokens.");
  }
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT" };
  const payload = {
    iss: apiKey,
    sub: String(identity),
    name: String(name || identity),
    metadata: metadata ? JSON.stringify(metadata) : "",
    nbf: now - 10,
    exp: now + ttlSeconds,
    video: {
      room: roomName,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true
    }
  };
  const signingInput = `${base64UrlEncodeJson(header)}.${base64UrlEncodeJson(payload)}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(apiSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput));
  return `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(sigBuf))}`;
}

async function buildCustomSessionForUser(userId, userName) {
  const url = getCustomServerUrl();
  const apiKey = getCustomApiKey();
  const apiSecret = getCustomApiSecret();
  if (!url || !apiKey || !apiSecret) {
    return null;
  }
  const roomName = getCustomRoomName();
  const token = await signLiveKitJwt({
    apiKey,
    apiSecret,
    roomName,
    identity: userId,
    name: userName || "User",
    metadata: { fvttUserId: userId }
  });
  return { url, token, roomName };
}

function waitForCustomTokenFromGM(timeoutMs = 8000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      _pendingCustomTokenResolvers = _pendingCustomTokenResolvers.filter((fn) => fn !== finish);
      resolve(val);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    _pendingCustomTokenResolvers.push(finish);
    game.socket?.emit(SOCKET_NAME, {
      action: "requestCustomToken",
      userId: game.user?.id,
      userName: game.user?.name || "Player"
    });
  });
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

function isLocalSpectatorMode() {
  try {
    return Boolean(game.settings.get(MODULE_ID, "spectatorMode"));
  } catch {
    return false;
  }
}

function isUserSpectator(userId) {
  if (!userId) return false;
  if (userId === game.user?.id && isLocalSpectatorMode()) return true;
  const u = game.users?.get(userId);
  return Boolean(u?.getFlag?.(MODULE_ID, "spectatorMode"));
}

async function syncLocalSpectatorState(enabled) {
  const isSpec = Boolean(enabled);
  try {
    if (game.user && Boolean(game.user.getFlag?.(MODULE_ID, "spectatorMode")) !== isSpec) {
      await game.user.setFlag(MODULE_ID, "spectatorMode", isSpec);
    }
  } catch (err) {
    console.warn(`${MODULE_ID} | No se pudo guardar flag spectatorMode:`, err);
  }
  try {
    game.socket?.emit(SOCKET_NAME, {
      action: "spectatorChanged",
      userId: game.user?.id,
      spectator: isSpec
    });
  } catch {
    // ignore
  }
  try {
    const client = game.webrtc?.client;
    if (client && typeof client.updateLocalStream === "function") {
      await client.updateLocalStream();
    }
  } catch {
    // ignore
  }
  try {
    ui.webrtc?.render?.();
  } catch {
    // ignore
  }
  hideSelfSpectatorCard();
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
  if (!joinCode) return { ok: false, status: 0, error: "" };
  const url = `${getPortalUrl()}/api/livekit/join`;
  try {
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
      const error = data.error || `HTTP ${res.status}`;
      console.warn(`${MODULE_ID} | Join fallido (${res.status}):`, error);
      return { ok: false, status: res.status, error };
    }
    return { ok: true, data };
  } catch (err) {
    const error = err?.message || String(err);
    console.warn(`${MODULE_ID} | Join fallido (red):`, error);
    return { ok: false, status: 0, error };
  }
}

export let TallerDeMeixAVClient = null;

function createTallerDeMeixAVClientClass(BaseAVClient) {
  return class TallerDeMeixAVClient extends BaseAVClient {
  constructor(master, settings) {
    super(master, settings);
    this._liveKitClient = new TallerDeMeixLiveKitClient(this);
    this._socketBound = false;
    this._connecting = false;
    this._lastFailedJoinCode = null;
    this._lastFailedJoinAt = 0;
    this._lastWaitingNotifyAt = 0;
    this._lastJoinErrorNotifyAt = 0;
    this._lastGMRefreshAt = 0;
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
      if (payload.action === "requestJoinCode" && game.user?.isGM && getServerMode() === "managed") {
        const existing = getStoredJoinCode();
        if (existing && payload.expiredCode !== existing) {
          game.socket.emit(SOCKET_NAME, { action: "joinCodeReady", joinCode: existing });
        } else if (getApiKey() && Date.now() - this._lastGMRefreshAt > 10000) {
          this._lastGMRefreshAt = Date.now();
          await requestGMSession();
        }
      } else if (payload.action === "joinCodeReady" && !game.user?.isGM && payload.joinCode && getServerMode() === "managed") {
        const sameFailedRecently =
          payload.joinCode === this._lastFailedJoinCode &&
          Date.now() - this._lastFailedJoinAt < 15000;
        if (!this._liveKitClient._connected && !this._connecting && !sameFailedRecently) {
          this.connect(payload.joinCode);
        }
      } else if (payload.action === "requestCustomToken" && game.user?.isGM && getServerMode() === "custom" && payload.userId) {
        try {
          const session = await buildCustomSessionForUser(payload.userId, payload.userName);
          if (session) {
            game.socket.emit(SOCKET_NAME, {
              action: "customTokenReady",
              targetUserId: payload.userId,
              url: session.url,
              token: session.token,
              roomName: session.roomName
            });
          }
        } catch (err) {
          console.warn(`${MODULE_ID} | Error firmando token personalizado para jugador:`, err);
        }
      } else if (payload.action === "customTokenReady" && !game.user?.isGM && payload.targetUserId === game.user?.id) {
        const session = { url: payload.url, token: payload.token, roomName: payload.roomName };
        if (_pendingCustomTokenResolvers.length > 0) {
          const resolvers = [..._pendingCustomTokenResolvers];
          _pendingCustomTokenResolvers = [];
          for (const resolve of resolvers) resolve(session);
        } else if (!this._liveKitClient._connected && !this._connecting) {
          this.connect({ customSession: session });
        }
      } else if (payload.action === "customRoomReady" && !game.user?.isGM && getServerMode() === "custom") {
        if (!this._liveKitClient._connected && !this._connecting) {
          this.connect();
        }
      } else if (payload.action === "spectatorChanged" && typeof payload.userId === "string" && game.users?.get(payload.userId)) {
        try {
          ui.webrtc?.render?.();
        } catch {
          // ignore
        }
      }
    });
  }

  async connect(override = null) {
    if (this._connecting) return false;
    this._connecting = true;
    try {
      this._bindSocket();
      let sessionData = null;
      const mode = getServerMode();

      if (mode === "custom") {
        if (override && typeof override === "object" && override.customSession) {
          sessionData = override.customSession;
        } else if (game.user?.isGM) {
          sessionData = await buildCustomSessionForUser(game.user.id, game.user.name || "GM");
          if (!sessionData) {
            ui.notifications?.warn(t("TDM_LIVEKIT.Notify.MissingCustomConfig"));
            return false;
          }
        } else {
          sessionData = await waitForCustomTokenFromGM();
          if (!sessionData) {
            ui.notifications?.info(t("TDM_LIVEKIT.Notify.WaitingGM"));
            return false;
          }
        }
      } else {
        const overrideJoinCode = typeof override === "string" ? override : null;
        if (game.user?.isGM) {
          sessionData = await requestGMSession();
        } else {
          const code = overrideJoinCode || getStoredJoinCode();
          let joinRes = null;
          if (code) {
            joinRes = await requestPlayerJoin(code);
            if (joinRes?.ok) {
              sessionData = joinRes.data;
              this._lastFailedJoinCode = null;
              this._lastFailedJoinAt = 0;
            } else {
              this._lastFailedJoinCode = code;
              this._lastFailedJoinAt = Date.now();
            }
          }
          if (!sessionData) {
            const now = Date.now();
            const isMissingOrExpired = !code || joinRes?.status === 404;
            if (isMissingOrExpired) {
              if (now - this._lastWaitingNotifyAt > 30000) {
                this._lastWaitingNotifyAt = now;
                ui.notifications?.info(t("TDM_LIVEKIT.Notify.WaitingGM"));
              }
              game.socket?.emit(SOCKET_NAME, {
                action: "requestJoinCode",
                expiredCode: joinRes?.status === 404 ? code : null
              });
            } else if (now - this._lastJoinErrorNotifyAt > 30000) {
              this._lastJoinErrorNotifyAt = now;
              const detail = joinRes?.error ? ` (${joinRes.error})` : "";
              ui.notifications?.error(`${t("TDM_LIVEKIT.Notify.SessionError")}${detail}`);
            }
            return false;
          }
        }
      }

      if (!sessionData?.url || !sessionData?.token) return false;

      await this._liveKitClient.connect(sessionData.url, sessionData.token, sessionData.roomName);
      if (mode === "custom" && game.user?.isGM) {
        game.socket?.emit(SOCKET_NAME, { action: "customRoomReady", roomName: sessionData.roomName });
      }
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
    const selfId = game.user?.id || game.userId;
    const ids = new Set(
      Array.from(this._liveKitClient.liveKitParticipants.keys()).filter((uid) => {
        // Para otros usuarios, ocultar por completo a cualquier espectador.
        // Para el propio espectador, mantener su ID en getConnectedUsers() para que Foundry
        // conserve la barra nativa de controles (dock, mutePeers, configure...) y ocultar solo su tarjeta .camera-view.
        if (uid === selfId && isLocalSpectatorMode()) return true;
        return !isUserSpectator(uid);
      })
    );
    // Foundry v12 (CameraViews._refreshView) asume que el usuario local siempre está en el DOM
    // aunque LiveKit aún no haya conectado o no haya otros participantes.
    if (selfId) ids.add(selfId);
    return Array.from(ids);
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

  _broadcastLocalAVState() {
    try {
      const uid = game.user?.id;
      if (!uid || !game.user?.broadcastActivity) return;
      const selfUser = this.settings?.client?.users?.[uid] || {};
      const muted = Boolean(selfUser.muted) || !this.isAudioEnabled() || !this._liveKitClient?.isAudioEnabled?.();
      const hidden = Boolean(selfUser.hidden) || !this.isVideoEnabled() || !this._liveKitClient?.isVideoEnabled?.();
      game.user.broadcastActivity({ av: { muted, hidden } });
    } catch {
      // ignore
    }
  }

  async toggleAudio(enable) {
    const target = isLocalSpectatorMode()
      ? false
      : (enable === undefined ? !this._liveKitClient.isAudioEnabled() : Boolean(enable));
    const wasEnabled = this._liveKitClient.isAudioEnabled();
    const deviceId = this.settings?.client?.audioSrc;
    await this._liveKitClient.setMicrophoneEnabled(target, deviceId);
    if (wasEnabled !== this._liveKitClient.isAudioEnabled()) {
      this._broadcastLocalAVState();
    }
  }

  async toggleBroadcast(broadcast) {
    await this.toggleAudio(Boolean(broadcast));
  }

  async toggleBroadcastAudio(broadcast) {
    await this.toggleAudio(Boolean(broadcast));
  }

  async toggleVideo(enable) {
    const target = isLocalSpectatorMode()
      ? false
      : (enable === undefined ? !this._liveKitClient.isVideoEnabled() : Boolean(enable));
    const wasEnabled = this._liveKitClient.isVideoEnabled();
    const deviceId = this.settings?.client?.videoSrc;
    await this._liveKitClient.setCameraEnabled(target, deviceId);
    if (wasEnabled !== this._liveKitClient.isVideoEnabled()) {
      this._broadcastLocalAVState();
    }
  }

  async toggleBroadcastVideo(broadcast) {
    await this.toggleVideo(Boolean(broadcast));
  }

  async updateLocalStream() {
    if (isLocalSpectatorMode()) {
      try { await this._liveKitClient.setMicrophoneEnabled(false); } catch { /* ignore */ }
      try { await this._liveKitClient.setCameraEnabled(false); } catch { /* ignore */ }
      this._broadcastLocalAVState();
      return;
    }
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
    this._broadcastLocalAVState();
  }

  async setUserVideo(userId, videoElement) {
    const el = videoElement instanceof HTMLElement ? videoElement : videoElement?.[0];
    if (!el) return;
    const track = this._liveKitClient.getUserVideoTrack(userId);
    if (track) {
      const targetId = track.mediaStreamTrack?.id;
      const curTracks = el.srcObject instanceof MediaStream ? el.srcObject.getVideoTracks() : [];
      const alreadyAttached = Boolean(
        targetId && curTracks.some((tr) => tr.id === targetId && tr.readyState === "live")
      );
      if (!alreadyAttached) {
        track.attach(el);
      }
      el.muted = true;
      el.playsInline = true;
      if (el.paused) {
        try {
          await el.play();
        } catch {
          // autoplay policy
        }
      }
    } else if (el.srcObject) {
      el.srcObject = null;
    }
  }

  setUserVolume(userId, volume) {
    if (!userId) return;
    const vol = Number(volume);
    if (!Number.isFinite(vol)) return;
    this._liveKitClient?.applyUserAudioVolume?.(userId, Math.min(1, Math.max(0, vol)));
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

    // Cambio de volumen o mute individual (o muteAll global) de jugadores en la barra de cámaras
    if (keys.has("client.muteAll") || keys.has("muteAll")) {
      this._liveKitClient?.applyAllUserAudioVolumes?.();
    } else {
      const touchedUsers = new Set();
      for (const k of keys) {
        const m = k.match(/^(?:client\.)?users\.([^.]+)\.(volume|muted)$/);
        if (m && m[1]) touchedUsers.add(m[1]);
      }
      for (const targetUid of touchedUsers) {
        this._liveKitClient?.applyUserAudioVolume?.(targetUid);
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

  async getVideoSources() {
    return this._enumerate("videoinput");
  }
};
}

Hooks.once("init", () => {
  const BaseAVClient =
    foundry?.av?.AVClient ??
    (typeof AVClient !== "undefined" ? AVClient : null) ??
    globalThis.AVClient;
  if (BaseAVClient && !TallerDeMeixAVClient) {
    TallerDeMeixAVClient = createTallerDeMeixAVClientClass(BaseAVClient);
  }
  console.log(`${MODULE_ID} | Registrando TallerDeMeixAVClient en CONFIG.WebRTC.clientClass`);
  if (CONFIG?.WebRTC && TallerDeMeixAVClient) {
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

  game.settings.register(MODULE_ID, "serverMode", {
    name: "TDM_LIVEKIT.Settings.ServerMode.Name",
    hint: "TDM_LIVEKIT.Settings.ServerMode.Hint",
    scope: "world",
    config: true,
    type: String,
    choices: {
      managed: "TDM_LIVEKIT.Settings.ServerMode.Managed",
      custom: "TDM_LIVEKIT.Settings.ServerMode.Custom"
    },
    default: "managed",
    onChange: () => {
      if (game.user?.isGM && TallerDeMeixAVClient && game.webrtc?.client instanceof TallerDeMeixAVClient) {
        game.webrtc.connect?.();
      }
    }
  });

  game.settings.register(MODULE_ID, "apiKey", {
    name: "TDM_LIVEKIT.Settings.ApiKey.Name",
    hint: "TDM_LIVEKIT.Settings.ApiKey.Hint",
    scope: "client",
    config: true,
    type: String,
    default: "",
    onChange: () => {
      if (game.user?.isGM && getServerMode() === "managed" && TallerDeMeixAVClient && game.webrtc?.client instanceof TallerDeMeixAVClient) {
        game.webrtc.connect?.();
      }
    }
  });

  game.settings.register(MODULE_ID, "customServerUrl", {
    name: "TDM_LIVEKIT.Settings.CustomUrl.Name",
    hint: "TDM_LIVEKIT.Settings.CustomUrl.Hint",
    scope: "world",
    config: true,
    type: String,
    default: ""
  });

  game.settings.register(MODULE_ID, "customApiKey", {
    name: "TDM_LIVEKIT.Settings.CustomApiKey.Name",
    hint: "TDM_LIVEKIT.Settings.CustomApiKey.Hint",
    scope: "client",
    config: true,
    type: String,
    default: ""
  });

  game.settings.register(MODULE_ID, "customApiSecret", {
    name: "TDM_LIVEKIT.Settings.CustomApiSecret.Name",
    hint: "TDM_LIVEKIT.Settings.CustomApiSecret.Hint",
    scope: "client",
    config: true,
    type: String,
    default: ""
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
      saver: "TDM_LIVEKIT.Settings.VideoQuality.Saver",
      low: "TDM_LIVEKIT.Settings.VideoQuality.Low",
      medium: "TDM_LIVEKIT.Settings.VideoQuality.Medium",
      high: "TDM_LIVEKIT.Settings.VideoQuality.High"
    },
    default: "medium"
  });

  game.settings.register(MODULE_ID, "adaptiveBandwidth", {
    name: "TDM_LIVEKIT.Settings.AdaptiveBandwidth.Name",
    hint: "TDM_LIVEKIT.Settings.AdaptiveBandwidth.Hint",
    scope: "client",
    config: true,
    type: Boolean,
    default: true,
    onChange: () => {
      try {
        game.webrtc?.client?._liveKitClient?.syncRemoteVideoQualities?.();
      } catch {
        // ignore
      }
    }
  });

  game.settings.register(MODULE_ID, "spectatorMode", {
    name: "TDM_LIVEKIT.Settings.SpectatorMode.Name",
    hint: "TDM_LIVEKIT.Settings.SpectatorMode.Hint",
    scope: "client",
    config: true,
    type: Boolean,
    default: false,
    onChange: (val) => syncLocalSpectatorState(val)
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

function preserveLiveVideoNode(oldVid, newVid) {
  if (!oldVid || !newVid || newVid.hidden) return null;
  if (!(oldVid.srcObject instanceof MediaStream)) return null;
  const hasLive = oldVid.srcObject.getVideoTracks().some((tr) => tr.readyState === "live");
  if (!hasLive) return null;
  // Conservar el mismo nodo <video> en el DOM evita que Chromium reinicie el decodificador y parpadee el avatar
  oldVid.muted = Boolean(newVid.muted);
  oldVid.hidden = false;
  oldVid.removeAttribute("hidden");
  newVid.replaceWith(oldVid);
  return oldVid;
}

function installAntiFlickerPatches() {
  // 1. Evitar que CameraViews._replaceHTML (Foundry v13/v14) mueva/re-inserte los <video> hermanos en renders parciales
  //    y conservar el <video> vivo cuando Foundry re-renderiza la tarjeta de un único usuario.
  const CamViewsCls =
    foundry?.applications?.apps?.av?.CameraViews ??
    foundry?.applications?.ui?.CameraViews ??
    globalThis.CameraViews;
  if (CamViewsCls?.prototype?._replaceHTML && !CamViewsCls.prototype._tdmAntiFlickerPatched) {
    CamViewsCls.prototype._tdmAntiFlickerPatched = true;
    const origReplaceHTML = CamViewsCls.prototype._replaceHTML;
    CamViewsCls.prototype._replaceHTML = function (result, content, options) {
      const isLiveKit = Boolean(TallerDeMeixAVClient && game.webrtc?.client instanceof TallerDeMeixAVClient);
      const container = isLiveKit && !result?.cameras ? content?.querySelector?.(".camera-container") : null;
      if (!container) {
        return origReplaceHTML.apply(this, arguments);
      }
      if (window.TallerDeMeixLiveKitDebug) {
        console.log(`${MODULE_ID} [debug] CameraViews._replaceHTML parts:`, Object.keys(result || {}), options?.parts);
      }
      const preserved = [];
      if (result && typeof result === "object") {
        for (const [partId, newEl] of Object.entries(result)) {
          if (partId === "cameras" || partId === "controls" || !(newEl instanceof HTMLElement)) continue;
          const oldVid = content?.querySelector?.(`.camera-view[data-user="${partId}"] video.user-camera`);
          const newVid = newEl.querySelector?.("video.user-camera");
          const kept = preserveLiveVideoNode(oldVid, newVid);
          if (kept) preserved.push(kept);
        }
      }
      const origAppend = container.append;
      container.append = function (...nodes) {
        const toInsert = nodes.filter((n) => !(n instanceof Node && n.parentElement === container));
        if (toInsert.length === 0) return;
        return origAppend.apply(this, toInsert);
      };
      try {
        return origReplaceHTML.apply(this, arguments);
      } finally {
        delete container.append;
        for (const v of preserved) {
          if (v.paused) v.play?.().catch(() => {});
        }
      }
    };
  }

  // 2. Evitar parpadeos en CameraPopout (cámaras sacadas del dock con botón nativo de Foundry v13/v14)
  const CamPopoutCls =
    foundry?.applications?.apps?.av?.CameraPopout ??
    globalThis.CameraPopout;
  if (CamPopoutCls?.prototype?._replaceHTML && !CamPopoutCls.prototype._tdmAntiFlickerPatched) {
    CamPopoutCls.prototype._tdmAntiFlickerPatched = true;
    const origPopoutReplaceHTML = CamPopoutCls.prototype._replaceHTML;
    CamPopoutCls.prototype._replaceHTML = function (result, content, options) {
      const isLiveKit = Boolean(TallerDeMeixAVClient && game.webrtc?.client instanceof TallerDeMeixAVClient);
      let kept = null;
      if (isLiveKit && result?.camera && !options?.isFirstRender && this.element) {
        if (window.TallerDeMeixLiveKitDebug) {
          console.log(`${MODULE_ID} [debug] CameraPopout._replaceHTML user:`, this.user?.id);
        }
        const oldVid = this.element.querySelector("video.user-camera");
        const newVid = result.camera.querySelector("video.user-camera");
        kept = preserveLiveVideoNode(oldVid, newVid);
      }
      const out = origPopoutReplaceHTML.apply(this, arguments);
      if (kept && kept.paused) kept.play?.().catch(() => {});
      return out;
    };
  }

  // 3. Evitar que AVSettings.handleUserActivity destruya y recree el <video> del jugador al recibir av.muted / av.hidden
  //    (incluyendo cámaras sacadas del dock / CameraPopout)
  const AVSettingsCls = foundry?.av?.AVSettings ?? globalThis.AVSettings;
  if (AVSettingsCls?.prototype?.handleUserActivity && !AVSettingsCls.prototype._tdmAntiFlickerPatched) {
    AVSettingsCls.prototype._tdmAntiFlickerPatched = true;
    const origHandleActivity = AVSettingsCls.prototype.handleUserActivity;
    AVSettingsCls.prototype.handleUserActivity = function (userId, settings) {
      const lkClient = TallerDeMeixAVClient && game.webrtc?.client instanceof TallerDeMeixAVClient
        ? game.webrtc.client._liveKitClient
        : null;
      if (!lkClient || !ui.webrtc?.rendered) {
        return origHandleActivity.apply(this, arguments);
      }
      const current = this.activity[userId] || {};
      const next = foundry.utils.mergeObject(current, settings, { inplace: false });
      this.activity[userId] = next;
      const hiddenChanged = "hidden" in (settings || {}) && current.hidden !== settings.hidden;
      const mutedChanged = "muted" in (settings || {}) && current.muted !== settings.muted;
      if ("speaking" in (settings || {})) {
        ui.webrtc.setUserIsSpeaking?.(userId, settings.speaking);
      }
      if ((hiddenChanged || mutedChanged) && document.querySelector(`.camera-view[data-user="${userId}"]`)) {
        if (window.TallerDeMeixLiveKitDebug) {
          console.log(`${MODULE_ID} [debug] handleUserActivity direct DOM sync:`, userId, { hiddenChanged, mutedChanged });
        }
        lkClient._syncUserCardDOM?.(userId);
      }
    };
  }
}

function installNativeVolumeSliderBridge() {
  if (window.__tdmLivekitVolumeBridgeInstalled) return;
  window.__tdmLivekitVolumeBridgeInstalled = true;

  const onSliderEvent = (ev) => {
    const client = game.webrtc?.client;
    if (!TallerDeMeixAVClient || !(client instanceof TallerDeMeixAVClient)) return;
    const target = ev.target;
    if (!(target instanceof HTMLElement)) return;
    const isVolumeControl =
      target.matches?.(
        'input[type="range"].user-volume, input[type="range"].volume, input[type="range"].volume-slider, input[type="range"][name="volume"], .volume-bar input[type="range"], .webrtc-volume-slider input[type="range"], range-picker.user-volume, range-picker[name="volume"], range-picker.webrtc-volume-slider'
      ) || Boolean(target.closest?.(".volume-bar, .webrtc-volume-slider"));
    if (!isVolumeControl) return;

    const card = target.closest?.(".camera-view[data-user]");
    const userId = card?.dataset?.user;
    if (!userId || userId === game.user?.id) return;

    const rawVal = target.value ?? target.querySelector?.('input[type="range"]')?.value;
    const vol = Number(rawVal);
    if (!Number.isFinite(vol)) return;
    client.setUserVolume(userId, vol);
  };

  document.addEventListener("input", onSliderEvent, true);
  document.addEventListener("change", onSliderEvent, true);
}

Hooks.once("ready", async () => {
  installAntiFlickerPatches();
  installNativeVolumeSliderBridge();
  await syncLocalSpectatorState(isLocalSpectatorMode());
  if (_pendingJoinCode && game.user?.isGM) {
    await setStoredJoinCode(_pendingJoinCode);
  }
  if (game.user?.isGM && game.modules?.get("avclient-livekit")?.active) {
    ui.notifications?.error(t("TDM_LIVEKIT.Notify.ConflictAvClientLivekit"), { permanent: true });
  }
  if (!window.isSecureContext) {
    ui.notifications?.warn(t("TDM_LIVEKIT.Ssl.WarnNotify"), { permanent: true });
  }
  if (game.user?.isGM && !game.scenes?.active && !canvas?.scene && !window.__tdmNoSceneWarned) {
    window.__tdmNoSceneWarned = true;
    ui.notifications?.info(t("TDM_LIVEKIT.Notify.NoActiveScene"), { permanent: true });
  }

  // Aviso de bienvenida no intrusivo si el GM todavía no ha configurado ningún servidor LiveKit
  if (game.user?.isGM && !game.modules?.get("avclient-livekit")?.active) {
    const mode = getServerMode();
    const isConfigured = mode === "custom"
      ? Boolean(getCustomServerUrl() && getCustomApiKey() && getCustomApiSecret())
      : Boolean(getApiKey());
    const dismissedKey = `tdm_lk_onboarding_dismissed_${game.world?.id || "world"}`;
    let dismissed = false;
    try { dismissed = localStorage.getItem(dismissedKey) === "1"; } catch {}
    if (!isConfigured && !dismissed) {
      setTimeout(() => showLiveKitSetupBanner(dismissedKey), 1800);
    }
  }
});

function showLiveKitSetupBanner(dismissedKey) {
  if (document.getElementById("tdm-lk-setup-banner")) return;
  const el = document.createElement("div");
  el.id = "tdm-lk-setup-banner";
  el.style.cssText = [
    "position:fixed",
    "top:16px",
    "right:16px",
    "z-index:10050",
    "max-width:420px",
    "width:calc(100vw - 32px)",
    "padding:14px 16px",
    "border-radius:10px",
    "background:linear-gradient(180deg, rgba(26,20,35,0.97) 0%, rgba(15,12,21,0.98) 100%)",
    "border:1px solid rgba(240,171,103,0.55)",
    "border-left:4px solid #f0ab67",
    "box-shadow:0 16px 40px rgba(0,0,0,0.68)",
    "color:#efe6d8",
    "font-family:var(--font-primary, sans-serif)",
    "font-size:12.5px",
    "line-height:1.45"
  ].join(";");
  el.innerHTML = `
    <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:10px;margin-bottom:8px;">
      <div style="display:flex;align-items:center;gap:8px;">
        <img src="modules/tallerdemeix-livekit/assets/tdm-logo.svg" alt="El Taller de Meix" style="width:24px;height:24px;object-fit:contain;" />
        <strong style="color:#f0ab67;font-size:13.5px;">${t("TDM_LIVEKIT.Onboarding.BannerTitle")}</strong>
      </div>
      <button type="button" data-close style="background:transparent;border:none;color:#a69b90;cursor:pointer;font-size:14px;padding:0 4px;">✕</button>
    </div>
    <p style="margin:0 0 8px 0;color:#e2d7c7;">${t("TDM_LIVEKIT.Onboarding.BannerIntro")}</p>
    <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:10px;">
      <button type="button" data-open-settings style="background:#9e2429;color:#fff8f0;border:1px solid rgba(240,171,103,0.6);border-radius:6px;padding:5px 10px;cursor:pointer;font-weight:700;font-size:12px;">
        <i class="fa-solid fa-sliders"></i> ${t("TDM_LIVEKIT.Onboarding.OpenSettingsBtn")}
      </button>
      <a href="${PATREON_URL}" target="_blank" rel="noopener" style="display:inline-flex;align-items:center;gap:5px;background:rgba(217,138,71,0.18);color:#f0ab67;border:1px solid rgba(240,171,103,0.48);border-radius:6px;padding:5px 10px;text-decoration:none;font-weight:700;font-size:12px;">
        ${t("TDM_LIVEKIT.ServerPanel.PatreonPromoBtn")}
      </a>
      <button type="button" data-dismiss style="margin-left:auto;background:transparent;color:#9b8f84;border:none;cursor:pointer;font-size:11.5px;text-decoration:underline;padding:4px;">
        ${t("TDM_LIVEKIT.Onboarding.DontShowAgain")}
      </button>
    </div>
  `;
  el.querySelector("[data-close]")?.addEventListener("click", () => el.remove());
  el.querySelector("[data-dismiss]")?.addEventListener("click", () => {
    try { localStorage.setItem(dismissedKey, "1"); } catch {}
    el.remove();
  });
  el.querySelector("[data-open-settings]")?.addEventListener("click", () => {
    el.remove();
    try {
      game.settings?.sheet?.render(true);
    } catch {}
  });
  document.body.appendChild(el);
}

Hooks.on("updateUser", (_user, changes) => {
  if (changes?.flags?.[MODULE_ID]?.spectatorMode !== undefined) {
    try {
      ui.webrtc?.render?.();
    } catch {
      // ignore
    }
  }
});

function hideSelfSpectatorCard(root = document) {
  const uid = game.user?.id;
  if (!uid) return;
  const spec = isLocalSpectatorMode();
  const scope = root instanceof HTMLElement ? root : root?.[0] || document;
  const selfCard =
    scope.querySelector?.(`.camera-view[data-user="${uid}"]`) ||
    document.querySelector(`#camera-views .camera-view[data-user="${uid}"]`);
  if (selfCard) {
    selfCard.classList.toggle("tdm-lk-spectator-hidden", spec);
    selfCard.style.display = spec ? "none" : "";
  }
}

Hooks.on("renderCameraViews", (_app, html) => {
  hideSelfSpectatorCard(html);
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
  const mode = getServerMode();
  const isCustom = mode === "custom";
  const url = lkClient?.connectedUrl || (isCustom ? (getCustomServerUrl() || "—") : "wss://livekit.tallerdemeix.com");
  const roomName = lkClient?.connectedRoomName || lkClient?.liveKitRoom?.name || "—";
  const count = lkClient?.liveKitParticipants?.size || 0;

  const panel = document.createElement("div");
  panel.className = "tdm-livekit-server-panel";
  panel.style.cssText =
    "padding:14px 16px;border-radius:9px;border:1px solid rgba(217,138,71,0.55);border-left:3px solid #d98a47;background:linear-gradient(180deg, rgba(28,22,37,0.94) 0%, rgba(16,13,22,0.96) 100%);color:#efe6d8;margin:8px 0;line-height:1.5;box-shadow:0 4px 16px rgba(0,0,0,0.45);";

  const statusBadge = isConnected
    ? `<span style="color:#86efac;background:rgba(34,197,94,0.15);border:1px solid rgba(74,222,128,0.45);padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700;">${t("TDM_LIVEKIT.ServerPanel.Connected")}</span>`
    : `<span style="color:#f3c083;background:rgba(217,138,71,0.16);border:1px solid rgba(217,138,71,0.55);padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700;">${t("TDM_LIVEKIT.ServerPanel.Disconnected")}</span>`;

  const panelTitle = isCustom ? t("TDM_LIVEKIT.ServerPanel.TitleCustom") : t("TDM_LIVEKIT.ServerPanel.Title");
  const hintHtml = game.user?.isGM
    ? `<p style="margin:10px 0 0;font-size:0.86em;color:#a69b90;">${isCustom ? t("TDM_LIVEKIT.ServerPanel.HintGMCustom") : t("TDM_LIVEKIT.ServerPanel.HintGM")}</p>`
    : `<p style="margin:10px 0 0;font-size:0.86em;color:#a69b90;">${isCustom ? t("TDM_LIVEKIT.ServerPanel.HintPlayerCustom") : t("TDM_LIVEKIT.ServerPanel.HintPlayer")}</p>`;

  const showPatreonPromo = game.user?.isGM && (isCustom || !getApiKey());
  const patreonPromoHtml = showPatreonPromo
    ? `
      <div style="margin-top:12px;padding:11px 13px;border-radius:8px;border:1px solid rgba(184,44,50,0.6);background:linear-gradient(180deg, rgba(158,36,41,0.18) 0%, rgba(21,17,28,0.92) 100%);font-size:0.86em;">
        <div style="font-weight:700;color:#f0ab67;margin-bottom:4px;">${t("TDM_LIVEKIT.ServerPanel.PatreonPromoTitle")}</div>
        <div style="color:#efe6d8;margin-bottom:9px;">${t("TDM_LIVEKIT.ServerPanel.PatreonPromoText")}</div>
        <div style="display:flex;flex-wrap:wrap;gap:8px;">
          <a href="${PATREON_URL}" target="_blank" rel="noopener" style="display:inline-flex;align-items:center;gap:6px;background:#9e2429;color:#fff8f0;border:1px solid rgba(240,171,103,0.55);border-radius:6px;padding:5px 12px;text-decoration:none;font-weight:700;font-size:0.9em;">${t("TDM_LIVEKIT.ServerPanel.PatreonPromoBtn")}</a>
          <a href="https://tallerdemeix.com" target="_blank" rel="noopener" style="display:inline-flex;align-items:center;gap:6px;background:rgba(217,138,71,0.16);color:#f0ab67;border:1px solid rgba(217,138,71,0.45);border-radius:6px;padding:5px 12px;text-decoration:none;font-weight:600;font-size:0.9em;">tallerdemeix.com ↗</a>
        </div>
      </div>`
    : "";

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
        <strong style="font-size:1.02em;color:#f0ab67;">${panelTitle}</strong>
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
    ${patreonPromoHtml}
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

// Tarjeta explicativa en Ajustes de Módulo → LiveKit A/V (solo GM): qué es LiveKit y las 2 opciones (Patreon Europa / Gratis)
Hooks.on("renderSettingsConfig", (_app, html) => {
  if (!game.user?.isGM) return;
  const root = html instanceof HTMLElement ? html : html?.[0];
  if (!root || root.querySelector(".tdm-lk-settings-guide")) return;

  const firstInput = root.querySelector(`[name^="${MODULE_ID}."]`);
  const firstGroup = firstInput?.closest?.(".form-group");
  if (!firstGroup?.parentElement) return;

  const card = document.createElement("div");
  card.className = "tdm-lk-settings-guide";
  card.style.cssText = [
    "margin:6px 0 12px",
    "padding:12px 14px",
    "border-radius:8px",
    "border:1px solid rgba(217,138,71,0.42)",
    "border-left:3px solid #f0ab67",
    "background:linear-gradient(180deg, rgba(24,19,32,0.92) 0%, rgba(15,12,20,0.96) 100%)",
    "color:#efe6d8",
    "font-size:12.5px",
    "line-height:1.45"
  ].join(";");

  card.innerHTML = `
    <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;">
      <img src="modules/tallerdemeix-livekit/assets/tdm-logo.svg" alt="El Taller de Meix" style="width:22px;height:22px;object-fit:contain;" />
      <strong style="color:#f0ab67;font-size:13.5px;">${t("TDM_LIVEKIT.Onboarding.WhyTitle")}</strong>
    </div>
    <p style="margin:0 0 6px 0;color:#e2d7c7;">${t("TDM_LIVEKIT.Onboarding.WhyIntro")}</p>
    <ul style="margin:0 0 10px 18px;padding:0;color:#d6cbbe;">
      <li>${t("TDM_LIVEKIT.Onboarding.Benefit1")}</li>
      <li>${t("TDM_LIVEKIT.Onboarding.Benefit2")}</li>
      <li>${t("TDM_LIVEKIT.Onboarding.Benefit3")}</li>
    </ul>
    <div style="padding:9px 11px;border-radius:7px;background:rgba(158,36,41,0.16);border:1px solid rgba(184,44,50,0.48);margin-bottom:8px;">
      <div style="font-weight:700;color:#ffd7a6;margin-bottom:3px;">${t("TDM_LIVEKIT.Onboarding.Option1Title")}</div>
      <div style="color:#efe6d8;margin-bottom:7px;">${t("TDM_LIVEKIT.Onboarding.Option1Text")}</div>
      <div style="display:flex;flex-wrap:wrap;gap:7px;">
        <a href="${PATREON_URL}" target="_blank" rel="noopener" style="display:inline-flex;align-items:center;gap:5px;background:#9e2429;color:#fff8f0;border:1px solid rgba(240,171,103,0.55);border-radius:6px;padding:4px 11px;text-decoration:none;font-weight:700;font-size:12px;">${t("TDM_LIVEKIT.ServerPanel.PatreonPromoBtn")}</a>
        <a href="https://tallerdemeix.com" target="_blank" rel="noopener" style="display:inline-flex;align-items:center;gap:5px;background:rgba(217,138,71,0.16);color:#f0ab67;border:1px solid rgba(217,138,71,0.45);border-radius:6px;padding:4px 11px;text-decoration:none;font-weight:600;font-size:12px;">${t("TDM_LIVEKIT.Onboarding.GetKeyBtn")}</a>
      </div>
    </div>
    <div style="font-size:11.5px;color:#b9aea1;">
      <strong style="color:#7dd3fc;">${t("TDM_LIVEKIT.Onboarding.Option2Title")}</strong> ${t("TDM_LIVEKIT.Onboarding.Option2Text")}
    </div>
  `;

  firstGroup.insertAdjacentElement("beforebegin", card);
});
