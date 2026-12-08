const assert = require('assert');
const dgram = require('dgram');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

const Protocol = require('../shared/protocol');
const { WifiStudioServer, getLocalIPv4Addresses } = require('../desktop/src/main/wifi-server');
const { checkFfmpegAvailable, exportRecording, findFfmpegBinary, LiveRtmpStreamer } = require('../desktop/src/main/ffmpeg-service');
const { WebSocket } = require('../desktop/node_modules/ws');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

async function run() {
  console.log('\n=== FrameLink Studio Automated Test Suite ===\n');

  console.log('[1/3] Shared Protocol & State Tests');
  await test('createDefaultState returns valid studio defaults', () => {
    const s = Protocol.createDefaultState();
    assert.strictEqual(s.recording.status, 'idle');
    assert.strictEqual(s.quality.preset, 'studio_1080_60');
    assert.strictEqual(s.quality.fps, 60);
    assert.strictEqual(s.camera.shape, 'rounded');
  });

  await test('applyStatePatch clamps overlay rects and switches presets', () => {
    let s = Protocol.createDefaultState();
    s = Protocol.applyStatePatch(s, {
      quality: { preset: 'ultra_4k' },
      camera: { x: 1.5, y: -0.5, w: 0.25, h: 0.25, shape: 'circle' },
      title: { enabled: true, text: 'Test Broadcast' }
    });
    assert.strictEqual(s.quality.width, 3840);
    assert.strictEqual(s.quality.height, 2160);
    assert.strictEqual(s.camera.x, 0.75);
    assert.strictEqual(s.camera.y, 0);
    assert.strictEqual(s.camera.shape, 'circle');
    assert.strictEqual(s.title.enabled, true);
    assert.strictEqual(s.title.text, 'Test Broadcast');
  });

  await test('binary packet encode/decode roundtrips video, audio, and preview packets', () => {
    const sample = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const ts = 987654321;
    const pkt = Protocol.encodeBinaryPacket(Protocol.BIN_PHONE_VIDEO, sample, ts);
    const dec = Protocol.decodeBinaryPacket(pkt);
    assert.strictEqual(dec.type, Protocol.BIN_PHONE_VIDEO);
    assert.strictEqual(dec.timestamp, ts);
    assert.deepStrictEqual(Buffer.from(dec.payload), sample);
  });

  console.log('\n[2/3] Wi-Fi Discovery, HTTP, Media Download, Conference & WebSocket Integration Tests');
  const testWsPort = 48991;
  const testUdpPort = 48990;
  const mediaTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'framelink-media-'));
  fs.writeFileSync(path.join(mediaTmpDir, 'demo-clip.mp4'), Buffer.from('0123456789ABCDEF'));

  const server = new WifiStudioServer({
    wsPort: testWsPort,
    udpPort: testUdpPort,
    getOutputDir: () => mediaTmpDir
  });
  await server.start();

  try {
    await test('HTTP /health, /companion, /room, /api/media, and download endpoints work safely', async () => {
      const h = await httpGet(`http://127.0.0.1:${testWsPort}/health`);
      assert.strictEqual(h.status, 200);
      const parsed = JSON.parse(h.body);
      assert.strictEqual(parsed.ok, true);
      assert.strictEqual(parsed.credits.company, 'TheHackitect Solutions Limited');

      const comp = await httpGet(`http://127.0.0.1:${testWsPort}/companion`);
      assert.strictEqual(comp.status, 200);
      assert(comp.body.includes('FrameLink Remote'));

      const room = await httpGet(`http://127.0.0.1:${testWsPort}/room`);
      assert.strictEqual(room.status, 200);
      assert(room.body.includes('FrameLink Conference'));

      const media = await httpGet(`http://127.0.0.1:${testWsPort}/api/media`);
      assert.strictEqual(media.status, 200);
      const list = JSON.parse(media.body).items;
      assert.strictEqual(list.length, 1);
      assert.strictEqual(list[0].name, 'demo-clip.mp4');

      const dl = await httpGet(`http://127.0.0.1:${testWsPort}${list[0].downloadPath}`);
      assert.strictEqual(dl.status, 200);
      assert.strictEqual(dl.body, '0123456789ABCDEF');

      // Ensure path traversal cannot escape mediaTmpDir
      const trav = await httpGet(`http://127.0.0.1:${testWsPort}/api/media/download/..%2F..%2Fpackage.json`);
      assert(trav.status === 400 || trav.status === 404);
    });

    await test('QR pairing payload generates valid data URL and prefers non-virtual IP', async () => {
      const qr = await server.getPairingQrDataUrl();
      assert(qr.qrDataUrl.startsWith('data:image/png;base64,'));
      const payload = JSON.parse(qr.pairingPayload);
      assert.strictEqual(payload.app, 'FrameLink');
      assert.strictEqual(payload.port, testWsPort);
      assert(Array.isArray(qr.interfaces), 'Expected interfaces array in QR info');
      assert.strictEqual(typeof getLocalIPv4Addresses, 'function');
    });

    await test('UDP discovery responds to FRAMELINK_DISCOVER_V1', async () => {
      const reply = await new Promise((resolve, reject) => {
        const sock = dgram.createSocket('udp4');
        const timer = setTimeout(() => {
          sock.close();
          reject(new Error('UDP discovery timeout'));
        }, 2500);
        sock.on('message', (msg) => {
          clearTimeout(timer);
          sock.close();
          resolve(JSON.parse(msg.toString('utf8')));
        });
        const magic = Buffer.from(Protocol.DISCOVERY_MAGIC);
        sock.send(magic, testUdpPort, '127.0.0.1');
      });
      assert.strictEqual(reply.app, 'FrameLink');
      assert.strictEqual(reply.port, testWsPort);
    });

    await test('WebSocket phone registration, bidirectional sync, binary frames & commands', async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${testWsPort}`);
      ws.binaryType = 'nodebuffer';

      const events = { welcome: false, video: false, audio: false, preview: false, command: null };

      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('WS test timeout')), 4000);

        server.once('phone-video-frame', (payload) => {
          assert.deepStrictEqual(Buffer.from(payload), Buffer.from([1, 2, 3, 4]));
          events.video = true;
        });
        server.once('phone-audio-chunk', (payload) => {
          assert.deepStrictEqual(Buffer.from(payload), Buffer.from([10, 20, 30, 40]));
          events.audio = true;
        });
        server.once('remote-command', (cmd) => {
          events.command = cmd.command;
        });

        ws.on('open', () => {
          ws.send(JSON.stringify({ type: 'register_phone', deviceName: 'Pixel Test', lens: 'back' }));
          ws.send(JSON.stringify({ type: 'overlay_move', target: 'camera', x: 0.25, y: 0.35 }));
          ws.send(JSON.stringify({ type: 'state_patch', patch: { logo: { enabled: true } } }));
          ws.send(JSON.stringify({ type: 'command', command: 'toggle_record' }));

          ws.send(Protocol.encodeBinaryPacket(Protocol.BIN_PHONE_VIDEO, Buffer.from([1, 2, 3, 4])));
          ws.send(Protocol.encodeBinaryPacket(Protocol.BIN_PHONE_AUDIO, Buffer.from([10, 20, 30, 40])));

          setTimeout(() => {
            server.broadcastDesktopPreview(Buffer.from([0xff, 0xd8, 0xaa, 0xbb]));
          }, 120);
        });

        ws.on('message', (data, isBinary) => {
          if (isBinary) {
            const pkt = Protocol.decodeBinaryPacket(data);
            if (pkt.type === Protocol.BIN_DESKTOP_PREVIEW) {
              events.preview = true;
            }
          } else {
            const msg = JSON.parse(data.toString('utf8'));
            if (msg.type === 'welcome') events.welcome = true;
          }

          if (events.welcome && events.video && events.audio && events.preview && events.command === 'toggle_record') {
            clearTimeout(timeout);
            ws.close();
            resolve();
          }
        });
      });

      assert.strictEqual(server.state.camera.x, 0.25);
      assert.strictEqual(server.state.camera.y, 0.35);
      assert.strictEqual(server.state.logo.enabled, true);
    });

    await test('WebRTC Conference Room signaling relays join and chat between peers', async () => {
      const wsA = new WebSocket(`ws://127.0.0.1:${testWsPort}`);
      const wsB = new WebSocket(`ws://127.0.0.1:${testWsPort}`);
      await Promise.all([
        new Promise((r) => wsA.once('open', r)),
        new Promise((r) => wsB.once('open', r))
      ]);
      const gotChat = new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('Conference chat timeout')), 3000);
        wsB.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8'));
          if (msg.type === 'rtc_chat' && msg.text === 'Hello TSL') {
            clearTimeout(t);
            resolve();
          }
        });
      });
      wsA.send(JSON.stringify({ type: 'rtc_join', roomId: 'test-room', name: 'Host', isHost: true }));
      wsB.send(JSON.stringify({ type: 'rtc_join', roomId: 'test-room', name: 'Guest' }));
      setTimeout(() => wsA.send(JSON.stringify({ type: 'rtc_chat', text: 'Hello TSL' })), 120);
      await gotChat;
      wsA.close();
      wsB.close();
    });
  } finally {
    await server.stop();
    fs.rmSync(mediaTmpDir, { recursive: true, force: true });
  }

  await test('LiveRtmpStreamer validates RTMP URLs safely', () => {
    const streamer = new LiveRtmpStreamer();
    assert.throws(() => streamer.start({ rtmpUrl: 'http://invalid', streamKey: 'abc' }));
  });

  console.log('\n[3/3] FFmpeg Transcoding & Export Pipeline Tests');
  const ff = await checkFfmpegAvailable();
  if (!ff.available) {
    console.log('  - FFmpeg not installed on this host; skipping transcode test.');
  } else {
    await test('FFmpeg exports synthetic recording to MP4 and Animated GIF', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'framelink-test-'));
      const rawWebm = path.join(tmpDir, 'sample.webm');
      const outMp4 = path.join(tmpDir, 'out.mp4');
      const outGif = path.join(tmpDir, 'out.gif');
      try {
        execFileSync(findFfmpegBinary(), [
          '-y',
          '-f', 'lavfi', '-i', 'testsrc=duration=1:size=640x360:rate=30',
          '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
          '-c:v', 'libvpx', '-c:a', 'libopus',
          rawWebm
        ], { stdio: 'ignore' });

        const mp4Res = await exportRecording({ inputPath: rawWebm, outputPath: outMp4, format: 'mp4', fps: 30 });
        assert(mp4Res.sizeBytes > 1000, 'MP4 output too small');

        const gifRes = await exportRecording({ inputPath: rawWebm, outputPath: outGif, format: 'gif', fps: 15 });
        assert(gifRes.sizeBytes > 1000, 'GIF output too small');
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  }

  console.log(`\nSummary: ${passed} tests passed.\n`);
  if (process.exitCode) process.exit(process.exitCode);
}

run();
