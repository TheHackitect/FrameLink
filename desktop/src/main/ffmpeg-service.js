const { execFile, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const EventEmitter = require('events');

function findFfmpegBinary() {
  const candidates = [
    process.env.FFMPEG_PATH,
    path.resolve(process.resourcesPath || '', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'),
    path.resolve(__dirname, '../../assets/bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'),
    'ffmpeg'
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate === 'ffmpeg') return candidate;
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'ffmpeg';
}

function checkFfmpegAvailable() {
  const bin = findFfmpegBinary();
  return new Promise((resolve) => {
    execFile(bin, ['-version'], { timeout: 4000 }, (err, stdout) => {
      if (err) {
        resolve({ available: false, path: bin, version: null });
        return;
      }
      const firstLine = (stdout || '').split('\n')[0] || 'ffmpeg';
      resolve({ available: true, path: bin, version: firstLine.trim() });
    });
  });
}

function exportRecording({
  inputPath,
  outputPath,
  format = 'mp4',
  fps = 30,
  videoBitrateMbps = 12,
  width = null,
  height = null,
  trimStartSec = null,
  trimEndSec = null,
  onProgress = null
}) {
  const bin = findFfmpegBinary();
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(inputPath)) {
      return reject(new Error(`Input recording not found: ${inputPath}`));
    }

    const args = ['-y'];
    if (typeof trimStartSec === 'number' && trimStartSec > 0) {
      args.push('-ss', String(trimStartSec));
    }
    if (typeof trimEndSec === 'number' && trimEndSec > 0) {
      args.push('-to', String(trimEndSec));
    }
    args.push('-i', inputPath);

    const scaleFilter =
      width && height
        ? `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`
        : null;

    if (format === 'gif') {
      const gifFps = Math.min(fps, 20);
      const vf = [
        scaleFilter || 'scale=960:-1:flags=lanczos',
        `fps=${gifFps}`,
        'split[s0][s1];[s0]palettegen=max_colors=128[p];[s1][p]paletteuse=dither=bayer'
      ].join(',');
      args.push('-vf', vf, outputPath);
    } else if (format === 'mp4') {
      if (scaleFilter) args.push('-vf', scaleFilter);
      args.push(
        '-c:v', 'libx264',
        '-preset', 'veryfast',
        '-pix_fmt', 'yuv420p',
        '-b:v', `${Math.round(videoBitrateMbps * 1000)}k`,
        '-maxrate', `${Math.round(videoBitrateMbps * 1250)}k`,
        '-bufsize', `${Math.round(videoBitrateMbps * 2000)}k`,
        '-c:a', 'aac',
        '-b:a', '192k',
        '-movflags', '+faststart',
        outputPath
      );
    } else if (format === 'mkv') {
      if (scaleFilter) args.push('-vf', scaleFilter);
      args.push(
        '-c:v', 'libx264',
        '-preset', 'veryfast',
        '-c:a', 'aac',
        '-b:a', '192k',
        outputPath
      );
    } else {
      if (scaleFilter) args.push('-vf', scaleFilter);
      args.push(
        '-c:v', 'libvpx-vp9',
        '-deadline', 'realtime',
        '-cpu-used', '6',
        '-b:v', `${Math.round(videoBitrateMbps * 1000)}k`,
        '-c:a', 'libopus',
        '-b:a', '160k',
        outputPath
      );
    }

    const proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderr += text;
      if (onProgress) onProgress(text);
    });
    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code === 0 && fs.existsSync(outputPath)) {
        resolve({ outputPath, sizeBytes: fs.statSync(outputPath).size });
      } else {
        reject(new Error(`FFmpeg exited with code ${code}: ${stderr.slice(-500)}`));
      }
    });
  });
}

/**
 * Streams live MediaRecorder chunks to any RTMP ingest server (YouTube, Twitch, Facebook, Custom).
 */
class LiveRtmpStreamer extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.active = false;
  }

  start({ rtmpUrl, streamKey, bitrateMbps = 6, fps = 30 }) {
    this.stop();
    const base = String(rtmpUrl || '').replace(/\/+$/, '');
    const key = String(streamKey || '').replace(/^\/+/, '');
    const target = key ? `${base}/${key}` : base;
    if (!/^rtmps?:\/\//i.test(target)) {
      throw new Error('RTMP URL must start with rtmp:// or rtmps://');
    }

    const bin = findFfmpegBinary();
    const kbps = Math.round(bitrateMbps * 1000);
    const args = [
      '-re',
      '-i', 'pipe:0',
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-tune', 'zerolatency',
      '-pix_fmt', 'yuv420p',
      '-g', String(Math.max(30, fps * 2)),
      '-b:v', `${kbps}k`,
      '-maxrate', `${kbps}k`,
      '-bufsize', `${kbps * 2}k`,
      '-c:a', 'aac',
      '-b:a', '128k',
      '-ar', '44100',
      '-f', 'flv',
      target
    ];

    this.proc = spawn(bin, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    this.active = true;

    this.proc.stderr.on('data', (d) => {
      this.emit('log', d.toString('utf8'));
    });
    this.proc.on('error', (err) => {
      this.active = false;
      this.emit('error', err);
    });
    this.proc.on('close', (code) => {
      this.active = false;
      this.emit('stopped', code);
    });
  }

  writeChunk(buffer) {
    if (!this.active || !this.proc || !this.proc.stdin || this.proc.stdin.destroyed) return;
    try {
      this.proc.stdin.write(Buffer.from(buffer));
    } catch (_) {}
  }

  stop() {
    this.active = false;
    if (this.proc) {
      try { this.proc.stdin.end(); } catch (_) {}
      try { this.proc.kill('SIGTERM'); } catch (_) {}
      this.proc = null;
    }
  }
}

module.exports = {
  findFfmpegBinary,
  checkFfmpegAvailable,
  exportRecording,
  LiveRtmpStreamer
};
