const {
  app,
  BrowserWindow,
  ipcMain,
  desktopCapturer,
  screen,
  globalShortcut,
  Tray,
  Menu,
  dialog,
  shell,
  nativeImage
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

const { WifiStudioServer } = require('./wifi-server');
const { checkFfmpegAvailable, exportRecording, LiveRtmpStreamer } = require('./ffmpeg-service');

let Protocol;
try {
  Protocol = require(path.resolve(__dirname, '../../../shared/protocol.js'));
} catch (_) {
  Protocol = require(path.resolve(process.resourcesPath || __dirname, 'shared/protocol.js'));
}

let mainWindow = null;
let regionWindow = null;
let projectorWindow = null;
let conferenceWindow = null;
let tray = null;
let wifiServer = null;
let rtmpStreamer = new LiveRtmpStreamer();
let cursorInterval = null;
let outputDir = path.join(app.getPath('videos') || os.homedir(), 'FrameLink');
let ffmpegInfo = { available: false, path: 'ffmpeg', version: null };

function ensureOutputDir() {
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }
}

function createMainWindow() {
  const iconPath = path.resolve(__dirname, '../../assets/icon.png');
  mainWindow = new BrowserWindow({
    width: 1460,
    height: 900,
    minWidth: 1120,
    minHeight: 720,
    frame: false,
    backgroundColor: '#0B0E14',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  });

  mainWindow.loadFile(path.resolve(__dirname, '../renderer/index.html'));

  mainWindow.on('closed', () => {
    mainWindow = null;
    if (projectorWindow && !projectorWindow.isDestroyed()) projectorWindow.close();
    if (conferenceWindow && !conferenceWindow.isDestroyed()) conferenceWindow.close();
  });
}

function openProjectorWindow(targetDisplayId) {
  if (projectorWindow && !projectorWindow.isDestroyed()) {
    projectorWindow.focus();
    return true;
  }
  const displays = screen.getAllDisplays();
  const display =
    displays.find((d) => String(d.id) === String(targetDisplayId)) ||
    displays.find((d) => d.id !== screen.getPrimaryDisplay().id) ||
    screen.getPrimaryDisplay();

  projectorWindow = new BrowserWindow({
    x: display.bounds.x,
    y: display.bounds.y,
    width: display.bounds.width,
    height: display.bounds.height,
    fullscreen: true,
    frame: false,
    backgroundColor: '#000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  });

  projectorWindow.loadFile(path.resolve(__dirname, '../renderer/projector.html'));
  wifiServer?.updateState({ projector: { active: true, displayId: String(display.id) } }, 'desktop');

  projectorWindow.on('closed', () => {
    projectorWindow = null;
    wifiServer?.updateState({ projector: { active: false } }, 'desktop');
  });
  return true;
}

function openConferenceWindow(roomId) {
  if (conferenceWindow && !conferenceWindow.isDestroyed()) {
    conferenceWindow.focus();
    return;
  }
  const info = wifiServer.getConnectionInfo();
  const url = `http://127.0.0.1:${info.port}/room?id=${encodeURIComponent(roomId || 'tsl-studio')}&host=1`;
  conferenceWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    backgroundColor: '#090C12',
    title: 'TSL FrameLink Video Conference',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  conferenceWindow.loadURL(url);
  conferenceWindow.on('closed', () => {
    conferenceWindow = null;
  });
}

function createTray() {
  const iconPath = path.resolve(__dirname, '../../assets/icon.png');
  if (!fs.existsSync(iconPath)) return;
  const img = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
  tray = new Tray(img);
  tray.setToolTip('FrameLink Studio — TheHackitect Solutions Limited');
  const menu = Menu.buildFromTemplate([
    { label: 'Show FrameLink Studio', click: () => mainWindow?.show() },
    {
      label: 'Start / Stop Recording (F9)',
      click: () => mainWindow?.webContents.send('wifi:remote-command', { command: 'toggle_record', source: 'tray' })
    },
    {
      label: 'Pause / Resume (F10)',
      click: () => mainWindow?.webContents.send('wifi:remote-command', { command: 'toggle_pause', source: 'tray' })
    },
    {
      label: 'Take Snapshot (F11)',
      click: () => mainWindow?.webContents.send('wifi:remote-command', { command: 'snapshot', source: 'tray' })
    },
    { type: 'separator' },
    { label: 'Open Recordings Folder', click: () => { ensureOutputDir(); shell.openPath(outputDir); } },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() }
  ]);
  tray.setContextMenu(menu);
  tray.on('double-click', () => mainWindow?.show());
}

function registerHotkeys() {
  const shortcuts = [
    ['F9', 'toggle_record'],
    ['F10', 'toggle_pause'],
    ['F11', 'snapshot'],
    ['F8', 'toggle_camera'],
    ['F7', 'toggle_draw']
  ];
  for (const [key, command] of shortcuts) {
    try {
      globalShortcut.register(key, () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('wifi:remote-command', { command, source: 'hotkey' });
        }
      });
    } catch (_) {}
  }
}

