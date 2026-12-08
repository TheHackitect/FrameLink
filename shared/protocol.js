(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  root.FrameLinkProtocol = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const UDP_DISCOVERY_PORT = 47890;
  const WS_SERVER_PORT = 47891;
  const DISCOVERY_MAGIC = 'FRAMELINK_DISCOVER_V1';

  // Binary WebSocket frame type bytes
  const BIN_PHONE_VIDEO = 0x01;
  const BIN_PHONE_AUDIO = 0x02;
  const BIN_DESKTOP_PREVIEW = 0x03;
  const BIN_DESKTOP_AUDIO = 0x04;
  const BIN_PHONE_SCREEN = 0x05;

  const DEVELOPER_CREDITS = {
    appName: 'FrameLink Studio',
    version: '2.0.0',
    company: 'TheHackitect Solutions Limited',
    shortCompany: 'TSL',
    website: 'https://tslweb.site',
    developer: 'Kolawole Marvellous Olaoluwa (Thehackitect)',
    github: 'https://github.com/TheHackitect/FrameLink'
  };

  const QUALITY_PRESETS = {
    ultra_4k: {
      id: 'ultra_4k',
      label: 'Ultra 4K60',
      width: 3840,
      height: 2160,
      fps: 60,
      videoBitrateMbps: 28,
      audioBitrateKbps: 192
    },
    studio_1080_60: {
      id: 'studio_1080_60',
      label: 'Studio 1080p60',
      width: 1920,
      height: 1080,
      fps: 60,
      videoBitrateMbps: 14,
      audioBitrateKbps: 192
    },
    balanced_1080_30: {
      id: 'balanced_1080_30',
      label: 'Balanced 1080p30',
      width: 1920,
      height: 1080,
      fps: 30,
      videoBitrateMbps: 8,
      audioBitrateKbps: 160
    },
    compact_720_30: {
      id: 'compact_720_30',
      label: 'Compact 720p30',
      width: 1280,
      height: 720,
      fps: 30,
      videoBitrateMbps: 4.5,
      audioBitrateKbps: 128
    }
  };

  const CAM_SHAPES = ['circle', 'rounded', 'rect', 'portrait'];
  const CAM_FIT_MODES = ['contain', 'cover'];
  const TITLE_TEMPLATES = ['glass_pill', 'broadcast_bar', 'neon_badge', 'minimal'];
  const OUTPUT_FORMATS = ['mp4', 'webm', 'mkv', 'gif'];

  function createDefaultState() {
    return {
      recording: {
        status: 'idle', // 'idle' | 'recording' | 'paused' | 'saving'
        elapsedMs: 0,
        fps: 0,
        droppedFrames: 0,
        autoStopMinutes: 0,
        captureMode: 'screen', // 'screen' | 'window' | 'region' | 'camera_only' | 'phone_screen'
        sourceId: null,
        sourceName: 'Primary Display',
        region: { x: 0.1, y: 0.1, w: 0.8, h: 0.8, lockedRatio: null }
      },
      quality: {
        preset: 'studio_1080_60',
        width: 1920,
        height: 1080,
        fps: 60,
        videoBitrateMbps: 14,
        format: 'mp4',
        hwAccel: true
      },
      audio: {
        systemEnabled: true,
        systemVolume: 0.85,
        micEnabled: true,
        micVolume: 0.9,
        micDeviceId: 'default',
        micNoiseGate: true,
        phoneEnabled: true,
        phoneVolume: 0.9
      },
      camera: {
        enabled: true,
        source: 'phone', // 'phone' | 'local'
        localDeviceId: '',
        x: 0.72,
        y: 0.62,
        w: 0.24,
        h: 0.30,
        shape: 'rounded',
        fitMode: 'contain',
        borderWidth: 3,
        borderColor: '#00E5FF',
        shadow: true,
        opacity: 1.0,
        mirror: true,
        zoom: 1.0,
        chromaKeyEnabled: false,
        chromaKeyColor: '#00FF00',
        chromaKeyTolerance: 0.28,
        vignette: false
      },
      logo: {
        enabled: false,
        dataUrl: '',
        name: 'TSL Studio Badge',
        x: 0.025,
        y: 0.035,
        w: 0.12,
        h: 0.12,
        opacity: 0.92,
        rotation: 0
      },
      title: {
        enabled: false,
        text: 'LIVE STUDIO SESSION',
        subtitle: 'Powered by TheHackitect Solutions Limited',
        template: 'glass_pill',
        x: 0.03,
        y: 0.84,
        w: 0.38,
        h: 0.11,
        fontSize: 24,
        textColor: '#FFFFFF',
        accentColor: '#00E5FF',
        bgOpacity: 0.78
      },
      cursor: {
        showCursor: true,
        highlightEnabled: true,
        highlightColor: '#00E5FF',
        highlightRadius: 22,
        clickRipple: true
      },
      phone: {
        connected: false,
        deviceName: '',
        lens: 'front',
        resolution: '720p',
        targetFps: 30,
        torch: false,
        battery: null,
        latencyMs: 0,
        previewStreamEnabled: true,
        screenCasting: false,
        desktopAudioToPhone: false
      },
      stream: {
        live: false,
        platform: 'youtube',
        rtmpUrl: 'rtmp://a.rtmp.youtube.com/live2',
        streamKey: '',
        startedAt: 0
      },
      projector: {
        active: false,
        displayId: null
      },
      conference: {
        active: false,
        roomId: 'tsl-studio',
        participantCount: 0
      }
    };
  }

  function clamp(value, min, max) {
    if (typeof value !== 'number' || Number.isNaN(value)) return min;
    return Math.min(max, Math.max(min, value));
  }

  function normalizeOverlayRect(rect, minSize = 0.05) {
    const w = clamp(Number(rect.w ?? 0.2), minSize, 1.0);
    const h = clamp(Number(rect.h ?? 0.2), minSize, 1.0);
    const x = clamp(Number(rect.x ?? 0), 0, 1.0 - w);
    const y = clamp(Number(rect.y ?? 0), 0, 1.0 - h);
    return { x, y, w, h };
  }

  function resolvePreset(presetId) {
    return QUALITY_PRESETS[presetId] || QUALITY_PRESETS.studio_1080_60;
  }

  function applyStatePatch(currentState, patch) {
    if (!patch || typeof patch !== 'object') return currentState;
    const next = JSON.parse(JSON.stringify(currentState));

    if (patch.recording && typeof patch.recording === 'object') {
      Object.assign(next.recording, patch.recording);
      if (patch.recording.region) {
        next.recording.region = Object.assign(
          {},
          next.recording.region,
          normalizeOverlayRect(patch.recording.region, 0.08)
        );
      }
    }

    if (patch.quality && typeof patch.quality === 'object') {
      if (patch.quality.preset && patch.quality.preset !== 'custom' && QUALITY_PRESETS[patch.quality.preset]) {
        const preset = QUALITY_PRESETS[patch.quality.preset];
        next.quality.preset = preset.id;
        next.quality.width = preset.width;
        next.quality.height = preset.height;
        next.quality.fps = preset.fps;
        next.quality.videoBitrateMbps = preset.videoBitrateMbps;
      }
      if (patch.quality.width !== undefined) next.quality.width = clamp(Number(patch.quality.width), 640, 3840);
      if (patch.quality.height !== undefined) next.quality.height = clamp(Number(patch.quality.height), 360, 2160);
      if (patch.quality.fps !== undefined) next.quality.fps = clamp(Number(patch.quality.fps), 15, 120);
      if (patch.quality.videoBitrateMbps !== undefined) {
        next.quality.videoBitrateMbps = clamp(Number(patch.quality.videoBitrateMbps), 1, 80);
      }
      if (patch.quality.format && OUTPUT_FORMATS.includes(patch.quality.format)) {
        next.quality.format = patch.quality.format;
      }
      if (patch.quality.hwAccel !== undefined) next.quality.hwAccel = Boolean(patch.quality.hwAccel);
      if (patch.quality.preset === 'custom') next.quality.preset = 'custom';
    }

    if (patch.audio && typeof patch.audio === 'object') {
      const a = patch.audio;
      if (a.systemEnabled !== undefined) next.audio.systemEnabled = Boolean(a.systemEnabled);
      if (a.systemVolume !== undefined) next.audio.systemVolume = clamp(Number(a.systemVolume), 0, 1.5);
      if (a.micEnabled !== undefined) next.audio.micEnabled = Boolean(a.micEnabled);
      if (a.micVolume !== undefined) next.audio.micVolume = clamp(Number(a.micVolume), 0, 1.5);
      if (a.micDeviceId !== undefined) next.audio.micDeviceId = String(a.micDeviceId);
      if (a.micNoiseGate !== undefined) next.audio.micNoiseGate = Boolean(a.micNoiseGate);
      if (a.phoneEnabled !== undefined) next.audio.phoneEnabled = Boolean(a.phoneEnabled);
      if (a.phoneVolume !== undefined) next.audio.phoneVolume = clamp(Number(a.phoneVolume), 0, 1.5);
    }

    if (patch.camera && typeof patch.camera === 'object') {
      const c = patch.camera;
      if (c.enabled !== undefined) next.camera.enabled = Boolean(c.enabled);
      if (c.source === 'phone' || c.source === 'local') next.camera.source = c.source;
      if (c.localDeviceId !== undefined) next.camera.localDeviceId = String(c.localDeviceId);
      if (c.shape && CAM_SHAPES.includes(c.shape)) next.camera.shape = c.shape;
      if (c.fitMode && CAM_FIT_MODES.includes(c.fitMode)) next.camera.fitMode = c.fitMode;
      if (c.borderWidth !== undefined) next.camera.borderWidth = clamp(Number(c.borderWidth), 0, 20);
      if (c.borderColor !== undefined) next.camera.borderColor = String(c.borderColor);
      if (c.shadow !== undefined) next.camera.shadow = Boolean(c.shadow);
      if (c.opacity !== undefined) next.camera.opacity = clamp(Number(c.opacity), 0.1, 1.0);
      if (c.mirror !== undefined) next.camera.mirror = Boolean(c.mirror);
      if (c.zoom !== undefined) next.camera.zoom = clamp(Number(c.zoom), 1.0, 3.0);
      if (c.chromaKeyEnabled !== undefined) next.camera.chromaKeyEnabled = Boolean(c.chromaKeyEnabled);
      if (c.chromaKeyColor !== undefined) next.camera.chromaKeyColor = String(c.chromaKeyColor);
      if (c.chromaKeyTolerance !== undefined) {
        next.camera.chromaKeyTolerance = clamp(Number(c.chromaKeyTolerance), 0.05, 0.75);
      }
      if (c.vignette !== undefined) next.camera.vignette = Boolean(c.vignette);
      const rect = normalizeOverlayRect({
        x: c.x !== undefined ? c.x : next.camera.x,
        y: c.y !== undefined ? c.y : next.camera.y,
        w: c.w !== undefined ? c.w : next.camera.w,
        h: c.h !== undefined ? c.h : next.camera.h
      }, 0.08);
      Object.assign(next.camera, rect);
    }

    if (patch.logo && typeof patch.logo === 'object') {
      const l = patch.logo;
      if (l.enabled !== undefined) next.logo.enabled = Boolean(l.enabled);
      if (l.dataUrl !== undefined) next.logo.dataUrl = String(l.dataUrl);
      if (l.name !== undefined) next.logo.name = String(l.name).slice(0, 80);
      if (l.opacity !== undefined) next.logo.opacity = clamp(Number(l.opacity), 0.1, 1.0);
      if (l.rotation !== undefined) next.logo.rotation = clamp(Number(l.rotation), -180, 180);
      const rect = normalizeOverlayRect({
        x: l.x !== undefined ? l.x : next.logo.x,
        y: l.y !== undefined ? l.y : next.logo.y,
        w: l.w !== undefined ? l.w : next.logo.w,
        h: l.h !== undefined ? l.h : next.logo.h
      }, 0.04);
      Object.assign(next.logo, rect);
    }

    if (patch.title && typeof patch.title === 'object') {
      const t = patch.title;
      if (t.enabled !== undefined) next.title.enabled = Boolean(t.enabled);
      if (t.text !== undefined) next.title.text = String(t.text).slice(0, 100);
      if (t.subtitle !== undefined) next.title.subtitle = String(t.subtitle).slice(0, 140);
      if (t.template && TITLE_TEMPLATES.includes(t.template)) next.title.template = t.template;
      if (t.fontSize !== undefined) next.title.fontSize = clamp(Number(t.fontSize), 12, 72);
      if (t.textColor !== undefined) next.title.textColor = String(t.textColor);
      if (t.accentColor !== undefined) next.title.accentColor = String(t.accentColor);
      if (t.bgOpacity !== undefined) next.title.bgOpacity = clamp(Number(t.bgOpacity), 0, 1);
      const rect = normalizeOverlayRect({
        x: t.x !== undefined ? t.x : next.title.x,
        y: t.y !== undefined ? t.y : next.title.y,
        w: t.w !== undefined ? t.w : next.title.w,
        h: t.h !== undefined ? t.h : next.title.h
      }, 0.06);
      Object.assign(next.title, rect);
    }

    if (patch.cursor && typeof patch.cursor === 'object') {
      const cur = patch.cursor;
      if (cur.showCursor !== undefined) next.cursor.showCursor = Boolean(cur.showCursor);
      if (cur.highlightEnabled !== undefined) next.cursor.highlightEnabled = Boolean(cur.highlightEnabled);
      if (cur.highlightColor !== undefined) next.cursor.highlightColor = String(cur.highlightColor);
      if (cur.highlightRadius !== undefined) next.cursor.highlightRadius = clamp(Number(cur.highlightRadius), 8, 60);
      if (cur.clickRipple !== undefined) next.cursor.clickRipple = Boolean(cur.clickRipple);
    }

    if (patch.phone && typeof patch.phone === 'object') {
      Object.assign(next.phone, patch.phone);
    }

    if (patch.stream && typeof patch.stream === 'object') {
      if (patch.stream.live !== undefined) next.stream.live = Boolean(patch.stream.live);
      if (patch.stream.platform !== undefined) next.stream.platform = String(patch.stream.platform);
      if (patch.stream.rtmpUrl !== undefined) next.stream.rtmpUrl = String(patch.stream.rtmpUrl).slice(0, 300);
      if (patch.stream.streamKey !== undefined) next.stream.streamKey = String(patch.stream.streamKey).slice(0, 200);
      if (patch.stream.startedAt !== undefined) next.stream.startedAt = Number(patch.stream.startedAt) || 0;
    }

    if (patch.projector && typeof patch.projector === 'object') {
      if (patch.projector.active !== undefined) next.projector.active = Boolean(patch.projector.active);
      if (patch.projector.displayId !== undefined) next.projector.displayId = patch.projector.displayId;
    }

    if (patch.conference && typeof patch.conference === 'object') {
      if (patch.conference.active !== undefined) next.conference.active = Boolean(patch.conference.active);
      if (patch.conference.roomId !== undefined) next.conference.roomId = String(patch.conference.roomId).slice(0, 48);
      if (patch.conference.participantCount !== undefined) {
        next.conference.participantCount = clamp(Number(patch.conference.participantCount), 0, 50);
      }
    }

    return next;
  }

  function encodeBinaryPacket(typeByte, payloadBytes, timestampMs = Date.now()) {
    const payload = payloadBytes instanceof Uint8Array ? payloadBytes : new Uint8Array(payloadBytes);
    const out = new Uint8Array(5 + payload.byteLength);
    out[0] = typeByte & 0xff;
    const ts = timestampMs >>> 0;
    out[1] = (ts >>> 24) & 0xff;
    out[2] = (ts >>> 16) & 0xff;
    out[3] = (ts >>> 8) & 0xff;
    out[4] = ts & 0xff;
    out.set(payload, 5);
    return out;
  }

  function decodeBinaryPacket(buffer) {
    const view = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (view.byteLength < 5) {
      throw new Error('Binary packet too short');
    }
    const type = view[0];
    const timestamp =
      ((view[1] << 24) | (view[2] << 16) | (view[3] << 8) | view[4]) >>> 0;
    const payload = view.subarray(5);
    return { type, timestamp, payload };
  }

  return {
    UDP_DISCOVERY_PORT,
    WS_SERVER_PORT,
    DISCOVERY_MAGIC,
    BIN_PHONE_VIDEO,
    BIN_PHONE_AUDIO,
    BIN_DESKTOP_PREVIEW,
    BIN_DESKTOP_AUDIO,
    BIN_PHONE_SCREEN,
    DEVELOPER_CREDITS,
    QUALITY_PRESETS,
    CAM_SHAPES,
    CAM_FIT_MODES,
    TITLE_TEMPLATES,
    OUTPUT_FORMATS,
    createDefaultState,
    clamp,
    normalizeOverlayRect,
    resolvePreset,
    applyStatePatch,
    encodeBinaryPacket,
    decodeBinaryPacket
  };
});
