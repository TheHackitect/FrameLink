const http = require('http');
const dgram = require('dgram');
const os = require('os');
const path = require('path');
const fs = require('fs');
const EventEmitter = require('events');
const { WebSocketServer, WebSocket } = require('ws');
const QRCode = require('qrcode');

// Load shared protocol from either repo path or packaged resources path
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
        if (net.address.startsWith('192.168.') || net.address.startsWith('10.') || /^172\.(1[6-9]|2\d|3[0-1])\./.test(net.address)) {
          score += 30;
        }
        if (wifiRe.test(name)) score += 60;
        else if (wiredRe.test(name)) score += 40;

        // Strongly deprioritize virtual adapters (e.g., VirtualBox 192.168.56.x, WSL, Hyper-V)
        if (virtualRe.test(name) || net.address.startsWith('192.168.56.') || net.address.startsWith('169.254.')) {
          score -= 120;
        }
        candidates.push({ iface: name, address: net.address, score });
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

class WifiStudioServer extends EventEmitter {
  constructor(options = {}) {
    super();
    this.wsPort = options.wsPort ?? Protocol.WS_SERVER_PORT;
    this.udpPort = options.udpPort ?? Protocol.UDP_DISCOVERY_PORT;
    this.hostName = options.hostName || os.hostname();
    this.state = options.initialState || Protocol.createDefaultState();
    this.companionHtmlPath =
      options.companionHtmlPath || path.resolve(__dirname, '../renderer/companion.html');

    this.httpServer = null;
    this.wss = null;
    this.udpSocket = null;
    this.clients = new Set();
    this.phoneClients = new Set();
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
    return {
      hostName: this.hostName,
      ip: primaryIp,
      interfaces: addrs,
      allIps: addrs.map((a) => a.address),
      port: actualPort,
      wsUrl: `ws://${primaryIp}:${actualPort}`,
      companionUrl: `http://${primaryIp}:${actualPort}/companion`,
      pairingPayload: JSON.stringify({
        app: 'FrameLink',
        v: 1,
        host: this.hostName,
        ip: primaryIp,
        ips: addrs.map((a) => a.address),
        port: actualPort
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
    this.broadcastJson(
      {
        type: 'state_sync',
        source,
        state: this.state
      },
      null
    );
    this.emit('state-changed', this.state, source);
    return this.state;
  }

  setStateDirect(nextState) {
    this.state = nextState;
    this.broadcastJson({ type: 'state_sync', source: 'desktop', state: this.state });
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
    // Cap desktop-to-phone preview at ~12 FPS to preserve Wi-Fi bandwidth for incoming camera video
    if (now - this.lastPreviewBroadcast < 80) return;
    this.lastPreviewBroadcast = now;

    const packet = Protocol.encodeBinaryPacket(
      Protocol.BIN_DESKTOP_PREVIEW,
      jpegBuffer,
      now
    );
    for (const client of this.phoneClients) {
      if (client.readyState === WebSocket.OPEN && client.bufferedAmount < 512 * 1024) {
        client.send(packet, { binary: true });
      }
    }
  }

  async start() {
    if (this.started) return this.getConnectionInfo();

    this.httpServer = http.createServer((req, res) => {
      if (req.url === '/health' || req.url === '/info') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(JSON.stringify({ ok: true, ...this.getConnectionInfo() }));
        return;
      }

      if (req.url === '/shared/protocol.js') {
        try {
          const protoPath = path.resolve(__dirname, '../../../shared/protocol.js');
          const fallbackPath = path.resolve(process.resourcesPath || __dirname, 'shared/protocol.js');
          const content = fs.existsSync(protoPath)
            ? fs.readFileSync(protoPath, 'utf8')
            : fs.readFileSync(fallbackPath, 'utf8');
          res.writeHead(200, { 'Content-Type': 'application/javascript' });
          res.end(content);
        } catch (err) {
          res.writeHead(404);
          res.end('// protocol not found');
        }
        return;
      }

      if (req.url === '/' || req.url.startsWith('/companion')) {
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

    this.wss = new WebSocketServer({ server: this.httpServer, maxPayload: 8 * 1024 * 1024 });
    this.wss.on('connection', (ws, req) => this._handleWsConnection(ws, req));

    await this._startUdpDiscovery();
    this.started = true;
    return this.getConnectionInfo();
  }

  async _startUdpDiscovery() {
    if (this.udpPort === 0) return; // Allow disabling UDP in specific tests if needed
    this.udpSocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    this.udpSocket.on('message', (msg, rinfo) => {
      const text = msg.toString('utf8').trim();
      if (text === Protocol.DISCOVERY_MAGIC) {
        const info = this.getConnectionInfo();
        const reply = Buffer.from(
          JSON.stringify({
            app: 'FrameLink',
            v: 1,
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

    ws.send(
      JSON.stringify({
        type: 'welcome',
        hostName: this.hostName,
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

        default:
          break;
      }
    });

    ws.on('close', () => {
      this.clients.delete(ws);
      if (isPhone) {
        this.phoneClients.delete(ws);
        if (this.phoneClients.size === 0) {
          this.updateState(
            { phone: { connected: false, deviceName: '', latencyMs: 0 } },
            'system'
          );
          this.emit('phone-disconnected');
        }
      }
    });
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
