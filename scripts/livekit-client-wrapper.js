import {
  Room,
  RoomEvent,
  Track,
  VideoPresets,
  VideoQuality
} from "../vendor/livekit-client.esm.mjs";

export const MODULE_ID = "tallerdemeix-livekit";

const BGM_TRACK_NAME = "tdm-bgm-audio";

function isExternalManagedPublication(publication) {
  return (
    publication?.source === Track.Source.ScreenShare ||
    publication?.source === Track.Source.ScreenShareAudio ||
    publication?.trackName === BGM_TRACK_NAME
  );
}

const QUALITY_PROFILES = {
  saver: {
    resolution: { width: 320, height: 240, frameRate: 15 },
    encoding: { maxBitrate: 180_000, maxFramerate: 15 },
    simulcastLayers: [VideoPresets.h180]
  },
  low: {
    resolution: VideoPresets.h360.resolution,
    encoding: { maxBitrate: 350_000, maxFramerate: 20 },
    simulcastLayers: [VideoPresets.h180]
  },
  medium: {
    resolution: VideoPresets.h540.resolution,
    encoding: { maxBitrate: 650_000, maxFramerate: 24 },
    simulcastLayers: [VideoPresets.h180, VideoPresets.h360]
  },
  high: {
    resolution: VideoPresets.h720.resolution,
    encoding: { maxBitrate: 1_200_000, maxFramerate: 30 },
    simulcastLayers: [VideoPresets.h180, VideoPresets.h360]
  }
};

/**
 * Wrapper limpio sobre LiveKit Room compatible con:
 *  - Foundry VTT v13/v14 AVClient
 *  - dorso-oscuro-camaras
 *  - compartir-pantalla-livekit
 */
export class TallerDeMeixLiveKitClient {
  constructor(avClient) {
    this.avClient = avClient;
    this.liveKitRoom = null;
    this.liveKitParticipants = new Map(); // fvttUserId -> LiveKit Participant
    this._mediaStreams = new Map(); // fvttUserId -> MediaStream
    this._audioElements = new Map(); // trackSid -> HTMLAudioElement
    this._audioEntries = new Map(); // trackSid -> { el, track, userId }
    this._activeSpeakerIds = new Set();
    this._requestedVideoQuality = new Map(); // trackSid -> VideoQuality
    this._qualityMonitorTimer = null;
    this._connected = false;
    this.connectedUrl = "";
    this.connectedRoomName = "";
  }

  get _liveKitRoom() {
    return this.liveKitRoom;
  }

  get room() {
    return this.liveKitRoom;
  }

  getQualityProfile() {
    let q = "medium";
    try {
      q = game.settings.get(MODULE_ID, "videoQuality") || "medium";
    } catch {
      q = "medium";
    }
    return QUALITY_PROFILES[q] || QUALITY_PROFILES.medium;
  }

  getParticipantFVTTUser(participant) {
    if (!participant) return null;
    try {
      const meta = JSON.parse(participant.metadata || "{}");
      if (meta.fvttUserId) {
        const u = game.users?.get(meta.fvttUserId);
        if (u) return u;
      }
    } catch {
      // ignore
    }
    if (participant.identity) {
      const byId = game.users?.get(participant.identity);
      if (byId) return byId;
    }
    return game.users?.find((u) => u.name === participant.name || u.name === participant.identity) || null;
  }

  _resolveUserId(participant) {
    const user = this.getParticipantFVTTUser(participant);
    return user?.id || participant?.identity || null;
  }

  initializeRoom() {
    const profile = this.getQualityProfile();
    const room = new Room({
      // adaptiveStream: false evita que LiveKit pause pistas de vídeo remotas cuando una cámara
      // sale del viewport (scroll lateral, cámaras flotantes o Ventana Externa en otro monitor)
      adaptiveStream: false,
      dynacast: true,
      videoCaptureDefaults: {
        resolution: profile.resolution
      },
      publishDefaults: {
        simulcast: true,
        videoEncoding: profile.encoding,
        videoSimulcastLayers: profile.simulcastLayers,
        dtx: true,
        red: true
      }
    });

    this.liveKitRoom = room;
    this._bindRoomEvents(room);
    return room;
  }