function startCursorTracker() {
  if (cursorInterval) return;
  cursorInterval = setInterval(() => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (!wifiServer?.state?.cursor?.highlightEnabled && !wifiServer?.state?.cursor?.showCursor) return;
    const pt = screen.getCursorScreenPoint();
    const displays = screen.getAllDisplays();
    const activeDisplay = screen.getDisplayNearestPoint(pt);
    mainWindow.webContents.send('capture:cursor-tick', {
      x: pt.x,
      y: pt.y,
      displayId: String(activeDisplay.id),
      bounds: activeDisplay.bounds,
      scaleFactor: activeDisplay.scaleFactor,
      displayCount: displays.length
    });
  }, 16);
}

function openRegionPickerWindow(targetDisplayId) {
  if (regionWindow && !regionWindow.isDestroyed()) {
    regionWindow.focus();
    return;
  }
  const displays = screen.getAllDisplays();
  const display =
    displays.find((d) => String(d.id) === String(targetDisplayId)) || screen.getPrimaryDisplay();

  regionWindow = new BrowserWindow({
    x: display.bounds.x,
    y: display.bounds.y,
    width: display.bounds.width,
    height: display.bounds.height,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  regionWindow.loadFile(path.resolve(__dirname, '../renderer/region-picker.html'), {
    query: {
      w: String(display.bounds.width),
      h: String(display.bounds.height),
      displayId: String(display.id)
    }
  });

  regionWindow.on('closed', () => {
    regionWindow = null;
  });
}

async function listCaptureSources() {
  const displays = screen.getAllDisplays();
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 320, height: 180 },
    fetchWindowIcons: true
  });

  const displayMap = new Map(displays.map((d) => [String(d.id), d]));

  return sources.map((src) => {
    const matchedDisplay = displayMap.get(String(src.display_id));
    return {
      id: src.id,
      name: src.name,
      type: src.id.startsWith('screen:') ? 'screen' : 'window',
      displayId: src.display_id ? String(src.display_id) : null,
      bounds: matchedDisplay ? matchedDisplay.bounds : null,
      scaleFactor: matchedDisplay ? matchedDisplay.scaleFactor : 1,
      thumbnailDataUrl: src.thumbnail.toDataURL(),
      appIconDataUrl: src.appIcon ? src.appIcon.toDataURL() : null
    };
  });
}

function listSavedMedia() {
  ensureOutputDir();
  const allowedExt = new Set(['.mp4', '.webm', '.mkv', '.gif', '.png', '.jpg', '.jpeg']);
  const entries = fs.readdirSync(outputDir, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && allowedExt.has(path.extname(e.name).toLowerCase()))
    .map((e) => {
      const fullPath = path.join(outputDir, e.name);
      const stat = fs.statSync(fullPath);
      const ext = path.extname(e.name).toLowerCase().slice(1);
      return {
        name: e.name,
        path: fullPath,
        ext,
        kind: ['png', 'jpg', 'jpeg'].includes(ext) ? 'image' : 'video',
        sizeBytes: stat.size,
        createdAt: stat.mtimeMs
      };
    })
    .sort((a, b) => b.createdAt - a.createdAt);
}

function getTslLogoDataUrl() {
  const p = path.resolve(__dirname, '../../assets/tsl-logo.png');
  if (!fs.existsSync(p)) return '';
  return 'data:image/png;base64,' + fs.readFileSync(p).toString('base64');
}

