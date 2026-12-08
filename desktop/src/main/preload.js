const { contextBridge, ipcRenderer } = require('electron');
const path = require('path');
const fs = require('fs');

const devProtocolPath = path.resolve(__dirname, '../../../shared/protocol.js');
const prodProtocolPath = path.resolve(process.resourcesPath || __dirname, 'shared/protocol.js');
const Protocol = require(fs.existsSync(devProtocolPath) ? devProtocolPath : prodProtocolPath);

contextBridge.exposeInMainWorld('FrameLinkProtocol', Protocol);

contextBridge.exposeInMainWorld('frameLinkAPI', {
  // Window controls
  minimize: () => ipcRenderer.invoke('win:minimize'),
  toggleMaximize: () => ipcRenderer.invoke('win:maximize'),
  close: () => ipcRenderer.invoke('win:close'),

  // Capture sources, region picker & displays
  listCaptureSources: () => ipcRenderer.invoke('capture:list-sources'),
  listDisplays: () => ipcRenderer.invoke('capture:list-displays'),
  openRegionPicker: (displayId) => ipcRenderer.invoke('capture:open-region-picker', displayId),
  completeRegionSelection: (region) => ipcRenderer.send('region-picker:confirm', region),
  cancelRegionSelection: () => ipcRenderer.send('region-picker:cancel'),

  // State & Wi-Fi server
  getInitialData: () => ipcRenderer.invoke('app:get-initial-data'),
  updateState: (patch) => ipcRenderer.invoke('state:update', patch),
  getQrPairingInfo: () => ipcRenderer.invoke('wifi:get-qr'),
  setPreferredIp: (ip) => ipcRenderer.invoke('wifi:set-ip', ip),
  sendPhoneCommand: (command, payload) => ipcRenderer.invoke('wifi:phone-command', command, payload),
  sendDesktopPreviewFrame: (uint8Array) => ipcRenderer.send('wifi:desktop-preview', uint8Array),
  sendDesktopAudioChunk: (uint8Array) => ipcRenderer.send('wifi:desktop-audio', uint8Array),

  // Live RTMP Streaming
  startLiveStream: (options) => ipcRenderer.invoke('stream:start', options),
  sendStreamChunk: (arrayBuffer) => ipcRenderer.send('stream:chunk', arrayBuffer),
  stopLiveStream: () => ipcRenderer.invoke('stream:stop'),

  // Projector & Video Conferencing
  openProjector: (displayId) => ipcRenderer.invoke('projector:open', displayId),
  closeProjector: () => ipcRenderer.invoke('projector:close'),
  sendProjectorFrame: (uint8Array) => ipcRenderer.send('projector:frame', uint8Array),
  openConferenceWindow: (roomId) => ipcRenderer.invoke('conference:open', roomId),

  // Recording & Media Library
  chooseOutputFolder: () => ipcRenderer.invoke('media:choose-folder'),
  saveRecording: (arrayBuffer, options) => ipcRenderer.invoke('media:save-recording', arrayBuffer, options),
  saveScreenshot: (dataUrl) => ipcRenderer.invoke('media:save-screenshot', dataUrl),
  listMediaFiles: () => ipcRenderer.invoke('media:list'),
  exportMediaFile: (filePath, options) => ipcRenderer.invoke('media:export', filePath, options),
  revealInFolder: (filePath) => ipcRenderer.invoke('media:reveal', filePath),
  deleteMediaFile: (filePath) => ipcRenderer.invoke('media:delete', filePath),
  openOutputFolder: () => ipcRenderer.invoke('media:open-folder'),

  // Events from Main -> Renderer
  onStateChanged: (cb) => {
    const handler = (_, state, source) => cb(state, source);
    ipcRenderer.on('state:changed', handler);
    return () => ipcRenderer.removeListener('state:changed', handler);
  },
  onPhoneVideoFrame: (cb) => {
    const handler = (_, buffer, ts) => cb(buffer, ts);
    ipcRenderer.on('wifi:phone-video', handler);
    return () => ipcRenderer.removeListener('wifi:phone-video', handler);
  },
  onPhoneScreenFrame: (cb) => {
    const handler = (_, buffer, ts) => cb(buffer, ts);
    ipcRenderer.on('wifi:phone-screen', handler);
    return () => ipcRenderer.removeListener('wifi:phone-screen', handler);
  },
  onPhoneAudioChunk: (cb) => {
    const handler = (_, buffer, ts) => cb(buffer, ts);
    ipcRenderer.on('wifi:phone-audio', handler);
    return () => ipcRenderer.removeListener('wifi:phone-audio', handler);
  },
  onRemoteCommand: (cb) => {
    const handler = (_, cmd) => cb(cmd);
    ipcRenderer.on('wifi:remote-command', handler);
    return () => ipcRenderer.removeListener('wifi:remote-command', handler);
  },
  onCursorTick: (cb) => {
    const handler = (_, point) => cb(point);
    ipcRenderer.on('capture:cursor-tick', handler);
    return () => ipcRenderer.removeListener('capture:cursor-tick', handler);
  },
  onRegionSelected: (cb) => {
    const handler = (_, region) => cb(region);
    ipcRenderer.on('capture:region-selected', handler);
    return () => ipcRenderer.removeListener('capture:region-selected', handler);
  },
  onProjectorFrame: (cb) => {
    const handler = (_, uint8) => cb(uint8);
    ipcRenderer.on('projector:render-frame', handler);
    return () => ipcRenderer.removeListener('projector:render-frame', handler);
  },
  onStreamStatus: (cb) => {
    const handler = (_, info) => cb(info);
    ipcRenderer.on('stream:status', handler);
    return () => ipcRenderer.removeListener('stream:status', handler);
  }
});
