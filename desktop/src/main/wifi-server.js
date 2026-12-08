const http = require('http');
const dgram = require('dgram');
const os = require('os');
const path = require('path');
const fs = require('fs');
const EventEmitter = require('events');
const { WebSocketServer, WebSocket } = require('ws');
const QRCode = require('qrcode');

let Protocol;
try {
  Protocol = require(path.resolve(__dirname, '../../../shared/protocol.js'));
} catch (_) {
  Protocol = require(path.resolve(process.resourcesPath || __dirname, 'shared/protocol.js'));
}

function getLocalIPv4Addresses() {
  const nets = os.networkInterfaces();
  const candidates = [];
  const virtualRe = /vethernet|virtualbox|vbox|vmware|wsl|hyper-v|docker|tailscale|zerotier|hamachi|loopback|tap|tun/i;
  const wifiRe = /wi-fi|wifi|wlan|wireless/i;
  const wiredRe = /ethernet|eth|en0|en1/i;

  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      const familyV4 = net.family === 'IPv4' || net.family === 4;
      if (familyV4 && !net.internal) {
        let score = 0;
        if (
          net.address.startsWith('192.168.') ||
          net.address.startsWith('10.') ||
          /^172\.(1[6-9]|2\d|3[0-1])\./.test(net.address)
        ) {
          score += 30;
        }
        if (wifiRe.test(name)) score += 60;
        else if (wiredRe.test(name)) score += 40;

        if (
          virtualRe.test(name) ||
          net.address.startsWith('192.168.56.') ||
          net.address.startsWith('169.254.')
        ) {
          score -= 120;
        }
        candidates.push({ iface: name, address: net.address, score });
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

const MIME_MAP = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.gif': 'image/gif',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg'
};

class WifiStudioServer extends EventEmitter {
  constructor(options = {}) {
    super();
    this.wsPort = options.wsPort ?? Protocol.WS_SERVER_PORT;
    this.udpPort = options.udpPort ?? Protocol.UDP_DISCOVERY_PORT;
    this.hostName = options.hostName || os.hostname();
    this.state = options.initialState || Protocol.createDefaultState();
    this.getOutputDir = options.getOutputDir || (() => path.join(os.homedir(), 'Videos', 'FrameLink'));
    this.companionHtmlPath =
      options.companionHtmlPath || path.resolve(__dirname, '../renderer/companion.html');
    this.conferenceHtmlPath =
      options.conferenceHtmlPath || path.resolve(__dirname, '../renderer/conference.html');

    this.httpServer = null;
    this.wss = null;
    this.udpSocket = null;
    this.clients = new Set();
    this.phoneClients = new Set();
    this.roomPeers = new Map(); // peerId -> { ws, name, roomId, isHost, micOn, camOn }
    this.started = false;
    this.lastPreviewBroadcast = 0;
    this.preferredIp = null;
  }

  setPreferredIp(ip) {
    this.preferredIp = ip || null;
  }

  getConnectionInfo() {
    const addrs = getLocalIPv4Addresses();
    const chosen =
      (this.preferredIp && addrs.find((a) => a.address === this.preferredIp)) || addrs[0];
    const primaryIp = chosen ? chosen.address : '127.0.0.1';
    const actualPort = this.httpServer ? this.httpServer.address().port : this.wsPort;
    const roomId = this.state?.conference?.roomId || 'tsl-studio';
    return {
      hostName: this.hostName,
      ip: primaryIp,
      interfaces: addrs,
      allIps: addrs.map((a) => a.address),
      port: actualPort,
      wsUrl: `ws://${primaryIp}:${actualPort}`,
      companionUrl: `http://${primaryIp}:${actualPort}/companion`,
      conferenceUrl: `http://${primaryIp}:${actualPort}/room?id=${encodeURIComponent(roomId)}`,
      pairingPayload: JSON.stringify({
        app: 'FrameLink',
        v: 2,
        host: this.hostName,
        ip: primaryIp,
        ips: addrs.map((a) => a.address),
        port: actualPort,
        roomId
      })
    };
  }

  async getPairingQrDataUrl() {
    const info = this.getConnectionInfo();
    const qrDataUrl = await QRCode.toDataURL(info.pairingPayload, {
      margin: 2,
      width: 240,
      color: { dark: '#0B0E14', light: '#FFFFFF' }
    });
    return { ...info, qrDataUrl };
  }

  updateState(patch, source = 'desktop') {
    this.state = Protocol.applyStatePatch(this.state, patch);
    this.broadcastJson({ type: 'state_sync', source, state: this.state }, null);
    this.emit('state-changed', this.state, source);
    return this.state;
  }

  notifyMediaUpdated() {
    this.broadcastJson({ type: 'media_updated', items: this._listMediaItems() });
  }

  broadcastJson(obj, excludeWs = null) {
    const msg = JSON.stringify(obj);
    for (const client of this.clients) {
      if (client !== excludeWs && client.readyState === WebSocket.OPEN) {
        client.send(msg);
      }
    }
  }

  broadcastDesktopPreview(jpegBuffer) {
    if (!this.state.phone.previewStreamEnabled || this.phoneClients.size === 0) return;
    const now = Date.now();
    if (now - this.lastPreviewBroadcast < 65) return;
    this.lastPreviewBroadcast = now;

    const packet = Protocol.encodeBinaryPacket(Protocol.BIN_DESKTOP_PREVIEW, jpegBuffer, now);
    for (const client of this.phoneClients) {
      if (client.readyState === WebSocket.OPEN && client.bufferedAmount < 512 * 1024) {
        client.send(packet, { binary: true });
      }
    }
  }

  broadcastDesktopAudio(pcmBuffer) {
    if (!this.state.phone.desktopAudioToPhone || this.phoneClients.size === 0) return;
    const packet = Protocol.encodeBinaryPacket(Protocol.BIN_DESKTOP_AUDIO, pcmBuffer, Date.now());
    for (const client of this.phoneClients) {
      if (client.readyState === WebSocket.OPEN && client.bufferedAmount < 256 * 1024) {
        client.send(packet, { binary: true });
      }
    }
  }

  _listMediaItems() {
    const dir = this.getOutputDir();
    if (!dir || !fs.existsSync(dir)) return [];
    const allowed = new Set(Object.keys(MIME_MAP));
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && allowed.has(path.extname(e.name).toLowerCase()))
      .map((e) => {
        const fullPath = path.join(dir, e.name);
        const stat = fs.statSync(fullPath);
        const ext = path.extname(e.name).toLowerCase().slice(1);
        return {
          name: e.name,
          ext,
          kind: ['png', 'jpg', 'jpeg'].includes(ext) ? 'image' : 'video',
          sizeBytes: stat.size,
          createdAt: stat.mtimeMs,
          downloadPath: `/api/media/download/${encodeURIComponent(e.name)}`
        };
      })
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  _serveMediaDownload(req, res, rawName, forceDownload) {
    const safeName = path.basename(decodeURIComponent(rawName || ''));
    if (!safeName || safeName.includes('..')) {
      res.writeHead(400);
      res.end('Invalid filename');
      return;
    }
    const dir = path.resolve(this.getOutputDir());
    const target = path.resolve(dir, safeName);
    if (!target.startsWith(dir + path.sep) || !fs.existsSync(target)) {
      res.writeHead(404);
      res.end('File not found');
      return;
    }

    const stat = fs.statSync(target);
    const ext = path.extname(safeName).toLowerCase();
    const contentType = MIME_MAP[ext] || 'application/octet-stream';
    const headers = {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*'
    };
    if (forceDownload) {
      headers['Content-Disposition'] = `attachment; filename="${safeName.replace(/"/g, '')}"`;
    }

    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
        if (start >= stat.size || start > end) {
          res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
          res.end();
          return;
        }
        res.writeHead(206, {
          ...headers,
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Length': end - start + 1
        });
        fs.createReadStream(target, { start, end }).pipe(res);
        return;
      }
    }

    res.writeHead(200, { ...headers, 'Content-Length': stat.size });
    fs.createReadStream(target).pipe(res);
  }

  async start() {
    if (this.started) return this.getConnectionInfo();

    this.httpServer = http.createServer((req, res) => {
      const urlObj = new URL(req.url, 'http://localhost');
      const pathname = urlObj.pathname;

      if (pathname === '/health' || pathname === '/info') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(
          JSON.stringify({
            ok: true,
            credits: Protocol.DEVELOPER_CREDITS,
            ...this.getConnectionInfo()
          })
        );
        return;
      }

      if (pathname === '/api/media') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(JSON.stringify({ items: this._listMediaItems() }));
        return;
      }

      if (pathname.startsWith('/api/media/download/')) {
        const fname = pathname.slice('/api/media/download/'.length);
        const dl = urlObj.searchParams.get('dl') !== '0';
        this._serveMediaDownload(req, res, fname, dl);
        return;
      }

      if (pathname === '/shared/protocol.js') {
        try {
          const protoPath = path.resolve(__dirname, '../../../shared/protocol.js');
          const fallbackPath = path.resolve(process.resourcesPath || __dirname, 'shared/protocol.js');
          const content = fs.existsSync(protoPath)
            ? fs.readFileSync(protoPath, 'utf8')
            : fs.readFileSync(fallbackPath, 'utf8');
          res.writeHead(200, { 'Content-Type': 'application/javascript' });
          res.end(content);
        } catch (_) {
          res.writeHead(404);
          res.end('// protocol not found');
        }
        return;
      }

      if (pathname === '/assets/tsl-logo.png') {
        const devLogo = path.resolve(__dirname, '../../assets/tsl-logo.png');
        if (fs.existsSync(devLogo)) {
          res.writeHead(200, { 'Content-Type': 'image/png' });
          fs.createReadStream(devLogo).pipe(res);
          return;
        }
      }

      if (pathname === '/room' || pathname.startsWith('/room/')) {
        if (fs.existsSync(this.conferenceHtmlPath)) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(fs.readFileSync(this.conferenceHtmlPath, 'utf8'));
          return;
        }
      }

      if (pathname === '/' || pathname.startsWith('/companion')) {
        if (fs.existsSync(this.companionHtmlPath)) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(fs.readFileSync(this.companionHtmlPath, 'utf8'));
        } else {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('FrameLink Studio Wi-Fi Server Running');
        }
        return;
      }

      res.writeHead(404);
      res.end('Not Found');
    });

    await new Promise((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(this.wsPort, '0.0.0.0', () => {
        this.httpServer.removeListener('error', reject);
        resolve();
      });
    });

    this.wss = new WebSocketServer({ server: this.httpServer, maxPayload: 12 * 1024 * 1024 });
    this.wss.on('connection', (ws, req) => this._handleWsConnection(ws, req));

    await this._startUdpDiscovery();
    this.started = true;
    return this.getConnectionInfo();
  }

  async _startUdpDiscovery() {
    if (this.udpPort === 0) return;
    this.udpSocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    this.udpSocket.on('message', (msg, rinfo) => {
      const text = msg.toString('utf8').trim();
      if (text === Protocol.DISCOVERY_MAGIC) {
        const info = this.getConnectionInfo();
        const reply = Buffer.from(
          JSON.stringify({
            app: 'FrameLink',
            v: 2,
            host: info.hostName,
            ip: info.ip,
            ips: info.allIps,
            port: info.port,
            recordingStatus: this.state.recording.status
          })
        );
        this.udpSocket.send(reply, rinfo.port, rinfo.address);
      }
    });

    this.udpSocket.on('error', (err) => {
      this.emit('warning', `UDP discovery error: ${err.message}`);
    });

    await new Promise((resolve) => {
      this.udpSocket.bind(this.udpPort, '0.0.0.0', () => {
        try {
          this.udpSocket.setBroadcast(true);
        } catch (_) {}
        resolve();
      });
    });
  }

  _handleWsConnection(ws, req) {
    this.clients.add(ws);
    const clientIp = req.socket?.remoteAddress || 'unknown';
    let isPhone = false;
    let joinedPeerId = null;

    ws.send(
      JSON.stringify({
        type: 'welcome',
        hostName: this.hostName,
        credits: Protocol.DEVELOPER_CREDITS,
        state: this.state
      })
    );

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        try {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
          const packet = Protocol.decodeBinaryPacket(buf);
          if (packet.type === Protocol.BIN_PHONE_VIDEO) {
            this.emit('phone-video-frame', packet.payload, packet.timestamp);
          } else if (packet.type === Protocol.BIN_PHONE_AUDIO) {
            this.emit('phone-audio-chunk', packet.payload, packet.timestamp);
          } else if (packet.type === Protocol.BIN_PHONE_SCREEN) {
            this.emit('phone-screen-frame', packet.payload, packet.timestamp);
          }
        } catch (err) {
          this.emit('warning', `Malformed binary frame: ${err.message}`);
        }
        return;
      }

      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch (_) {
        return;
      }

      switch (msg.type) {
        case 'register_phone': {
          isPhone = true;
          this.phoneClients.add(ws);
          this.updateState(
            {
              phone: {
                connected: true,
                deviceName: String(msg.deviceName || `Phone (${clientIp})`).slice(0, 60),
                lens: msg.lens || 'front',
                resolution: msg.resolution || '720p',
                targetFps: msg.targetFps || 30,
                battery: typeof msg.battery === 'number' ? msg.battery : null
              }
            },
            'phone'
          );
          this.emit('phone-connected', { deviceName: this.state.phone.deviceName, ip: clientIp });
          break;
        }

        case 'phone_telemetry': {
          this.updateState(
            {
              phone: {
                battery: typeof msg.battery === 'number' ? msg.battery : this.state.phone.battery,
                lens: msg.lens || this.state.phone.lens,
                resolution: msg.resolution || this.state.phone.resolution,
                targetFps: msg.targetFps || this.state.phone.targetFps,
                torch: msg.torch !== undefined ? Boolean(msg.torch) : this.state.phone.torch,
                screenCasting:
                  msg.screenCasting !== undefined ? Boolean(msg.screenCasting) : this.state.phone.screenCasting,
                latencyMs: typeof msg.latencyMs === 'number' ? msg.latencyMs : this.state.phone.latencyMs
              }
            },
            'phone'
          );
          break;
        }

        case 'ping': {
          ws.send(JSON.stringify({ type: 'pong', ts: msg.ts, serverTs: Date.now() }));
          break;
        }

        case 'state_patch': {
          if (msg.patch && typeof msg.patch === 'object') {
            this.state = Protocol.applyStatePatch(this.state, msg.patch);
            this.broadcastJson({ type: 'state_sync', source: 'phone', state: this.state }, ws);
            this.emit('state-changed', this.state, 'phone');
          }
          break;
        }

        case 'overlay_move': {
          const target = msg.target === 'logo' || msg.target === 'title' ? msg.target : 'camera';
          const patch = { [target]: { x: msg.x, y: msg.y } };
          if (msg.w !== undefined) patch[target].w = msg.w;
          if (msg.h !== undefined) patch[target].h = msg.h;
          this.state = Protocol.applyStatePatch(this.state, patch);
          this.broadcastJson({ type: 'state_sync', source: 'phone', state: this.state }, ws);
          this.emit('state-changed', this.state, 'phone');
          break;
        }

        case 'command': {
          this.emit('remote-command', {
            command: msg.command,
            payload: msg.payload || {},
            source: 'phone'
          });
          break;
        }

        // --- Video Conference WebRTC Signaling ---
        case 'rtc_join': {
          const roomId = String(msg.roomId || 'tsl-studio').slice(0, 48);
          const peerId = String(msg.peerId || `peer-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
          joinedPeerId = peerId;
          const peerInfo = {
            ws,
            peerId,
            roomId,
            name: String(msg.name || 'Guest').slice(0, 40),
            isHost: Boolean(msg.isHost),
            micOn: msg.micOn !== false,
            camOn: msg.camOn !== false,
            handRaised: false
          };
          this.roomPeers.set(peerId, peerInfo);

          const peersInRoom = this._getRoomPeersList(roomId);
          ws.send(JSON.stringify({ type: 'rtc_joined', peerId, roomId, peers: peersInRoom }));
          this._broadcastRoom(roomId, { type: 'rtc_peer_joined', peer: this._publicPeer(peerInfo) }, peerId);
          this.updateState({ conference: { active: true, roomId, participantCount: peersInRoom.length } }, 'system');
          break;
        }

        case 'rtc_signal': {
          const targetPeer = this.roomPeers.get(msg.to);
          if (targetPeer && targetPeer.ws.readyState === WebSocket.OPEN) {
            targetPeer.ws.send(
              JSON.stringify({
                type: 'rtc_signal',
                from: joinedPeerId,
                signal: msg.signal
              })
            );
          }
          break;
        }

        case 'rtc_chat': {
          const sender = this.roomPeers.get(joinedPeerId);
          if (sender) {
            this._broadcastRoom(sender.roomId, {
              type: 'rtc_chat',
              from: joinedPeerId,
              name: sender.name,
              text: String(msg.text || '').slice(0, 500),
              ts: Date.now()
            });
          }
          break;
        }

        case 'rtc_media_state': {
          const peer = this.roomPeers.get(joinedPeerId);
          if (peer) {
            if (msg.micOn !== undefined) peer.micOn = Boolean(msg.micOn);
            if (msg.camOn !== undefined) peer.camOn = Boolean(msg.camOn);
            if (msg.handRaised !== undefined) peer.handRaised = Boolean(msg.handRaised);
            this._broadcastRoom(peer.roomId, { type: 'rtc_peer_updated', peer: this._publicPeer(peer) });
          }
          break;
        }

        case 'rtc_host_action': {
          const actor = this.roomPeers.get(joinedPeerId);
          if (actor && actor.isHost) {
            if (msg.action === 'mute_all') {
              this._broadcastRoom(actor.roomId, { type: 'rtc_force_mute' }, joinedPeerId);
            } else if (msg.action === 'kick' && msg.targetId) {
              const target = this.roomPeers.get(msg.targetId);
              if (target && target.ws.readyState === WebSocket.OPEN) {
                target.ws.send(JSON.stringify({ type: 'rtc_kicked' }));
                target.ws.close();
              }
            }
          }
          break;
        }

        default:
          break;
      }
    });

    ws.on('close', () => {
      this.clients.delete(ws);
      if (joinedPeerId && this.roomPeers.has(joinedPeerId)) {
        const left = this.roomPeers.get(joinedPeerId);
        this.roomPeers.delete(joinedPeerId);
        this._broadcastRoom(left.roomId, { type: 'rtc_peer_left', peerId: joinedPeerId });
        const remaining = this._getRoomPeersList(left.roomId);
        this.updateState(
          { conference: { active: remaining.length > 0, participantCount: remaining.length } },
          'system'
        );
      }
      if (isPhone) {
        this.phoneClients.delete(ws);
        if (this.phoneClients.size === 0) {
          this.updateState(
            { phone: { connected: false, deviceName: '', latencyMs: 0, screenCasting: false } },
            'system'
          );
          this.emit('phone-disconnected');
        }
      }
    });
  }

  _publicPeer(p) {
    return {
      peerId: p.peerId,
      name: p.name,
      isHost: p.isHost,
      micOn: p.micOn,
      camOn: p.camOn,
      handRaised: p.handRaised
    };
  }

  _getRoomPeersList(roomId) {
    const out = [];
    for (const p of this.roomPeers.values()) {
      if (p.roomId === roomId) out.push(this._publicPeer(p));
    }
    return out;
  }

  _broadcastRoom(roomId, payload, excludePeerId = null) {
    const raw = JSON.stringify(payload);
    for (const p of this.roomPeers.values()) {
      if (p.roomId === roomId && p.peerId !== excludePeerId && p.ws.readyState === WebSocket.OPEN) {
        p.ws.send(raw);
      }
    }
  }

  sendPhoneCommand(command, payload = {}) {
    const msg = JSON.stringify({ type: 'phone_command', command, payload });
    for (const client of this.phoneClients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(msg);
      }
    }
  }

  async stop() {
    this.started = false;
    for (const ws of this.clients) {
      try {
        ws.terminate();
      } catch (_) {}
    }
    this.clients.clear();
    this.phoneClients.clear();
    this.roomPeers.clear();

    if (this.wss) {
      await new Promise((resolve) => this.wss.close(() => resolve()));
      this.wss = null;
    }
    if (this.httpServer) {
      await new Promise((resolve) => this.httpServer.close(() => resolve()));
      this.httpServer = null;
    }
    if (this.udpSocket) {
      await new Promise((resolve) => this.udpSocket.close(() => resolve()));
      this.udpSocket = null;
    }
  }
}

module.exports = {
  WifiStudioServer,
  getLocalIPv4Addresses
};
