const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const assert = require('assert');
const { WebSocket } = require('../desktop/node_modules/ws');

const targetBin = process.env.PACKAGED_BIN || require(path.resolve(__dirname, '../desktop/node_modules/electron'));
const args = process.env.PACKAGED_BIN
  ? ['--no-sandbox', '--disable-gpu', '--remote-debugging-port=9229']
  : ['.', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=9229'];

const child = spawn(targetBin, args, {
  cwd: path.resolve(__dirname, '../desktop'),
  stdio: ['ignore', 'pipe', 'pipe']
});

let logs = '';
child.stdout.on('data', (d) => (logs += d.toString()));
child.stderr.on('data', (d) => (logs += d.toString()));

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      })
      .on('error', reject);
  });
}

async function waitForHealth(attempts = 20) {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await httpGet('http://127.0.0.1:47891/health');
      if (res.status === 200) return JSON.parse(res.body);
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('Timed out waiting for /health\n' + logs);
}

async function verifyRendererViaCdp() {
  const listRes = await httpGet('http://127.0.0.1:9229/json');
  const targets = JSON.parse(listRes.body);
  const page = targets.find((t) => t.type === 'page' && t.url.includes('index.html'));
  assert(page && page.webSocketDebuggerUrl, 'Could not find index.html page target in CDP');

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  let nextId = 1;
  const exceptions = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString('utf8'));
    if (msg.method === 'Runtime.exceptionThrown') {
      exceptions.push(JSON.stringify(msg.params.exceptionDetails));
    }
  });

  function cdpCall(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const handler = (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.id === id) {
          ws.off('message', handler);
          if (msg.error) reject(new Error(msg.error.message));
          else resolve(msg.result);
        }
      };
      ws.on('message', handler);
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  await cdpCall('Runtime.enable');

  // Wait up to 5s for QR image & Wi-Fi tag to populate
  let uiCheck = null;
  for (let i = 0; i < 20; i++) {
    const evalRes = await cdpCall('Runtime.evaluate', {
      expression: `(() => {
        const qr = document.getElementById('qrImg')?.src || '';
        const tag = document.getElementById('wifiAddrTag')?.textContent || '';
        return {
          hasApi: typeof window.frameLinkAPI === 'object',
          hasProto: typeof window.FrameLinkProtocol === 'object',
          hasQr: qr.startsWith('data:image/png;base64,'),
          tag
        };
      })()`,
      returnByValue: true
    });
    uiCheck = evalRes.result.value;
    if (uiCheck && uiCheck.hasApi && uiCheck.hasProto && uiCheck.hasQr && !uiCheck.tag.includes('Loading')) {
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  assert(uiCheck.hasApi, 'window.frameLinkAPI missing in Renderer (preload failed!)');
  assert(uiCheck.hasProto, 'window.FrameLinkProtocol missing in Renderer!');
  assert(uiCheck.hasQr, 'QR code image did not render in #qrImg!');
  assert(!uiCheck.tag.includes('Loading'), 'Wi-Fi IP tag stuck at Loading IP...');

  // Verify UI interactivity: switch to Overlays tab and toggle logo
  const interactionRes = await cdpCall('Runtime.evaluate', {
    expression: `(() => {
      const overlayTabBtn = document.querySelector('#inspectorTabs button[data-tab="overlays"]');
      overlayTabBtn.click();
      const tabActive = document.getElementById('tab-overlays').classList.contains('active');
      const logoChk = document.getElementById('logoEnabled');
      const before = logoChk.checked;
      logoChk.click();
      const after = logoChk.checked;
      return { tabActive, toggled: before !== after };
    })()`,
    returnByValue: true
  });

  const inter = interactionRes.result.value;
  assert(inter.tabActive, 'Clicking Overlays tab did not activate #tab-overlays');
  assert(inter.toggled, 'Clicking #logoEnabled checkbox did not toggle');
  assert.strictEqual(exceptions.length, 0, 'Renderer threw uncaught exceptions: ' + exceptions.join('; '));

  ws.close();
  return uiCheck;
}

(async () => {
  try {
    const health = await waitForHealth();
    console.log('HEALTH_OK:', health.ip, health.port);
    const ui = await verifyRendererViaCdp();
    console.log('RENDERER_CDP_OK:', JSON.stringify(ui));
    child.kill('SIGTERM');
    process.exit(0);
  } catch (err) {
    console.error('SMOKE_TEST_FAILED:', err);
    child.kill('SIGKILL');
    process.exit(1);
  }
})();