function setupIpc() {
  ipcMain.handle('win:minimize', () => mainWindow?.minimize());
  ipcMain.handle('win:maximize', () => {
    if (!mainWindow) return false;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    return mainWindow.isMaximized();
  });
  ipcMain.handle('win:close', () => mainWindow?.close());

  ipcMain.handle('app:get-initial-data', async () => {
    ensureOutputDir();
    const qrInfo = await wifiServer.getPairingQrDataUrl();
    return {
      state: wifiServer.state,
      wifi: qrInfo,
      outputDir,
      ffmpeg: ffmpegInfo,
      platform: process.platform,
      version: app.getVersion(),
      credits: Protocol.DEVELOPER_CREDITS,
      tslLogoDataUrl: getTslLogoDataUrl(),
      presets: Protocol.QUALITY_PRESETS
    };
  });

  ipcMain.handle('capture:list-sources', () => listCaptureSources());
  ipcMain.handle('capture:list-displays', () =>
    screen.getAllDisplays().map((d, idx) => ({
      id: String(d.id),
      label: `Display ${idx + 1} (${d.bounds.width}×${d.bounds.height})`,
      bounds: d.bounds,
      primary: d.id === screen.getPrimaryDisplay().id
    }))
  );
  ipcMain.handle('capture:open-region-picker', (_, displayId) => {
    openRegionPickerWindow(displayId);
  });

  ipcMain.on('region-picker:confirm', (_, region) => {
    if (regionWindow && !regionWindow.isDestroyed()) regionWindow.close();
    if (wifiServer && region) {
      wifiServer.updateState({ recording: { captureMode: 'region', region } }, 'desktop');
      mainWindow?.webContents.send('capture:region-selected', region);
    }
  });

  ipcMain.on('region-picker:cancel', () => {
    if (regionWindow && !regionWindow.isDestroyed()) regionWindow.close();
  });

  ipcMain.handle('state:update', (_, patch) => wifiServer.updateState(patch, 'desktop'));

  ipcMain.handle('wifi:get-qr', () => wifiServer.getPairingQrDataUrl());
  ipcMain.handle('wifi:set-ip', (_, ip) => {
    wifiServer.setPreferredIp(ip);
    return wifiServer.getPairingQrDataUrl();
  });
  ipcMain.handle('wifi:phone-command', (_, command, payload) => {
    wifiServer.sendPhoneCommand(command, payload);
    return true;
  });

  ipcMain.on('wifi:desktop-preview', (_, uint8Array) => {
    if (wifiServer && uint8Array) {
      wifiServer.broadcastDesktopPreview(Buffer.from(uint8Array));
    }
  });

  ipcMain.on('wifi:desktop-audio', (_, uint8Array) => {
    if (wifiServer && uint8Array) {
      wifiServer.broadcastDesktopAudio(Buffer.from(uint8Array));
    }
  });

  // Live RTMP Streaming
  ipcMain.handle('stream:start', (_, options) => {
    if (!ffmpegInfo.available) {
      throw new Error('FFmpeg is required for RTMP Live Streaming.');
    }
    rtmpStreamer.start(options);
    wifiServer.updateState({ stream: { live: true, startedAt: Date.now() } }, 'desktop');
    return true;
  });
  ipcMain.on('stream:chunk', (_, arrayBuffer) => {
    rtmpStreamer.writeChunk(arrayBuffer);
  });
  ipcMain.handle('stream:stop', () => {
    rtmpStreamer.stop();
    wifiServer.updateState({ stream: { live: false, startedAt: 0 } }, 'desktop');
    return true;
  });

  // Projector & Video Conference
  ipcMain.handle('projector:open', (_, displayId) => openProjectorWindow(displayId));
  ipcMain.handle('projector:close', () => {
    if (projectorWindow && !projectorWindow.isDestroyed()) projectorWindow.close();
    return true;
  });
  ipcMain.on('projector:frame', (_, uint8Array) => {
    if (projectorWindow && !projectorWindow.isDestroyed() && uint8Array) {
      projectorWindow.webContents.send('projector:render-frame', uint8Array);
    }
  });
  ipcMain.handle('conference:open', (_, roomId) => {
    openConferenceWindow(roomId);
    return wifiServer.getConnectionInfo().conferenceUrl;
  });

  // Media Library
  ipcMain.handle('media:choose-folder', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose FrameLink Recordings Folder',
      defaultPath: outputDir,
      properties: ['openDirectory', 'createDirectory']
    });
    if (!res.canceled && res.filePaths.length > 0) {
      outputDir = res.filePaths[0];
      ensureOutputDir();
      wifiServer.notifyMediaUpdated();
    }
    return outputDir;
  });

  ipcMain.handle('media:open-folder', () => {
    ensureOutputDir();
    return shell.openPath(outputDir);
  });

  ipcMain.handle('media:list', () => listSavedMedia());

  ipcMain.handle('media:reveal', (_, filePath) => {
    shell.showItemInFolder(filePath);
    return true;
  });

  ipcMain.handle('media:delete', (_, filePath) => {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    wifiServer.notifyMediaUpdated();
    return true;
  });

  ipcMain.handle('media:save-screenshot', (_, dataUrl) => {
    ensureOutputDir();
    const base64 = dataUrl.replace(/^data:image\/\w+;base64,/, '');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const outPath = path.join(outputDir, `FrameLink-Snap-${stamp}.png`);
    fs.writeFileSync(outPath, Buffer.from(base64, 'base64'));
    wifiServer.notifyMediaUpdated();
    return { path: outPath, name: path.basename(outPath) };
  });

  ipcMain.handle('media:save-recording', async (_, arrayBuffer, options = {}) => {
    ensureOutputDir();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const targetFormat = options.format || 'mp4';
    const mimeExt = options.mimeType && options.mimeType.includes('mp4') ? 'mp4' : 'webm';
    const rawPath = path.join(outputDir, `FrameLink-${stamp}.${mimeExt}`);
    fs.writeFileSync(rawPath, Buffer.from(arrayBuffer));

    if (ffmpegInfo.available && targetFormat !== mimeExt) {
      const finalPath = path.join(outputDir, `FrameLink-${stamp}.${targetFormat}`);
      try {
        await exportRecording({
          inputPath: rawPath,
          outputPath: finalPath,
          format: targetFormat,
          fps: options.fps || 30,
          videoBitrateMbps: options.videoBitrateMbps || 12
        });
        if (finalPath !== rawPath && fs.existsSync(rawPath)) {
          fs.unlinkSync(rawPath);
        }
        wifiServer.notifyMediaUpdated();
        return {
          path: finalPath,
          name: path.basename(finalPath),
          sizeBytes: fs.statSync(finalPath).size,
          transcoded: true
        };
      } catch (err) {
        wifiServer.notifyMediaUpdated();
        return {
          path: rawPath,
          name: path.basename(rawPath),
          sizeBytes: fs.statSync(rawPath).size,
          transcoded: false,
          warning: err.message
        };
      }
    }

    wifiServer.notifyMediaUpdated();
    return {
      path: rawPath,
      name: path.basename(rawPath),
      sizeBytes: fs.statSync(rawPath).size,
      transcoded: false
    };
  });

  ipcMain.handle('media:export', async (_, filePath, options = {}) => {
    if (!ffmpegInfo.available) {
      throw new Error('FFmpeg is not available on this system for export/trimming.');
    }
    const ext = options.format || 'mp4';
    const base = path.basename(filePath, path.extname(filePath));
    const outPath = path.join(outputDir, `${base}-export-${Date.now()}.${ext}`);
    const res = await exportRecording({
      inputPath: filePath,
      outputPath: outPath,
      format: ext,
      fps: options.fps || 30,
      videoBitrateMbps: options.videoBitrateMbps || 10,
      trimStartSec: options.trimStartSec ?? null,
      trimEndSec: options.trimEndSec ?? null
    });
    wifiServer.notifyMediaUpdated();
    return res;
  });
}

