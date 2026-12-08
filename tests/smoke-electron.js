const { spawn } = require('child_process');
const http = require('http');
const path = require('path');

const electronPath = require(path.resolve(__dirname, '../desktop/node_modules/electron'));
const child = spawn(electronPath, ['.', '--no-sandbox', '--disable-gpu'], {
  cwd: path.resolve(__dirname, '../desktop'),
  stdio: ['ignore', 'pipe', 'pipe']
});

let logs = '';
child.stdout.on('data', (d) => (logs += d.toString()));
child.stderr.on('data', (d) => (logs += d.toString()));

function checkHealth(attempt = 0) {
  http
    .get('http://127.0.0.1:47891/health', (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        console.log('ELECTRON_HEALTH:', res.statusCode, body);
        child.kill('SIGTERM');
        process.exit(res.statusCode === 200 ? 0 : 1);
      });
    })
    .on('error', (err) => {
      if (attempt < 10) {
        setTimeout(() => checkHealth(attempt + 1), 800);
        return;
      }
      console.error('ELECTRON_ERR:', err.message, '\nLogs:\n', logs);
      child.kill('SIGKILL');
      process.exit(1);
    });
}

setTimeout(() => checkHealth(0), 2500);
