class StudioAudioMixer {
  constructor() {
    this.ctx = null;
    this.dest = null;

    this.sysGain = null;
    this.micGain = null;
    this.phoneGain = null;

    this.sysAnalyser = null;
    this.micAnalyser = null;
    this.phoneAnalyser = null;

    this.sysSource = null;
    this.micSource = null;
    this.phoneNextPlayTime = 0;

    this.onDesktopPcm16 = null;
    this.tapNode = null;

    this.stateAudio = {
      systemEnabled: true,
      systemVolume: 0.85,
      micEnabled: true,
      micVolume: 0.9,
      phoneEnabled: true,
      phoneVolume: 0.9
    };
  }

  init() {
    if (this.ctx) return;
    this.ctx = new AudioContext({ sampleRate: 48000 });
    this.dest = this.ctx.createMediaStreamDestination();

    const masterComp = this.ctx.createDynamicsCompressor();
    masterComp.threshold.value = -14;
    masterComp.ratio.value = 4;
    masterComp.connect(this.dest);

    this.sysGain = this.ctx.createGain();
    this.micGain = this.ctx.createGain();
    this.phoneGain = this.ctx.createGain();

    this.sysAnalyser = this.ctx.createAnalyser();
    this.micAnalyser = this.ctx.createAnalyser();
    this.phoneAnalyser = this.ctx.createAnalyser();
    this.sysAnalyser.fftSize = 256;
    this.micAnalyser.fftSize = 256;
    this.phoneAnalyser.fftSize = 256;

    this.sysGain.connect(this.sysAnalyser);
    this.sysAnalyser.connect(masterComp);

    this.micGain.connect(this.micAnalyser);
    this.micAnalyser.connect(masterComp);

    this.phoneGain.connect(this.phoneAnalyser);
    this.phoneAnalyser.connect(masterComp);

    // Optional tap of Desktop System Audio for Desktop->Phone casting (downsampled 48kHz -> 16kHz PCM16)
    this.tapNode = this.ctx.createScriptProcessor(2048, 1, 1);
    const silentSink = this.ctx.createGain();
    silentSink.gain.value = 0;
    this.sysAnalyser.connect(this.tapNode);
    this.tapNode.connect(silentSink);
    silentSink.connect(this.ctx.destination);
    this.tapNode.onaudioprocess = (ev) => {
      if (!this.onDesktopPcm16) return;
      const input = ev.inputBuffer.getChannelData(0);
      const outLen = Math.floor(input.length / 3);
      const out = new Int16Array(outLen);
      for (let i = 0; i < outLen; i++) {
        const s = Math.max(-1, Math.min(1, input[i * 3]));
        out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      this.onDesktopPcm16(new Uint8Array(out.buffer));
    };

    this.applySettings(this.stateAudio);
  }

  getMixedStream() {
    this.init();
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.dest.stream;
  }

  attachSystemStream(mediaStream) {
    this.init();
    if (this.sysSource) {
      try { this.sysSource.disconnect(); } catch (_) {}
      this.sysSource = null;
    }
    if (mediaStream && mediaStream.getAudioTracks().length > 0) {
      this.sysSource = this.ctx.createMediaStreamSource(mediaStream);
      this.sysSource.connect(this.sysGain);
    }
  }

  attachMicStream(mediaStream) {
    this.init();
    if (this.micSource) {
      try { this.micSource.disconnect(); } catch (_) {}
      this.micSource = null;
    }
    if (mediaStream && mediaStream.getAudioTracks().length > 0) {
      this.micSource = this.ctx.createMediaStreamSource(mediaStream);
      this.micSource.connect(this.micGain);
    }
  }

  pushPhonePcm16(uint8Buffer, sampleRate = 16000) {
    this.init();
    if (!this.stateAudio.phoneEnabled) return;
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    const byteLen = uint8Buffer.byteLength - (uint8Buffer.byteLength % 2);
    if (byteLen <= 0) return;

    const view = new DataView(uint8Buffer.buffer, uint8Buffer.byteOffset, byteLen);
    const numSamples = byteLen / 2;
    const audioBuf = this.ctx.createBuffer(1, numSamples, sampleRate);
    const ch = audioBuf.getChannelData(0);
    for (let i = 0; i < numSamples; i++) {
      ch[i] = view.getInt16(i * 2, true) / 32768.0;
    }

    const src = this.ctx.createBufferSource();
    src.buffer = audioBuf;
    src.connect(this.phoneGain);

    const now = this.ctx.currentTime;
    if (this.phoneNextPlayTime < now || this.phoneNextPlayTime > now + 0.35) {
      this.phoneNextPlayTime = now + 0.04;
    }
    src.start(this.phoneNextPlayTime);
    this.phoneNextPlayTime += audioBuf.duration;
  }

  applySettings(audioState) {
    this.stateAudio = { ...this.stateAudio, ...audioState };
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    this.sysGain.gain.setTargetAtTime(
      this.stateAudio.systemEnabled ? this.stateAudio.systemVolume : 0,
      now,
      0.02
    );
    this.micGain.gain.setTargetAtTime(
      this.stateAudio.micEnabled ? this.stateAudio.micVolume : 0,
      now,
      0.02
    );
    this.phoneGain.gain.setTargetAtTime(
      this.stateAudio.phoneEnabled ? this.stateAudio.phoneVolume : 0,
      now,
      0.02
    );
  }

  _readLevel(analyser) {
    if (!analyser) return 0;
    const data = new Uint8Array(analyser.frequencyBinCount);
    analyser.getByteTimeDomainData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i++) {
      const v = (data[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / data.length);
    return Math.min(100, Math.round(rms * 260));
  }

  getVuLevels() {
    return {
      sys: this.stateAudio.systemEnabled ? this._readLevel(this.sysAnalyser) : 0,
      mic: this.stateAudio.micEnabled ? this._readLevel(this.micAnalyser) : 0,
      phone: this.stateAudio.phoneEnabled ? this._readLevel(this.phoneAnalyser) : 0
    };
  }
}