  _bindRoomEvents(room) {
    const syncParticipants = () => {
      this.liveKitParticipants.clear();
      if (room.localParticipant) {
        const lid = this._resolveUserId(room.localParticipant) || game.user?.id;
        if (lid) {
          this.liveKitParticipants.set(lid, room.localParticipant);
          this._rebuildStreamForParticipant(room.localParticipant);
        }
      }
      room.remoteParticipants.forEach((p) => {
        const uid = this._resolveUserId(p);
        if (uid) {
          this.liveKitParticipants.set(uid, p);
          this._rebuildStreamForParticipant(p);
        }
      });
    };

    let renderTimer = null;
    const isRosterSynced = () => {
      const camViews = document.getElementById("camera-views");
      if (!camViews) return false;
      const connected = this.avClient?.getConnectedUsers?.() || Array.from(this.liveKitParticipants.keys());
      const expectedSet = new Set(connected);
      const renderedCards = Array.from(camViews.querySelectorAll(".camera-view[data-user]"));
      const popoutCards = Array.from(document.querySelectorAll('.camera-view.popout[data-user], [id^="camera-view-"].camera-view[data-user], [id^="camera-views-"] .camera-view[data-user]'));
      const popouts = new Set(popoutCards.map((el) => el.dataset.user).filter(Boolean));
      const presentSet = new Set([
        ...renderedCards.map((el) => el.dataset.user).filter(Boolean),
        ...popouts
      ]);
      for (const uid of expectedSet) {
        if (!presentSet.has(uid)) return false;
      }
      for (const uid of presentSet) {
        if (!expectedSet.has(uid)) return false;
      }
      return true;
    };

    const syncParticipantInDOM = (participant) => {
      syncParticipants();
      const uid = this._resolveUserId(participant);
      if (uid && isRosterSynced()) {
        if (window.TallerDeMeixLiveKitDebug) {
          console.log(`${MODULE_ID} [debug] syncParticipantInDOM (no full render):`, uid);
        }
        this._syncUserCardDOM(uid);
        return true;
      }
      return false;
    };

    const doRender = () => {
      try {
        syncParticipants();
        if (window.TallerDeMeixLiveKitDebug) {
          console.log(`${MODULE_ID} [debug] master.render() full`);
        }
        this.avClient?.master?.render?.();
      } catch {
        // ignore
      }
    };
    const requestRender = (onlyIfRosterChanged = false) => {
      if (onlyIfRosterChanged && isRosterSynced()) return;
      if (renderTimer) clearTimeout(renderTimer);
      renderTimer = setTimeout(() => {
        renderTimer = null;
        if (onlyIfRosterChanged && isRosterSynced()) return;
        doRender();
      }, 90);
    };

    room.on(RoomEvent.Connected, () => {
      this._connected = true;
      syncParticipants();
      requestRender(false);
    });

    room.on(RoomEvent.Disconnected, () => {
      this._connected = false;
      this._clearAudioElements();
      this.liveKitParticipants.clear();
      this._mediaStreams.clear();
      requestRender(false);
    });

    room.on(RoomEvent.ParticipantConnected, (participant) => {
      const uid = this._resolveUserId(participant);
      if (uid) {
        this.liveKitParticipants.set(uid, participant);
        this._rebuildStreamForParticipant(participant);
      }
      requestRender(true);
    });

    room.on(RoomEvent.ParticipantDisconnected, (participant) => {
      const uid = this._resolveUserId(participant);
      if (uid) {
        this.liveKitParticipants.delete(uid);
        this._mediaStreams.delete(uid);
      }
      requestRender(false);
    });

    room.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
      // Dejar que compartir-pantalla y audio-stream gestionen sus propias pistas
      if (isExternalManagedPublication(publication)) {
        syncParticipants();
        return;
      }
      if (track.kind === Track.Kind.Audio) {
        this._attachRemoteAudio(track, participant);
      } else if (track.kind === Track.Kind.Video) {
        setTimeout(() => this.syncRemoteVideoQualities(), 350);
      }
      if (!syncParticipantInDOM(participant)) {
        requestRender(false);
      }
    });

    room.on(RoomEvent.TrackUnsubscribed, (track, publication, participant) => {
      if (isExternalManagedPublication(publication)) {
        return;
      }
      if (track.kind === Track.Kind.Audio) {
        this._detachRemoteAudio(track);
      }
      if (!syncParticipantInDOM(participant)) {
        requestRender(false);
      }
    });

    room.on(RoomEvent.TrackMuted, (pub, participant) => {
      if (isExternalManagedPublication(pub)) return;
      if (!syncParticipantInDOM(participant)) {
        requestRender(true);
      }
    });

    room.on(RoomEvent.TrackUnmuted, (pub, participant) => {
      if (isExternalManagedPublication(pub)) return;
      if (!syncParticipantInDOM(participant)) {
        requestRender(true);
      }
    });

    room.on(RoomEvent.LocalTrackPublished, (publication) => {
      if (isExternalManagedPublication(publication)) {
        syncParticipants();
        return;
      }
      const handled = syncParticipantInDOM(room.localParticipant);
      this.avClient?._broadcastLocalAVState?.();
      if (!handled) requestRender(true);
    });

    room.on(RoomEvent.LocalTrackUnpublished, (publication) => {
      if (isExternalManagedPublication(publication)) {
        return;
      }
      const handled = syncParticipantInDOM(room.localParticipant);
      this.avClient?._broadcastLocalAVState?.();
      if (!handled) requestRender(true);
    });

    room.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
      const nextIds = new Set();
      for (const sp of speakers || []) {
        const uid = this._resolveUserId(sp);
        if (uid) nextIds.add(uid);
      }
      const allTouched = new Set([...this._activeSpeakerIds, ...nextIds]);
      for (const uid of allTouched) {
        const speaking = nextIds.has(uid);
        if (ui.webrtc && typeof ui.webrtc.setUserIsSpeaking === "function") {
          try {
            ui.webrtc.setUserIsSpeaking(uid, speaking);
          } catch {
            // ignore
          }
        }
      }
      this._activeSpeakerIds = nextIds;
    });
  }

  _attachRemoteAudio(track, participant) {
    const sid = track.sid || `${participant?.identity}-${Date.now()}`;
    const userId = this._resolveUserId(participant);
    this._detachRemoteAudio(track);
    const el = track.attach();
    el.autoplay = true;
    el.dataset.tdmLivekitAudio = sid;
    if (userId) el.dataset.tdmLivekitUser = userId;
    const sinkId = this.avClient?.settings?.client?.audioSink;
    if (sinkId && typeof el.setSinkId === "function") {
      el.setSinkId(sinkId).catch(() => {});
    }
    document.body.appendChild(el);
    this._audioElements.set(sid, el);
    this._audioEntries.set(sid, { el, track, userId });
    if (userId) {
      this.applyUserAudioVolume(userId);
    }
  }

  applyUserAudioVolume(userId, overrideVolume = undefined) {
    if (!userId) return;
    const clientCfg = this.avClient?.settings?.client || {};
    const rawUserCfg = clientCfg.users?.[userId] || {};
    const resolvedUserCfg = this.avClient?.settings?.getUser?.(userId) || {};
    const rawVol =
      overrideVolume !== undefined
        ? overrideVolume
        : (rawUserCfg.volume !== undefined && rawUserCfg.volume !== null && rawUserCfg.volume !== ""
            ? rawUserCfg.volume
            : resolvedUserCfg.volume);
    const hasValidVol =
      rawVol !== undefined &&
      rawVol !== null &&
      rawVol !== "" &&
      Number.isFinite(Number(rawVol));
    const vol = hasValidVol ? Math.min(1, Math.max(0, Number(rawVol))) : 1;
    const isMuted =
      Boolean(clientCfg.muteAll) ||
      Boolean(rawUserCfg.muted ?? resolvedUserCfg.muted) ||
      vol <= 0;
    const effective = isMuted ? 0 : vol;

    for (const entry of this._audioEntries.values()) {
      if (entry.userId !== userId) continue;
      // Respetar aislamiento de salas privadas gestionado por tallerdemeix-camaras
      if (entry.track?._doPrivIsolated) {
        if (entry.track && typeof entry.track.setVolume === "function") {
          try {
            entry.track.setVolume(0);
          } catch {
            // ignore
          }
        }
        if (entry.el) {
          entry.el.muted = true;
          entry.el.volume = 0;
        }
        continue;
      }
      let handledByTrack = false;
      if (entry.track && typeof entry.track.setVolume === "function") {
        try {
          entry.track.setVolume(effective);
          handledByTrack = true;
        } catch {
          // ignore
        }
      }
      if (entry.el) {
        entry.el.muted = isMuted;
        if (!handledByTrack || !entry.track?.audioContext) {
          entry.el.volume = effective;
        }
      }
    }
  }

  applyAllUserAudioVolumes() {
    const seen = new Set();
    for (const entry of this._audioEntries.values()) {
      if (entry.userId && !seen.has(entry.userId)) {
        seen.add(entry.userId);
        this.applyUserAudioVolume(entry.userId);
      }
    }
  }

  _detachRemoteAudio(track) {
    if (!track) return;
    try {
      const detached = track.detach();
      for (const el of detached) el.remove();
    } catch {
      // ignore
    }
    if (track.sid) {
      if (this._audioElements.has(track.sid)) {
        this._audioElements.get(track.sid)?.remove();
        this._audioElements.delete(track.sid);
      }
      this._audioEntries.delete(track.sid);
    }
  }

  _clearAudioElements() {
    for (const el of this._audioElements.values()) {
      try {
        el.remove();
      } catch {
        // ignore
      }
    }
    this._audioElements.clear();
    this._audioEntries.clear();
  }

  getUserVideoTrack(userId) {
    if (!userId) return null;
    let videoTrack = null;
    this.liveKitParticipants.get(userId)?.videoTrackPublications?.forEach((publication) => {
      if (
        publication.kind === "video" &&
        publication.source !== "screen_share" &&
        publication.track &&
        !publication.isMuted
      ) {
        videoTrack = publication.track;
      }
    });
    return videoTrack;
  }

  getUserAudioTrack(userId) {
    if (!userId) return null;
    let audioTrack = null;
    this.liveKitParticipants.get(userId)?.audioTrackPublications?.forEach((publication) => {
      if (
        publication.kind === "audio" &&
        publication.source !== "screen_share_audio" &&
        publication.trackName !== BGM_TRACK_NAME &&
        publication.track &&
        !publication.isMuted
      ) {
        audioTrack = publication.track;
      }
    });
    return audioTrack;
  }

  _syncUserCardDOM(userId) {
    if (!userId) return;
    const isSelf = userId === (game.user?.id || game.userId);
    const clientSettings = this.avClient?.settings?.client || {};
    const userSettings = this.avClient?.settings?.getUser?.(userId) || {};
    const master = this.avClient?.master;

    const vTrack = this.getUserVideoTrack(userId);
    const aTrack = this.getUserAudioTrack(userId);

    const canAudio = master?.canUserShareAudio ? master.canUserShareAudio(userId) : !userSettings.muted;
    const canVideo = master?.canUserShareVideo ? master.canUserShareVideo(userId) : !userSettings.hidden;

    const hasAudio = Boolean(canAudio && (aTrack || isSelf));
    const hasVideo = Boolean(
      canVideo &&
        !userSettings.hidden &&
        !userSettings.blocked &&
        (isSelf || !clientSettings.disableVideo) &&
        vTrack?.mediaStreamTrack &&
        vTrack.mediaStreamTrack.readyState === "live"
    );

    const cards = document.querySelectorAll(`.camera-view[data-user="${userId}"]`);
    cards.forEach((card) => {
      card.classList.toggle("no-audio", !hasAudio);
      card.classList.toggle("no-video", !hasVideo);

      const notif = card.querySelector(".notification-bar");
      if (notif) {
        const vidIcon = notif.querySelector(".status-hidden");
        if (!hasVideo && !vidIcon) {
          const i = document.createElement("i");
          i.className = "fa-solid fa-video-slash fa-fw status-hidden";
          notif.prepend(i);
        } else if (hasVideo && vidIcon) {
          vidIcon.remove();
        }
        const micIcon = notif.querySelector(".status-muted");
        if (!hasAudio && !micIcon) {
          const i = document.createElement("i");
          i.className = "fa-solid fa-microphone-slash fa-fw status-muted";
          notif.appendChild(i);
        } else if (hasAudio && micIcon) {
          micIcon.remove();
        }
      }

      const vid = card.querySelector("video.user-camera");
      if (vid) {
        if (hasVideo) {
          this.avClient?.setUserVideo?.(userId, vid);
          if (vid.hidden) {
            vid.hidden = false;
            vid.removeAttribute("hidden");
          }
        } else {
          if (!vid.hidden) vid.hidden = true;
          if (vid.srcObject) vid.srcObject = null;
        }
      }
    });

    if (isSelf) {
      document.querySelectorAll(`.user-controls[data-user="${userId}"]`).forEach((controls) => {
        const audioBtn = controls.querySelector('[data-action="toggleAudio"]');
        if (audioBtn) {
          audioBtn.classList.toggle("fa-microphone", canAudio);
          audioBtn.classList.toggle("fa-microphone-slash", !canAudio);
        }
        const videoBtn = controls.querySelector('[data-action="toggleVideo"]');
        if (videoBtn) {
          videoBtn.classList.toggle("fa-camera-web", canVideo);
          videoBtn.classList.toggle("fa-camera-web-slash", !canVideo);
        }
      });
    }

    window.dispatchEvent(new CustomEvent("tdm-livekit-user-media-changed", { detail: { userId } }));
  }

  _syncRemoteActivityState(uid, hasLiveAudio, hasLiveVideo) {
    if (!uid || uid === game.user?.id) return;
    const activity = this.avClient?.settings?.activity;
    if (!activity || typeof activity !== "object") return;
    const entry = activity[uid];
    if (!entry) return;
    // Si LiveKit ya está recibiendo pista activa y sin silenciar del usuario remoto,
    // limpiar el estado obsoleto muted/hidden que Foundry pudo emitir al arrancar antes de conectar LiveKit.
    if (hasLiveAudio && entry.muted) {
      entry.muted = false;
    }
    if (hasLiveVideo && entry.hidden) {
      entry.hidden = false;
    }
  }

  _rebuildStreamForParticipant(participant) {
    const uid = this._resolveUserId(participant);
    if (!uid) return;
    const tracks = [];
    const vTrack = this.getUserVideoTrack(uid);
    const aTrack = this.getUserAudioTrack(uid);
    this._syncRemoteActivityState(uid, Boolean(aTrack), Boolean(vTrack));
    if (vTrack?.mediaStreamTrack) tracks.push(vTrack.mediaStreamTrack);
    if (aTrack?.mediaStreamTrack) tracks.push(aTrack.mediaStreamTrack);
    if (tracks.length > 0) {
      const existing = this._mediaStreams.get(uid);
      const existingIds = existing ? existing.getTracks().map((tr) => tr.id).sort().join(",") : "";
      const nextIds = tracks.map((tr) => tr.id).sort().join(",");
      if (!existing || existingIds !== nextIds) {
        this._mediaStreams.set(uid, new MediaStream(tracks));
      }
    } else {
      this._mediaStreams.delete(uid);
    }
  }

  getMediaStreamForUser(userId) {
    const p = this.liveKitParticipants.get(userId);
    if (p) this._rebuildStreamForParticipant(p);
    return this._mediaStreams.get(userId) || null;
  }

  async connect(url, token, roomName = "") {
    if (!this.liveKitRoom) {
      this.initializeRoom();
    }
    await this.liveKitRoom.connect(url, token);
    this._connected = true;
    this.connectedUrl = url;
    this.connectedRoomName = roomName || this.liveKitRoom.name || "";
    if (this.liveKitRoom.localParticipant && game.user?.id) {
      this.liveKitParticipants.set(game.user.id, this.liveKitRoom.localParticipant);
    }
    this.liveKitRoom.remoteParticipants.forEach((p) => {
      const uid = this._resolveUserId(p);
      if (uid) this.liveKitParticipants.set(uid, p);
    });
    this._startQualityMonitor();
  }

  isAdaptiveBandwidthEnabled() {
    try {
      return game.settings.get(MODULE_ID, "adaptiveBandwidth") !== false;
    } catch {
      return true;
    }
  }

  _computeDesiredQualityForUser(userId) {
    if (!this.isAdaptiveBandwidthEnabled()) return VideoQuality.HIGH;
    if (document.body?.classList?.contains("tdm-ext-cams-hidden")) return VideoQuality.HIGH;
    try {
      const escaped = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(String(userId)) : String(userId);
      const viewEl = document.querySelector(`#camera-views .camera-view[data-user="${escaped}"]`);
      if (viewEl) {
        const rect = viewEl.getBoundingClientRect();
        if (rect.width >= 420) return VideoQuality.HIGH;
        if (rect.width >= 260) return VideoQuality.MEDIUM;
        return VideoQuality.LOW;
      }
    } catch {
      // ignore selector errors
    }
    return VideoQuality.LOW;
  }

  syncRemoteVideoQualities() {
    if (!this._connected || !this.liveKitRoom) return;
    const activeSids = new Set();
    this.liveKitRoom.remoteParticipants.forEach((participant) => {
      const uid = this._resolveUserId(participant);
      const desired = this._computeDesiredQualityForUser(uid);
      participant.trackPublications.forEach((pub) => {
        if (isExternalManagedPublication(pub)) return;
        if (pub.kind !== Track.Kind.Video) return;
        if (typeof pub.setVideoQuality !== "function") return;
        const sid = pub.trackSid;
        if (!sid) return;
        activeSids.add(sid);
        if (this._requestedVideoQuality.get(sid) !== desired) {
          this._requestedVideoQuality.set(sid, desired);
          try {
            pub.setVideoQuality(desired);
          } catch {
            // ignore transient signaling errors
          }
        }
      });
    });
    for (const sid of this._requestedVideoQuality.keys()) {
      if (!activeSids.has(sid)) this._requestedVideoQuality.delete(sid);
    }
  }

  _startQualityMonitor() {
    this._stopQualityMonitor();
    this.syncRemoteVideoQualities();
    this._qualityMonitorTimer = setInterval(() => {
      this.syncRemoteVideoQualities();
    }, 2500);
  }

  _stopQualityMonitor() {
    if (this._qualityMonitorTimer) {
      clearInterval(this._qualityMonitorTimer);
      this._qualityMonitorTimer = null;
    }
    this._requestedVideoQuality.clear();
  }

  async disconnect() {
    this._connected = false;
    this._stopQualityMonitor();
    this._clearAudioElements();
    if (this.liveKitRoom) {
      try {
        await this.liveKitRoom.disconnect();
      } catch {
        // ignore
      }
    }
    this.liveKitParticipants.clear();
    this._mediaStreams.clear();
  }

  async setMicrophoneEnabled(enabled, deviceId) {
    if (!this.liveKitRoom?.localParticipant) return;
    const target = Boolean(enabled);
    if (this.isAudioEnabled() === target && (!deviceId || deviceId === "default")) return;
    const opts = deviceId && deviceId !== "default" ? { deviceId } : undefined;
    await this.liveKitRoom.localParticipant.setMicrophoneEnabled(target, opts);
  }

  async setCameraEnabled(enabled, deviceId) {
    if (!this.liveKitRoom?.localParticipant) return;
    const target = Boolean(enabled);
    if (this.isVideoEnabled() === target && (!deviceId || deviceId === "default")) return;
    const profile = this.getQualityProfile();
    const opts = {
      resolution: profile.resolution,
      ...(deviceId && deviceId !== "default" ? { deviceId } : {})
    };
    await this.liveKitRoom.localParticipant.setCameraEnabled(target, opts);
  }

  isAudioEnabled() {
    return Boolean(this.liveKitRoom?.localParticipant?.isMicrophoneEnabled);
  }

  isVideoEnabled() {
    return Boolean(this.liveKitRoom?.localParticipant?.isCameraEnabled);
  }
}
