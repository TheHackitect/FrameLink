# FrameLink Studio v2.0.0

**FrameLink Studio** is a high-efficiency, cross-platform screen recording, live streaming, fullscreen projection, video conferencing, and wireless mobile camera/casting suite — engineered by **TheHackitect Solutions Limited (TSL)** (`https://tslweb.site`).

**Developer & Architect**: **Kolawole Marvellous Olaoluwa (Thehackitect)** — Founder & CEO, [TheHackitect Solutions Limited](https://tslweb.site).

---

## Core Capabilities

### Desktop Studio (`desktop/`)
- **Multi-Target Screen Capture**: Multi-monitor Display picker, Specific Application Window capture, Bandicam-style **Interactive Region Picker** (`16:9`, `9:16`, `1:1` presets), **Phone Screen Cast** (`MediaProjection`), and **Phone Camera-Only** mode.
- **Interactive GPU Compositor**:
  - Drag and resize **Camera**, **Logo/Watermark** (including transparent TSL branding), and **Title/Lower-Third** overlays directly on the live preview stage with magnetic center snap guides.
  - Camera overlay framing modes (`Fit Full View` to preserve crisp full FOV without over-zooming, or `Fill Box`), shapes (`Circle`, `Round`, `Rect`, `9:16`), chroma key (green/blue screen), zoom, mirror, and border styling.
  - Bandicam-style **Live Drawing Tools** (Pen, Arrow, Box, Highlighter), **Global Mouse Cursor Halo & Click Ripples**, **Auto-Stop Timer**, and **Global Hotkeys** (`F9`, `F10`, `F11`, `F8`, `F7`).
- **RTMP Live Streaming**: Broadcast directly to **YouTube Live**, **Twitch**, **Facebook Live**, **Kick**, or any custom RTMP/RTMPS ingest via FFmpeg zero-latency H.264/AAC encoding.
- **Fullscreen Projector Output**: Launch a dedicated borderless fullscreen stage mirror on any connected secondary monitor or projector (`ESC` to exit).
- **WebRTC Video Conferencing Room (`/room`)**: Multi-participant LAN/web video conference room with camera/mic toggles, screen sharing, raise hand, live room chat, and host controls (Mute All / Kick).
- **Audio Studio Mixer**: Real-time mixing of Desktop System Audio, Local Microphone, and Wi-Fi Phone PCM16 audio + optional Desktop-to-Phone audio casting.

### Mobile Companion App (`mobile-android/`)
- **Play Store Ready (`v2.0.0`, targetSdk 35)**: Minified/shrunk R8 release `.aab` and signed `.apk`, scoped `network_security_config.xml`, `allowBackup="false"`, and high-contrast Material 3 dark controls.
- **HD Camera Streaming**: CameraX 720p `ResolutionSelector` with stride-safe `toBitmap()` pipeline, front/back lens flip, torch toggle, and 16kHz PCM mic streaming.
- **Mobile Screen Casting**: Foreground `MediaProjection` screen cast streaming your phone display straight to FrameLink Desktop.
- **Recordings Explorer & Downloader**: Browse recordings & snapshots stored on your PC and download them directly to `Downloads/FrameLink` via `DownloadManager`.
- **Interactive Touchpad Remote**: Live desktop stage preview with finger-drag camera positioning, size/shape controls, title editing, projector/conference launchers, and Record/Pause/Snapshot triggers.

---

## Automated Tests & Building

```bash
cd desktop
npm install
npm test
xvfb-run -a node ../tests/smoke-electron.js
```

```bash
cd mobile-android
./gradlew test assembleRelease bundleRelease
```
