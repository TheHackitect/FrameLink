# FrameLink Studio

**FrameLink Studio** is a high-efficiency, cross-platform screen recording suite (Windows, Linux, macOS) paired with a native **Android Wi-Fi Camera & Remote Studio App** (plus instant mobile web companion).

Built to combine Bandicam-style capture flexibility with interactive wireless phone camera & overlay control over LAN Wi-Fi.

---

## Key Features

### Desktop Studio (`desktop/`)
- **Flexible Capture Targets**: Full Multi-Monitor Display selection, Specific Application Window capture, Bandicam-style **Interactive Region Picker** (with `16:9`, `9:16`, `1:1` presets), and **Phone Camera-Only** mode.
- **Interactive Stage & Real-Time GPU Compositor**:
  - Drag and resize **Camera**, **Logo/Watermark**, and **Title / Lower-Third** overlays directly on the live preview stage with magnetic center snap guides.
  - Selection handles and guides are isolated to the preview UI and never leak into the recorded output stream.
- **Wi-Fi Phone Camera Overlay**:
  - Instant pairing via **QR Code**, **UDP LAN Auto-Discovery**, or manual `IP:Port`.
  - Shapes: **Circle**, **Rounded**, **Rectangle**, **Portrait (9:16)**.
  - Live **Chroma Key (Green/Blue Screen)** removal, zoom, mirror flip, border thickness & color, drop shadow, and opacity.
  - Supports switching to a local USB webcam anytime.
- **Bandicam-Class Power Tools**:
  - **Live Drawing & Annotations**: Freehand Pen, Arrow, Highlighter, and Box directly on the live recording.
  - **Mouse Cursor Halo & Click Ripple** effects tracked globally across displays.
  - **Audio Studio Mixer**: Mixes System Loopback Audio, Local Microphone, and Wi-Fi Phone Microphone with independent gain sliders, mute toggles, dynamics compressor, and real-time VU meters.
  - **Auto-Stop Timer** & **Global Hotkeys**: `F9` Record/Stop, `F10` Pause/Resume, `F11` Snapshot, `F8` Toggle Camera, `F7` Pen Mode.
  - **Flexible Encoding & Built-in Library**: Export **MP4 (H.264/AAC)**, **WebM (VP9/Opus)**, **MKV**, or **Animated GIF** via FFmpeg, plus built-in Recordings Library.

### Mobile Companion App (`mobile-android/`)
- **Zero-Friction Pairing**: Built-in ZXing QR scanner + UDP LAN broadcast discovery (`port 47890`).
- **Low-Latency Camera & Mic Streamer**: CameraX front/back lens switching, torch control, and 16kHz PCM mic streaming over binary WebSocket (`port 47891`).
- **Interactive Touchpad Remote**: Live desktop preview streamed back to your phone — drag your finger on your phone screen to reposition the desktop camera overlay, resize it, switch shapes, edit live title text, toggle logo/title/camera, adjust mic gain, and trigger Record/Pause/Snapshot remotely.
- **Mobile Web Companion Fallback**: Served automatically by the desktop app at `http://<desktop-ip>:47891/companion`.

---

## Project Structure

```
FrameLink/
├── shared/protocol.js          # Shared state schema, clamping, presets & binary packet framing
├── desktop/                    # Electron Desktop Studio (Windows, Linux, macOS)
│   ├── src/main/               # Main process, Wi-Fi server, UDP discovery, FFmpeg exporter
│   └── src/renderer/           # Dark studio UI, 60fps compositor, Web Audio mixer
├── mobile-android/             # Native Kotlin + CameraX Android companion app
└── tests/run-all.js            # Automated unit + Wi-Fi/WS/UDP + FFmpeg integration tests
```

---

## Development & Building

### Run Automated Tests
```bash
cd desktop
npm install
npm test
```

### Run Desktop Studio in Dev Mode
```bash
cd desktop
npm start
```

### Build Desktop Installers
```bash
cd desktop
npm run build:win    # Windows NSIS installer & Portable .exe
npm run build:linux  # Linux AppImage & .deb
npm run build:mac    # macOS Universal .dmg
```

### Build Android APK
```bash
cd mobile-android
./gradlew test assembleRelease   # or assembleDebug
```
