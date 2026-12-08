const { execFile, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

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

/**
 * Transcodes or remuxes a captured recording buffer/file into the desired target format:
 * mp4 (H.264 + AAC faststart), mkv, webm (VP9 + Opus), or gif (optimized palette).
 */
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
      // webm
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

module.exports = {
  findFfmpegBinary,
  checkFfmpegAvailable,
  exportRecording
};