app.whenReady().then(async () => {
  ensureOutputDir();
  ffmpegInfo = await checkFfmpegAvailable();

  wifiServer = new WifiStudioServer({ getOutputDir: () => outputDir });
  await wifiServer.start();

  rtmpStreamer.on('error', (err) => {
    wifiServer.updateState({ stream: { live: false, startedAt: 0 } }, 'system');
    mainWindow?.webContents.send('stream:status', { live: false, error: err.message });
  });
  rtmpStreamer.on('stopped', () => {
    wifiServer.updateState({ stream: { live: false, startedAt: 0 } }, 'system');
    mainWindow?.webContents.send('stream:status', { live: false });
  });

  wifiServer.on('state-changed', (state, source) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('state:changed', state, source);
    }
  });
  wifiServer.on('phone-video-frame', (payload, ts) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('wifi:phone-video', payload, ts);
    }
  });
  wifiServer.on('phone-screen-frame', (payload, ts) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('wifi:phone-screen', payload, ts);
    }
  });
  wifiServer.on('phone-audio-chunk', (payload, ts) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('wifi:phone-audio', payload, ts);
    }
  });
  wifiServer.on('remote-command', (cmd) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('wifi:remote-command', cmd);
    }
  });

  setupIpc();
  createMainWindow();
  createTray();
  registerHotkeys();
  startCursorTracker();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on('will-quit', async () => {
  globalShortcut.unregisterAll();
  rtmpStreamer.stop();
  if (cursorInterval) clearInterval(cursorInterval);
  if (wifiServer) await wifiServer.stop();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
