(() => {
  'use strict';

  const api = window.frameLinkAPI;
  const Protocol = window.FrameLinkProtocol;

  let state = Protocol.createDefaultState();
  let sources = [];
  let screenStream = null;
  let micStream = null;
  let localCamStream = null;
  let wifiInfo = null;

  const screenVideo = document.createElement('video');
  screenVideo.muted = true;
  screenVideo.playsInline = true;

  const localCamVideo = document.createElement('video');
  localCamVideo.muted = true;
  localCamVideo.playsInline = true;

  const canvas = document.getElementById('studioCanvas');
  const compositor = new StudioCompositor(canvas, () => state);
  const mixer = new StudioAudioMixer();

  // Recording & Streaming state
  let mediaRecorder = null;
  let recordedChunks = [];
  let streamRecorder = null;
  let recTimerInterval = null;
  let recStartTime = 0;
  let recAccumulatedMs = 0;

  let activeTool = 'select';
  let drawColor = '#00E5FF';
  let dragCtx = null;
  let activeDisplayBounds = null;

  const STREAM_RTMP_PRESETS = {
    youtube: 'rtmp://a.rtmp.youtube.com/live2',
    twitch: 'rtmp://live.twitch.tv/app',
    facebook: 'rtmps://live-api-s.facebook.com:443/rtmp',
    kick: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app',
    custom: ''
  };

  function showToast(msg, ms = 2600) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.style.display = 'block';
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => { el.style.display = 'none'; }, ms);
  }

  async function patchState(patch) {
    state = await api.updateState(patch);
    renderStateToUI();
  }

  window.snapOverlay = async (key, x, y) => {
    await patchState({ [key]: { x, y } });
  };

  // --- Initialization ---
  async function init() {
    try {
      const initial = await api.getInitialData();
      state = initial.state;
      wifiInfo = initial.wifi;
      updateWifiUI(initial.wifi);
      document.getElementById('outputDirText').textContent = initial.outputDir;

      const ffBadge = document.getElementById('ffmpegBadge');
      if (initial.ffmpeg?.available) {
        ffBadge.textContent = 'FFmpeg: Ready';
        ffBadge.classList.add('connected');
      } else {
        ffBadge.textContent = 'FFmpeg: Native Mode';
      }

      compositor.setScreenVideo(screenVideo);
      compositor.setLocalCamVideo(localCamVideo);
      compositor.onPreviewFrame = (uint8) => api.sendDesktopPreviewFrame(uint8);
      compositor.onProjectorFrame = (uint8) => api.sendProjectorFrame(uint8);
      compositor.start();

      mixer.onDesktopPcm16 = (uint8) => {
        if (state.phone?.desktopAudioToPhone) {
          api.sendDesktopAudioChunk(uint8);
        }
      };

      renderStateToUI();

      refreshSources().catch(() => {});
      refreshDisplays().catch(() => {});
      populateMediaDevices().catch(() => {});
      attachMic(state.audio.micDeviceId).catch(() => {});

      setInterval(() => {
        const vu = mixer.getVuLevels();
        document.getElementById('vuSys').style.width = vu.sys + '%';
        document.getElementById('vuMic').style.width = vu.mic + '%';
        document.getElementById('vuPhone').style.width = vu.phone + '%';
        document.getElementById('hudTelemetry').textContent =
          `${compositor.measuredFps} FPS • ${state.phone.connected ? state.phone.latencyMs + 'ms Wi-Fi' : 'LAN Ready'}`;
      }, 80);
    } catch (err) {
      console.error('Studio init error:', err);
      showToast('Init error: ' + err.message, 5000);
    }
  }

  function updateWifiUI(wifi) {
    if (!wifi) return;
    wifiInfo = wifi;
    document.getElementById('qrImg').src = wifi.qrDataUrl;
    document.getElementById('wifiAddrTag').textContent = `${wifi.ip}:${wifi.port}`;
    document.getElementById('confUrlText').textContent = wifi.conferenceUrl || '';
    const ipSel = document.getElementById('ipSelect');
    if (wifi.interfaces && wifi.interfaces.length > 1) {
      ipSel.style.display = 'block';
      ipSel.innerHTML = wifi.interfaces
        .map(
          (i) =>
            `<option value="${i.address}" ${i.address === wifi.ip ? 'selected' : ''}>${escapeHtml(i.iface)}: ${i.address}</option>`
        )
        .join('');
    } else {
      ipSel.style.display = 'none';
    }
  }

  async function refreshDisplays() {
    const displays = await api.listDisplays();
    const sel = document.getElementById('projectorDisplaySelect');
    sel.innerHTML = displays
      .map((d) => `<option value="${d.id}">${escapeHtml(d.label)}${d.primary ? ' [Primary]' : ''}</option>`)
      .join('');
    const secondary = displays.find((d) => !d.primary);
    if (secondary) sel.value = secondary.id;
  }

  async function refreshSources() {
    sources = await api.listCaptureSources();
    renderSourceList();
    if (!state.recording.sourceId && sources.length > 0) {
      const firstScreen = sources.find((s) => s.type === 'screen') || sources[0];
      await selectCaptureSource(firstScreen);
    }
  }

  function renderSourceList() {
    const listEl = document.getElementById('sourceList');
    const mode = state.recording.captureMode;
    document.getElementById('pickRegionBtn').style.display = mode === 'region' ? 'block' : 'none';

    if (mode === 'camera_only') {
      listEl.innerHTML =
        '<div style="color:var(--text-muted);font-size:12px;padding:8px;">Phone Camera / Webcam full-stage studio mode active.</div>';
      return;
    }
    if (mode === 'phone_screen') {
      listEl.innerHTML =
        '<div style="color:var(--cyan);font-size:12px;padding:8px;">Phone Screen Cast mode: tap "Cast Screen" on FrameLink Mobile to project your phone screen here.</div>';
      return;
    }

    const wantType = mode === 'window' ? 'window' : 'screen';
    const filtered = sources.filter((s) => s.type === wantType);
    listEl.innerHTML = '';

    for (const src of filtered) {
      const item = document.createElement('div');
      item.className = 'source-item' + (state.recording.sourceId === src.id ? ' active' : '');
      const dims = src.bounds ? `${src.bounds.width}×${src.bounds.height}` : src.type.toUpperCase();
      item.innerHTML = `
        <img class="source-thumb" src="${src.thumbnailDataUrl}" alt="" />
        <div class="source-meta">
          <div class="source-name">${escapeHtml(src.name)}</div>
          <div class="source-sub">${dims}</div>
        </div>`;
      item.onclick = () => selectCaptureSource(src);
      listEl.appendChild(item);
    }
  }

  async function selectCaptureSource(src) {
    activeDisplayBounds = src.bounds || null;
    await patchState({ recording: { sourceId: src.id, sourceName: src.name } });
    await startScreenStream(src.id);
    renderSourceList();
  }

  async function startScreenStream(sourceId) {
    if (screenStream) {
      screenStream.getTracks().forEach((t) => t.stop());
      screenStream = null;
    }
    try {
      screenStream = await navigator.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: sourceId } },
        video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: sourceId, maxFrameRate: 60 } }
      });
    } catch (_) {
      screenStream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: sourceId, maxFrameRate: 60 } }
      });
    }
    screenVideo.srcObject = screenStream;
    await screenVideo.play().catch(() => {});
    mixer.attachSystemStream(screenStream);
  }

  async function populateMediaDevices() {
    try {
      const devs = await navigator.mediaDevices.enumerateDevices();
      const mics = devs.filter((d) => d.kind === 'audioinput');
      const cams = devs.filter((d) => d.kind === 'videoinput');
      document.getElementById('micSelect').innerHTML = mics
        .map((m, i) => `<option value="${m.deviceId}">${escapeHtml(m.label || `Mic ${i + 1}`)}</option>`)
        .join('');
      document.getElementById('localCamSelect').innerHTML = cams
        .map((c, i) => `<option value="${c.deviceId}">${escapeHtml(c.label || `Camera ${i + 1}`)}</option>`)
        .join('');
    } catch (_) {}
  }

  async function attachMic(deviceId) {
    if (micStream) {
      micStream.getTracks().forEach((t) => t.stop());
      micStream = null;
    }
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: deviceId && deviceId !== 'default' ? { deviceId: { exact: deviceId } } : true,
        video: false
      });
      mixer.attachMicStream(micStream);
    } catch (_) {}
  }

  async function attachLocalCam(deviceId) {
    if (localCamStream) {
      localCamStream.getTracks().forEach((t) => t.stop());
      localCamStream = null;
    }
    if (state.camera.source !== 'local') return;
    try {
      localCamStream = await navigator.mediaDevices.getUserMedia({
        video: deviceId ? { deviceId: { exact: deviceId }, width: 1280, height: 720 } : true,
        audio: false
      });
      localCamVideo.srcObject = localCamStream;
      await localCamVideo.play().catch(() => {});
    } catch (err) {
      showToast('Could not open local webcam: ' + err.message);
    }
  }

  // --- Recording Engine ---
  async function toggleRecording() {
    if (state.recording.status === 'idle') {
      await startRecording();
    } else if (state.recording.status === 'recording' || state.recording.status === 'paused') {
      await stopRecording();
    }
  }

  async function startRecording() {
    recordedChunks = [];
    const fps = state.quality.fps || 30;
    const videoStream = compositor.captureRecordStream(fps);
    const audioStream = mixer.getMixedStream();
    const combined = new MediaStream([...videoStream.getVideoTracks(), ...audioStream.getAudioTracks()]);

    const preferredMimes =
      state.quality.format === 'mp4'
        ? [
            'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
            'video/webm;codecs=h264,opus',
            'video/webm;codecs=vp9,opus',
            'video/webm'
          ]
        : ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];

    const mimeType = preferredMimes.find((m) => MediaRecorder.isTypeSupported(m)) || 'video/webm';
    const bps = Math.round((state.quality.videoBitrateMbps || 12) * 1_000_000);

    mediaRecorder = new MediaRecorder(combined, {
      mimeType,
      videoBitsPerSecond: bps,
      audioBitsPerSecond: 192_000
    });

    mediaRecorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) recordedChunks.push(ev.data);
    };

    mediaRecorder.onstop = async () => {
      compositor.showHandles = true;
      await patchState({ recording: { status: 'saving' } });
      showToast('Saving & finalizing recording...');
      const blob = new Blob(recordedChunks, { type: mimeType });
      const arrayBuffer = await blob.arrayBuffer();
      const res = await api.saveRecording(arrayBuffer, {
        format: state.quality.format,
        mimeType,
        fps: state.quality.fps,
        videoBitrateMbps: state.quality.videoBitrateMbps
      });
      await patchState({ recording: { status: 'idle', elapsedMs: 0 } });
      showToast(`Saved: ${res.name} (${formatBytes(res.sizeBytes)})`, 3600);
    };

    compositor.showHandles = false;
    mediaRecorder.start(500);
    recAccumulatedMs = 0;
    recStartTime = Date.now();
    await patchState({ recording: { status: 'recording', elapsedMs: 0 } });

    clearInterval(recTimerInterval);
    recTimerInterval = setInterval(() => {
      if (state.recording.status === 'recording') {
        const elapsed = recAccumulatedMs + (Date.now() - recStartTime);
        updateTimerText(elapsed);
        const autoStop = Number(state.recording.autoStopMinutes) || 0;
        if (autoStop > 0 && elapsed >= autoStop * 60_000) {
          stopRecording();
        }
      }
    }, 250);
  }

  async function togglePause() {
    if (!mediaRecorder) return;
    if (state.recording.status === 'recording') {
      mediaRecorder.pause();
      recAccumulatedMs += Date.now() - recStartTime;
      await patchState({ recording: { status: 'paused' } });
    } else if (state.recording.status === 'paused') {
      mediaRecorder.resume();
      recStartTime = Date.now();
      await patchState({ recording: { status: 'recording' } });
    }
  }

  async function stopRecording() {
    clearInterval(recTimerInterval);
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
      mediaRecorder.stop();
    }
    updateTimerText(0);
  }

  // --- RTMP Live Streaming ---
  async function toggleLiveStream() {
    if (state.stream.live) {
      if (streamRecorder && streamRecorder.state !== 'inactive') streamRecorder.stop();
      streamRecorder = null;
      await api.stopLiveStream();
      showToast('Live Stream ended');
      return;
    }

    const rtmpUrl = document.getElementById('rtmpUrlInput').value.trim();
    const streamKey = document.getElementById('streamKeyInput').value.trim();
    if (!rtmpUrl) {
      showToast('Enter an RTMP server URL first');
      return;
    }
    try {
      await api.startLiveStream({
        rtmpUrl,
        streamKey,
        bitrateMbps: Math.min(state.quality.videoBitrateMbps || 6, 8),
        fps: state.quality.fps || 30
      });
      const videoStream = compositor.captureRecordStream(state.quality.fps || 30);
      const audioStream = mixer.getMixedStream();
      const combined = new MediaStream([...videoStream.getVideoTracks(), ...audioStream.getAudioTracks()]);
      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp8,opus') ? 'video/webm;codecs=vp8,opus' : 'video/webm';
      streamRecorder = new MediaRecorder(combined, { mimeType: mime, videoBitsPerSecond: 6_000_000 });
      streamRecorder.ondataavailable = async (ev) => {
        if (ev.data && ev.data.size > 0) {
          api.sendStreamChunk(await ev.data.arrayBuffer());
        }
      };
      streamRecorder.start(250);
      showToast('Live Stream started!');
    } catch (err) {
      showToast('Stream error: ' + err.message, 4500);
    }
  }

  async function takeSnapshot() {
    const prevHandles = compositor.showHandles;
    compositor.showHandles = false;
    await new Promise((r) => requestAnimationFrame(r));
    const dataUrl = compositor.recordCanvas.toDataURL('image/png');
    compositor.showHandles = prevHandles;
    const res = await api.saveScreenshot(dataUrl);
    showToast(`Snapshot saved: ${res.name}`);
  }

  function updateTimerText(ms) {
    const totalSec = Math.floor(ms / 1000);
    const h = String(Math.floor(totalSec / 3600)).padStart(2, '0');
    const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
    const s = String(totalSec % 60).padStart(2, '0');
    document.getElementById('recTimer').textContent = `${h}:${m}:${s}`;
  }

  // --- Interactive Canvas Drag / Resize / Draw ---
  function getNormCoords(evt) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: Protocol.clamp((evt.clientX - rect.left) / rect.width, 0, 1),
      y: Protocol.clamp((evt.clientY - rect.top) / rect.height, 0, 1)
    };
  }

  canvas.addEventListener('mousedown', (e) => {
    const pt = getNormCoords(e);
    if (activeTool === 'select') {
      const hit = compositor.hitTestOverlay(pt.x, pt.y);
      if (hit) {
        compositor.activeOverlay = hit.key;
        const o = state[hit.key];
        dragCtx = {
          key: hit.key,
          mode: hit.mode,
          startPt: pt,
          orig: { x: o.x, y: o.y, w: o.w, h: o.h }
        };
      } else {
        compositor.activeOverlay = null;
      }
      return;
    }

    if (activeTool === 'pen' || activeTool === 'highlight') {
      compositor.inProgressAnnotation = { tool: activeTool, color: drawColor, points: [pt] };
    } else {
      compositor.inProgressAnnotation = { tool: activeTool, color: drawColor, x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y };
    }
  });

  window.addEventListener('mousemove', (e) => {
    const pt = getNormCoords(e);
    if (dragCtx) {
      const dx = pt.x - dragCtx.startPt.x;
      const dy = pt.y - dragCtx.startPt.y;
      const o = dragCtx.orig;
      if (dragCtx.mode === 'move') {
        let nx = Protocol.clamp(o.x + dx, 0, 1 - o.w);
        let ny = Protocol.clamp(o.y + dy, 0, 1 - o.h);
        compositor.snapLines = { x: null, y: null };
        if (Math.abs(nx + o.w / 2 - 0.5) < 0.015) {
          nx = 0.5 - o.w / 2;
          compositor.snapLines.x = 0.5;
        }
        if (Math.abs(ny + o.h / 2 - 0.5) < 0.015) {
          ny = 0.5 - o.h / 2;
          compositor.snapLines.y = 0.5;
        }
        state = Protocol.applyStatePatch(state, { [dragCtx.key]: { x: nx, y: ny } });
      } else {
        const nw = Protocol.clamp(o.w + dx, 0.06, 1 - o.x);
        const nh = Protocol.clamp(o.h + dy, 0.06, 1 - o.y);
        state = Protocol.applyStatePatch(state, { [dragCtx.key]: { w: nw, h: nh } });
      }
      return;
    }

    if (compositor.inProgressAnnotation) {
      const ann = compositor.inProgressAnnotation;
      if (ann.tool === 'pen' || ann.tool === 'highlight') {
        ann.points.push(pt);
      } else {
        ann.x2 = pt.x;
        ann.y2 = pt.y;
      }
    }
  });

  window.addEventListener('mouseup', async () => {
    if (dragCtx) {
      const key = dragCtx.key;
      const o = state[key];
      dragCtx = null;
      compositor.snapLines = { x: null, y: null };
      await patchState({ [key]: { x: o.x, y: o.y, w: o.w, h: o.h } });
    }
    if (compositor.inProgressAnnotation) {
      compositor.annotations.push(compositor.inProgressAnnotation);
      compositor.inProgressAnnotation = null;
    }
  });

  // --- UI Synchronization ---
  function renderStateToUI() {
    const pill = document.getElementById('wifiStatusPill');
    const statusText = document.getElementById('wifiStatusText');
    const remoteActions = document.getElementById('remotePhoneActions');
    const phoneTelemetry = document.getElementById('phoneTelemetryText');
    if (state.phone.connected) {
      pill.classList.add('connected');
      statusText.textContent = `Phone: ${state.phone.deviceName}`;
      remoteActions.style.display = 'grid';
      const bat = state.phone.battery !== null ? ` • ${state.phone.battery}%` : '';
      const castBadge = state.phone.screenCasting ? ' • CASTING' : '';
      phoneTelemetry.textContent = `Connected (${state.phone.lens} ${state.phone.resolution}${bat}${castBadge})`;
    } else {
      pill.classList.remove('connected');
      statusText.textContent = 'Phone Wi-Fi: Waiting';
      remoteActions.style.display = 'none';
      phoneTelemetry.textContent = 'Open FrameLink Android app on same Wi-Fi & scan QR';
    }

    document.getElementById('liveBadge').style.display = state.stream?.live ? 'inline-flex' : 'none';
    document.getElementById('toggleLiveStreamBtn').textContent = state.stream?.live ? 'Stop Live Stream' : 'Go Live (RTMP)';
    document.getElementById('toggleProjectorBtn').textContent = state.projector?.active
      ? 'Close Projector'
      : 'Open Fullscreen Projector';

    const recBtn = document.getElementById('recBtn');
    const recLabel = document.getElementById('recBtnLabel');
    const pauseBtn = document.getElementById('pauseBtn');
    if (state.recording.status === 'recording') {
      recBtn.classList.add('recording');
      recLabel.textContent = 'STOP';
      pauseBtn.disabled = false;
      pauseBtn.textContent = 'Pause';
    } else if (state.recording.status === 'paused') {
      recBtn.classList.add('recording');
      recLabel.textContent = 'STOP';
      pauseBtn.disabled = false;
      pauseBtn.textContent = 'Resume';
    } else {
      recBtn.classList.remove('recording');
      recLabel.textContent = state.recording.status === 'saving' ? 'SAVING...' : 'RECORD';
      pauseBtn.disabled = true;
      pauseBtn.textContent = 'Pause';
    }

    document.querySelectorAll('#captureModeTabs .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === state.recording.captureMode);
    });

    document.getElementById('sysAudioToggle').checked = state.audio.systemEnabled;
    document.getElementById('sysAudioVol').value = state.audio.systemVolume;
    document.getElementById('micToggle').checked = state.audio.micEnabled;
    document.getElementById('micVol').value = state.audio.micVolume;
    document.getElementById('phoneAudioToggle').checked = state.audio.phoneEnabled;
    document.getElementById('phoneAudioVol').value = state.audio.phoneVolume;
    mixer.applySettings(state.audio);

    document.getElementById('desktopAudioToPhone').checked = Boolean(state.phone.desktopAudioToPhone);
    document.getElementById('camEnabled').checked = state.camera.enabled;
    document.getElementById('camSourceSelect').value = state.camera.source;
    document.getElementById('localCamRow').style.display = state.camera.source === 'local' ? 'flex' : 'none';
    document.getElementById('camFitSelect').value = state.camera.fitMode || 'contain';
    document.getElementById('camSize').value = state.camera.w;
    document.getElementById('camSizeVal').textContent = Math.round(state.camera.w * 100) + '%';
    document.getElementById('camZoom').value = state.camera.zoom;
    document.getElementById('camZoomVal').textContent = state.camera.zoom.toFixed(1) + 'x';
    document.getElementById('camOpacity').value = state.camera.opacity;
    document.getElementById('camOpacityVal').textContent = Math.round(state.camera.opacity * 100) + '%';
    document.getElementById('camBorderWidth').value = state.camera.borderWidth;
    document.getElementById('camBorderColor').value = state.camera.borderColor;
    document.getElementById('camMirror').checked = state.camera.mirror;
    document.getElementById('camShadow').checked = state.camera.shadow;
    document.getElementById('camChroma').checked = state.camera.chromaKeyEnabled;
    document.getElementById('chromaControls').style.display = state.camera.chromaKeyEnabled ? 'flex' : 'none';
    document.getElementById('chromaColor').value = state.camera.chromaKeyColor;
    document.getElementById('chromaTol').value = state.camera.chromaKeyTolerance;

    document.querySelectorAll('#camShapeBtns button').forEach((b) => {
      b.classList.toggle('cyan', b.dataset.shape === state.camera.shape);
    });

    document.getElementById('logoEnabled').checked = state.logo.enabled;
    document.getElementById('logoScale').value = state.logo.w;
    document.getElementById('logoScaleVal').textContent = Math.round(state.logo.w * 100) + '%';
    document.getElementById('logoOpacity').value = state.logo.opacity;
    document.getElementById('logoOpacityVal').textContent = Math.round(state.logo.opacity * 100) + '%';

    document.getElementById('titleEnabled').checked = state.title.enabled;
    document.getElementById('titleText').value = state.title.text;
    document.getElementById('subtitleText').value = state.title.subtitle;
    document.getElementById('titleTemplate').value = state.title.template;
    document.getElementById('titleTextColor').value = state.title.textColor;
    document.getElementById('titleAccentColor').value = state.title.accentColor;
    document.getElementById('titleFontSize').value = state.title.fontSize;
    document.getElementById('titleFontVal').textContent = state.title.fontSize + 'px';

    document.getElementById('cursorHighlight').checked = state.cursor.highlightEnabled;
    document.getElementById('cursorRipple').checked = state.cursor.clickRipple;
    document.getElementById('cursorColor').value = state.cursor.highlightColor;

    document.getElementById('quickPresetSelect').value =
      state.quality.preset === 'custom' ? 'studio_1080_60' : state.quality.preset;
    document.getElementById('outputPresetSelect').value = state.quality.preset;
    document.getElementById('outputFormatSelect').value = state.quality.format;
    document.getElementById('fpsSelect').value = String(state.quality.fps);
    document.getElementById('bitrateSlider').value = state.quality.videoBitrateMbps;
    document.getElementById('bitrateVal').textContent = state.quality.videoBitrateMbps + ' Mbps';
    document.getElementById('autoStopInput').value = state.recording.autoStopMinutes || 0;
  }

  // --- Event Bindings ---
  document.getElementById('minBtn').onclick = () => api.minimize();
  document.getElementById('maxBtn').onclick = () => api.toggleMaximize();
  document.getElementById('closeBtn').onclick = () => api.close();
  document.getElementById('openFolderBtn').onclick = () => api.openOutputFolder();
  document.getElementById('refreshSourcesBtn').onclick = refreshSources;
  document.getElementById('pickRegionBtn').onclick = () => api.openRegionPicker(null);

  document.getElementById('camOnlyModeBtn').onclick = async () => {
    await patchState({ recording: { captureMode: 'camera_only' } });
    renderSourceList();
  };

  document.querySelectorAll('#captureModeTabs .seg-btn').forEach((btn) => {
    btn.onclick = async () => {
      await patchState({ recording: { captureMode: btn.dataset.mode } });
      renderSourceList();
      if (btn.dataset.mode === 'region') api.openRegionPicker(null);
    };
  });

  document.querySelectorAll('#inspectorTabs .seg-btn').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('#inspectorTabs .seg-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById('tab-' + btn.dataset.tab).classList.add('active');
    };
  });

  document.querySelectorAll('.tool-btn[data-tool]').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('.tool-btn[data-tool]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      activeTool = btn.dataset.tool;
    };
  });
  document.querySelectorAll('.color-dot').forEach((dot) => {
    dot.onclick = () => {
      document.querySelectorAll('.color-dot').forEach((d) => d.classList.remove('active'));
      dot.classList.add('active');
      drawColor = dot.dataset.color;
    };
  });
  document.getElementById('undoDrawBtn').onclick = () => compositor.annotations.pop();
  document.getElementById('clearDrawBtn').onclick = () => { compositor.annotations = []; };

  document.getElementById('recBtn').onclick = toggleRecording;
  document.getElementById('pauseBtn').onclick = togglePause;
  document.getElementById('snapBtn').onclick = takeSnapshot;

  // Audio bindings
  document.getElementById('sysAudioToggle').onchange = (e) => patchState({ audio: { systemEnabled: e.target.checked } });
  document.getElementById('sysAudioVol').oninput = (e) => patchState({ audio: { systemVolume: Number(e.target.value) } });
  document.getElementById('micToggle').onchange = (e) => patchState({ audio: { micEnabled: e.target.checked } });
  document.getElementById('micVol').oninput = (e) => patchState({ audio: { micVolume: Number(e.target.value) } });
  document.getElementById('micSelect').onchange = async (e) => {
    await attachMic(e.target.value);
    await patchState({ audio: { micDeviceId: e.target.value } });
  };
  document.getElementById('phoneAudioToggle').onchange = (e) => patchState({ audio: { phoneEnabled: e.target.checked } });
  document.getElementById('phoneAudioVol').oninput = (e) => patchState({ audio: { phoneVolume: Number(e.target.value) } });

  // Phone & Camera bindings
  document.getElementById('refreshQrBtn').onclick = async () => updateWifiUI(await api.getQrPairingInfo());
  document.getElementById('ipSelect').onchange = async (e) => updateWifiUI(await api.setPreferredIp(e.target.value));
  document.getElementById('flipPhoneLensBtn').onclick = () => api.sendPhoneCommand('switch_lens');
  document.getElementById('toggleTorchBtn').onclick = () => api.sendPhoneCommand('toggle_torch');
  document.getElementById('desktopAudioToPhone').onchange = (e) =>
    patchState({ phone: { desktopAudioToPhone: e.target.checked } });

  document.getElementById('camEnabled').onchange = (e) => patchState({ camera: { enabled: e.target.checked } });
  document.getElementById('camSourceSelect').onchange = async (e) => {
    await patchState({ camera: { source: e.target.value } });
    await attachLocalCam(document.getElementById('localCamSelect').value);
  };
  document.getElementById('localCamSelect').onchange = (e) => attachLocalCam(e.target.value);
  document.getElementById('camFitSelect').onchange = (e) => patchState({ camera: { fitMode: e.target.value } });
  document.querySelectorAll('#camShapeBtns button').forEach((btn) => {
    btn.onclick = () => patchState({ camera: { shape: btn.dataset.shape } });
  });
  document.getElementById('camSize').oninput = (e) => {
    const s = Number(e.target.value);
    patchState({ camera: { w: s, h: s * 1.25 } });
  };
  document.getElementById('camZoom').oninput = (e) => patchState({ camera: { zoom: Number(e.target.value) } });
  document.getElementById('camOpacity').oninput = (e) => patchState({ camera: { opacity: Number(e.target.value) } });
  document.getElementById('camBorderWidth').oninput = (e) => patchState({ camera: { borderWidth: Number(e.target.value) } });
  document.getElementById('camBorderColor').oninput = (e) => patchState({ camera: { borderColor: e.target.value } });
  document.getElementById('camMirror').onchange = (e) => patchState({ camera: { mirror: e.target.checked } });
  document.getElementById('camShadow').onchange = (e) => patchState({ camera: { shadow: e.target.checked } });
  document.getElementById('camChroma').onchange = (e) => patchState({ camera: { chromaKeyEnabled: e.target.checked } });
  document.getElementById('chromaColor').oninput = (e) => patchState({ camera: { chromaKeyColor: e.target.value } });
  document.getElementById('chromaTol').oninput = (e) => patchState({ camera: { chromaKeyTolerance: Number(e.target.value) } });

  // Logo & Title & Cursor bindings
  document.getElementById('logoEnabled').onchange = (e) => patchState({ logo: { enabled: e.target.checked } });
  document.getElementById('uploadLogoBtn').onclick = () => document.getElementById('logoFileInput').click();
  document.getElementById('useDefaultLogoBtn').onclick = () => {
    compositor.setLogoDataUrl('');
    patchState({ logo: { enabled: true, dataUrl: '' } });
  };
  document.getElementById('logoFileInput').onchange = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      compositor.setLogoDataUrl(reader.result);
      patchState({ logo: { enabled: true, dataUrl: reader.result, name: file.name } });
    };
    reader.readAsDataURL(file);
  };
  document.getElementById('logoScale').oninput = (e) => patchState({ logo: { w: Number(e.target.value) } });
  document.getElementById('logoOpacity').oninput = (e) => patchState({ logo: { opacity: Number(e.target.value) } });

  document.getElementById('titleEnabled').onchange = (e) => patchState({ title: { enabled: e.target.checked } });
  document.getElementById('titleText').oninput = (e) => patchState({ title: { text: e.target.value } });
  document.getElementById('subtitleText').oninput = (e) => patchState({ title: { subtitle: e.target.value } });
  document.getElementById('titleTemplate').onchange = (e) => patchState({ title: { template: e.target.value } });
  document.getElementById('titleTextColor').oninput = (e) => patchState({ title: { textColor: e.target.value } });
  document.getElementById('titleAccentColor').oninput = (e) => patchState({ title: { accentColor: e.target.value } });
  document.getElementById('titleFontSize').oninput = (e) => patchState({ title: { fontSize: Number(e.target.value) } });

  document.getElementById('cursorHighlight').onchange = (e) => patchState({ cursor: { highlightEnabled: e.target.checked } });
  document.getElementById('cursorRipple').onchange = (e) => patchState({ cursor: { clickRipple: e.target.checked } });
  document.getElementById('cursorColor').oninput = (e) => patchState({ cursor: { highlightColor: e.target.value } });

  // Broadcast, Projector & Conference bindings
  document.getElementById('streamPlatform').onchange = (e) => {
    const url = STREAM_RTMP_PRESETS[e.target.value] || '';
    if (url) document.getElementById('rtmpUrlInput').value = url;
  };
  document.getElementById('toggleLiveStreamBtn').onclick = toggleLiveStream;

  const toggleProjector = async () => {
    if (state.projector?.active) {
      await api.closeProjector();
    } else {
      const id = document.getElementById('projectorDisplaySelect').value;
      await api.openProjector(id);
    }
  };
  document.getElementById('toggleProjectorBtn').onclick = toggleProjector;
  document.getElementById('topProjectorBtn').onclick = toggleProjector;

  const openConf = async () => {
    const roomId = document.getElementById('confRoomInput').value.trim() || 'tsl-studio';
    const url = await api.openConferenceWindow(roomId);
    document.getElementById('confUrlText').textContent = url;
  };
  document.getElementById('openConfBtn').onclick = openConf;
  document.getElementById('topConferenceBtn').onclick = openConf;
  document.getElementById('copyConfUrlBtn').onclick = async () => {
    const roomId = document.getElementById('confRoomInput').value.trim() || 'tsl-studio';
    const url = wifiInfo ? `http://${wifiInfo.ip}:${wifiInfo.port}/room?id=${encodeURIComponent(roomId)}` : '';
    if (url) {
      await navigator.clipboard.writeText(url).catch(() => {});
      showToast('Conference link copied: ' + url);
    }
  };

  // Output & Quality bindings
  document.getElementById('quickPresetSelect').onchange = (e) => patchState({ quality: { preset: e.target.value } });
  document.getElementById('outputPresetSelect').onchange = (e) => patchState({ quality: { preset: e.target.value } });
  document.getElementById('outputFormatSelect').onchange = (e) => patchState({ quality: { format: e.target.value } });
  document.getElementById('fpsSelect').onchange = (e) => patchState({ quality: { preset: 'custom', fps: Number(e.target.value) } });
  document.getElementById('bitrateSlider').oninput = (e) => patchState({ quality: { preset: 'custom', videoBitrateMbps: Number(e.target.value) } });
  document.getElementById('autoStopInput').onchange = (e) => patchState({ recording: { autoStopMinutes: Number(e.target.value) || 0 } });
  document.getElementById('chooseFolderBtn').onclick = async () => {
    const dir = await api.chooseOutputFolder();
    document.getElementById('outputDirText').textContent = dir;
  };

  // Media Library & About Modals
  async function loadMediaLibrary() {
    const items = await api.listMediaFiles();
    const grid = document.getElementById('mediaGrid');
    if (items.length === 0) {
      grid.innerHTML = '<div style="color:var(--text-muted);">No recordings or snapshots yet.</div>';
      return;
    }
    grid.innerHTML = '';
    for (const item of items) {
      const card = document.createElement('div');
      card.className = 'media-card';
      const fileUrl = 'file:///' + item.path.replace(/\\/g, '/');
      card.innerHTML = `
        ${item.kind === 'image'
          ? `<img src="${fileUrl}" style="width:100%;height:140px;object-fit:cover;border-radius:8px;" />`
          : `<video src="${fileUrl}" controls style="width:100%;height:140px;border-radius:8px;background:#000;"></video>`}
        <div style="font-weight:600;font-size:12px;word-break:break-all;">${escapeHtml(item.name)}</div>
        <div style="font-size:11px;color:var(--text-muted);">${item.ext.toUpperCase()} &bull; ${formatBytes(item.sizeBytes)}</div>
        <div class="grid-2">
          <button class="btn" data-act="reveal">Show File</button>
          <button class="btn danger" data-act="del">Delete</button>
        </div>
        ${item.kind === 'video' ? `<button class="btn cyan" data-act="gif">Export GIF</button>` : ''}
      `;
      card.querySelector('[data-act="reveal"]').onclick = () => api.revealInFolder(item.path);
      card.querySelector('[data-act="del"]').onclick = async () => {
        await api.deleteMediaFile(item.path);
        loadMediaLibrary();
      };
      const gifBtn = card.querySelector('[data-act="gif"]');
      if (gifBtn) {
        gifBtn.onclick = async () => {
          showToast('Exporting GIF...');
          try {
            await api.exportMediaFile(item.path, { format: 'gif', fps: 15 });
            showToast('GIF exported!');
            loadMediaLibrary();
          } catch (err) {
            showToast(err.message);
          }
        };
      }
      grid.appendChild(card);
    }
  }

  document.getElementById('openLibraryBtn').onclick = () => {
    document.getElementById('libraryModal').classList.add('open');
    loadMediaLibrary();
  };
  document.getElementById('closeLibBtn').onclick = () => document.getElementById('libraryModal').classList.remove('open');
  document.getElementById('refreshLibBtn').onclick = loadMediaLibrary;
  document.getElementById('aboutBtn').onclick = () => document.getElementById('aboutModal').classList.add('open');
  document.getElementById('closeAboutBtn').onclick = () => document.getElementById('aboutModal').classList.remove('open');

  // --- Events from Main / Wi-Fi Phone ---
  api.onStateChanged((nextState, source) => {
    state = nextState;
    if (source === 'phone' && state.logo?.dataUrl) {
      compositor.setLogoDataUrl(state.logo.dataUrl);
    }
    renderStateToUI();
  });

  api.onPhoneVideoFrame((buffer) => compositor.pushPhoneFrame(buffer));
  api.onPhoneScreenFrame((buffer) => compositor.pushPhoneScreenFrame(buffer));
  api.onPhoneAudioChunk((buffer) => mixer.pushPhonePcm16(new Uint8Array(buffer), 16000));
  api.onStreamStatus((info) => {
    if (info?.error) showToast('Stream error: ' + info.error, 4500);
  });

  api.onRemoteCommand(({ command }) => {
    if (command === 'toggle_record') toggleRecording();
    else if (command === 'start_record' && state.recording.status === 'idle') startRecording();
    else if (command === 'stop_record' && state.recording.status !== 'idle') stopRecording();
    else if (command === 'toggle_pause') togglePause();
    else if (command === 'snapshot') takeSnapshot();
    else if (command === 'toggle_camera') patchState({ camera: { enabled: !state.camera.enabled } });
    else if (command === 'toggle_projector') toggleProjector();
    else if (command === 'toggle_draw') {
      const nextTool = activeTool === 'pen' ? 'select' : 'pen';
      document.querySelector(`.tool-btn[data-tool="${nextTool}"]`)?.click();
    }
  });

  api.onCursorTick((pt) => {
    const b = activeDisplayBounds || pt.bounds;
    if (!b || !b.width || !b.height) return;
    let nx = (pt.x - b.x) / b.width;
    let ny = (pt.y - b.y) / b.height;
    if (state.recording.captureMode === 'region' && state.recording.region) {
      const r = state.recording.region;
      nx = (nx - r.x) / r.w;
      ny = (ny - r.y) / r.h;
    }
    if (nx >= 0 && nx <= 1 && ny >= 0 && ny <= 1) {
      compositor.updateCursor(nx, ny);
    }
  });

  function formatBytes(b) {
    if (b < 1024) return b + ' B';
    if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
    return (b / 1048576).toFixed(1) + ' MB';
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  init();
})();
