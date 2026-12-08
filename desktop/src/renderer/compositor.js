class StudioCompositor {
  constructor(previewCanvas, getState) {
    this.previewCanvas = previewCanvas;
    this.previewCtx = previewCanvas.getContext('2d', { alpha: false });
    this.getState = getState;

    // Clean offscreen canvas captured by MediaRecorder & Live Stream (no editor handles/guides)
    this.recordCanvas = document.createElement('canvas');
    this.recordCanvas.width = 1920;
    this.recordCanvas.height = 1080;
    this.recordCtx = this.recordCanvas.getContext('2d', { alpha: false });

    // Offscreen canvas for chroma key pixel processing
    this.chromaCanvas = document.createElement('canvas');
    this.chromaCanvas.width = 480;
    this.chromaCanvas.height = 270;
    this.chromaCtx = this.chromaCanvas.getContext('2d', { willReadFrequently: true });

    // Offscreen canvas for desktop-to-phone thumbnail & projector streaming
    this.thumbCanvas = document.createElement('canvas');
    this.thumbCanvas.width = 640;
    this.thumbCanvas.height = 360;
    this.thumbCtx = this.thumbCanvas.getContext('2d', { alpha: false });

    this.projCanvas = document.createElement('canvas');
    this.projCanvas.width = 1280;
    this.projCanvas.height = 720;
    this.projCtx = this.projCanvas.getContext('2d', { alpha: false });

    this.screenVideo = null;
    this.localCamVideo = null;
    this.phoneCamImage = null;
    this.phoneScreenImage = null;
    this.logoImage = null;
    this.defaultLogoImage = this._createDefaultBadge();

    this.activeOverlay = 'camera';
    this.showHandles = true;
    this.snapLines = { x: null, y: null };

    this.cursorNorm = { x: 0.5, y: 0.5, visible: false };
    this.ripples = [];
    this.annotations = [];
    this.inProgressAnnotation = null;

    this.rafId = null;
    this.lastFrameTs = 0;
    this.frameCount = 0;
    this.measuredFps = 0;
    this.fpsWindowStart = performance.now();
    this.onPreviewFrame = null;
    this.onProjectorFrame = null;
    this.lastThumbSent = 0;
    this.lastProjSent = 0;
  }

  _createDefaultBadge() {
    const img = new Image();
    img.src = '../../assets/tsl-logo.png';
    return img;
  }

  setOutputDimensions(w, h) {
    if (this.recordCanvas.width !== w || this.recordCanvas.height !== h) {
      this.recordCanvas.width = w;
      this.recordCanvas.height = h;
    }
    const aspect = w / h;
    const prevW = 1280;
    const prevH = Math.round(prevW / aspect);
    if (this.previewCanvas.width !== prevW || this.previewCanvas.height !== prevH) {
      this.previewCanvas.width = prevW;
      this.previewCanvas.height = prevH;
    }
  }

  setScreenVideo(videoEl) {
    this.screenVideo = videoEl;
  }

  setLocalCamVideo(videoEl) {
    this.localCamVideo = videoEl;
  }

  async pushPhoneFrame(buffer) {
    try {
      const blob = new Blob([buffer], { type: 'image/jpeg' });
      const bmp = await createImageBitmap(blob);
      if (this.phoneCamImage && typeof this.phoneCamImage.close === 'function') {
        this.phoneCamImage.close();
      }
      this.phoneCamImage = bmp;
    } catch (_) {}
  }

  async pushPhoneScreenFrame(buffer) {
    try {
      const blob = new Blob([buffer], { type: 'image/jpeg' });
      const bmp = await createImageBitmap(blob);
      if (this.phoneScreenImage && typeof this.phoneScreenImage.close === 'function') {
        this.phoneScreenImage.close();
      }
      this.phoneScreenImage = bmp;
    } catch (_) {}
  }

  setLogoDataUrl(dataUrl) {
    if (!dataUrl) {
      this.logoImage = null;
      return;
    }
    const img = new Image();
    img.onload = () => {
      this.logoImage = img;
    };
    img.src = dataUrl;
  }

  updateCursor(xNorm, yNorm) {
    this.cursorNorm = { x: xNorm, y: yNorm, visible: true };
  }

  addClickRipple(xNorm, yNorm) {
    this.ripples.push({ x: xNorm, y: yNorm, start: performance.now() });
  }

  hitTestOverlay(nx, ny) {
    const s = this.getState();
    const order = ['title', 'logo', 'camera'];
    for (const key of order) {
      const o = s[key];
      if (!o || !o.enabled) continue;
      const handleSize = 0.03;
      if (
        nx >= o.x + o.w - handleSize &&
        nx <= o.x + o.w + handleSize &&
        ny >= o.y + o.h - handleSize &&
        ny <= o.y + o.h + handleSize
      ) {
        return { key, mode: 'resize' };
      }
      if (nx >= o.x && nx <= o.x + o.w && ny >= o.y && ny <= o.y + o.h) {
        return { key, mode: 'move' };
      }
    }
    return null;
  }

  start() {
    if (this.rafId) return;
    const tick = (now) => {
      this.rafId = requestAnimationFrame(tick);
      const state = this.getState();
      const targetFps = state.quality?.fps || 60;
      const minInterval = 1000 / targetFps;
      if (now - this.lastFrameTs < minInterval * 0.85) return;
      this.lastFrameTs = now;

      this.setOutputDimensions(state.quality.width || 1920, state.quality.height || 1080);
      this._renderRecordFrame(state, now);
      this._renderPreviewFrame(state);

      this.frameCount++;
      if (now - this.fpsWindowStart >= 1000) {
        this.measuredFps = this.frameCount;
        this.frameCount = 0;
        this.fpsWindowStart = now;
      }

      if (this.onPreviewFrame && state.phone?.connected && now - this.lastThumbSent > 75) {
        this.lastThumbSent = now;
        this.thumbCtx.drawImage(this.recordCanvas, 0, 0, this.thumbCanvas.width, this.thumbCanvas.height);
        this.thumbCanvas.toBlob(
          (blob) => {
            if (blob && this.onPreviewFrame) {
              blob.arrayBuffer().then((ab) => this.onPreviewFrame(new Uint8Array(ab)));
            }
          },
          'image/jpeg',
          0.62
        );
      }

      if (this.onProjectorFrame && state.projector?.active && now - this.lastProjSent > 32) {
        this.lastProjSent = now;
        this.projCtx.drawImage(this.recordCanvas, 0, 0, this.projCanvas.width, this.projCanvas.height);
        this.projCanvas.toBlob(
          (blob) => {
            if (blob && this.onProjectorFrame) {
              blob.arrayBuffer().then((ab) => this.onProjectorFrame(new Uint8Array(ab)));
            }
          },
          'image/jpeg',
          0.78
        );
      }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  stop() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  captureRecordStream(fps) {
    return this.recordCanvas.captureStream(fps || 30);
  }

  _renderRecordFrame(state, now) {
    const ctx = this.recordCtx;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    const W = this.recordCanvas.width;
    const H = this.recordCanvas.height;

    ctx.fillStyle = '#070a10';
    ctx.fillRect(0, 0, W, H);

    if (state.recording.captureMode === 'camera_only') {
      const grad = ctx.createLinearGradient(0, 0, W, H);
      grad.addColorStop(0, '#09111e');
      grad.addColorStop(0.5, '#0f1c2e');
      grad.addColorStop(1, '#07141f');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, W, H);
    } else if (state.recording.captureMode === 'phone_screen') {
      if (this.phoneScreenImage) {
        const sw = this.phoneScreenImage.width;
        const sh = this.phoneScreenImage.height;
        const scale = Math.min(W / sw, H / sh);
        const dw = sw * scale;
        const dh = sh * scale;
        ctx.drawImage(this.phoneScreenImage, (W - dw) / 2, (H - dh) / 2, dw, dh);
      } else {
        this._drawMessageStage(ctx, W, H, 'Tap "Cast Screen" on FrameLink Mobile to cast your phone screen');
      }
    } else if (this.screenVideo && this.screenVideo.readyState >= 2) {
      const vw = this.screenVideo.videoWidth || W;
      const vh = this.screenVideo.videoHeight || H;
      if (state.recording.captureMode === 'region' && state.recording.region) {
        const r = state.recording.region;
        const sx = Math.max(0, Math.floor(r.x * vw));
        const sy = Math.max(0, Math.floor(r.y * vh));
        const sw = Math.max(16, Math.floor(r.w * vw));
        const sh = Math.max(16, Math.floor(r.h * vh));
        ctx.drawImage(this.screenVideo, sx, sy, sw, sh, 0, 0, W, H);
      } else {
        const scale = Math.min(W / vw, H / vh);
        const dw = vw * scale;
        const dh = vh * scale;
        ctx.drawImage(this.screenVideo, (W - dw) / 2, (H - dh) / 2, dw, dh);
      }
    } else {
      this._drawMessageStage(ctx, W, H, 'Select a Display, Window, Region, or Phone Screen on the left');
    }

    // Cursor Halo & Click Ripples
    if (state.cursor?.highlightEnabled && this.cursorNorm.visible) {
      const cx = this.cursorNorm.x * W;
      const cy = this.cursorNorm.y * H;
      const radius = (state.cursor.highlightRadius || 22) * (W / 1280);
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.fillStyle = this._hexWithAlpha(state.cursor.highlightColor || '#00E5FF', 0.24);
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = this._hexWithAlpha(state.cursor.highlightColor || '#00E5FF', 0.85);
      ctx.stroke();
      ctx.restore();
    }

    if (state.cursor?.clickRipple && this.ripples.length > 0) {
      this.ripples = this.ripples.filter((rp) => now - rp.start < 550);
      for (const rp of this.ripples) {
        const progress = (now - rp.start) / 550;
        const r = (14 + progress * 44) * (W / 1280);
        ctx.save();
        ctx.beginPath();
        ctx.arc(rp.x * W, rp.y * H, r, 0, Math.PI * 2);
        ctx.lineWidth = 3 * (1 - progress);
        ctx.strokeStyle = this._hexWithAlpha(state.cursor.highlightColor || '#00E5FF', 1 - progress);
        ctx.stroke();
        ctx.restore();
      }
    }

    this._drawAnnotations(ctx, W, H);

    if (state.camera?.enabled) {
      this._drawCameraOverlay(ctx, W, H, state.camera);
    }

    if (state.logo?.enabled) {
      this._drawLogoOverlay(ctx, W, H, state.logo);
    }

    if (state.title?.enabled) {
      this._drawTitleOverlay(ctx, W, H, state.title);
    }
  }

  _drawMessageStage(ctx, W, H, message) {
    ctx.save();
    ctx.fillStyle = '#0b1019';
    ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = 'rgba(255,255,255,0.04)';
    ctx.lineWidth = 1;
    const step = 64;
    for (let x = 0; x < W; x += step) {
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
    }
    for (let y = 0; y < H; y += step) {
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
    }
    ctx.fillStyle = '#8B98B0';
    ctx.font = `600 ${Math.round(W * 0.02)}px Segoe UI, sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText(message, W / 2, H / 2);
    ctx.restore();
  }

  _drawCameraOverlay(ctx, W, H, cam) {
    const x = cam.x * W;
    const y = cam.y * H;
    let w = cam.w * W;
    let h = cam.h * H;

    if (cam.shape === 'circle') {
      const size = Math.min(w, h);
      w = size; h = size;
    } else if (cam.shape === 'portrait') {
      w = h * (9 / 16);
    }

    const activeSrc =
      cam.source === 'local'
        ? this.localCamVideo && this.localCamVideo.readyState >= 2
          ? this.localCamVideo
          : null
        : this.phoneCamImage;

    ctx.save();
    ctx.globalAlpha = cam.opacity ?? 1;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    if (cam.shadow) {
      ctx.shadowColor = 'rgba(0, 0, 0, 0.58)';
      ctx.shadowBlur = 24;
      ctx.shadowOffsetY = 8;
    }

    ctx.beginPath();
    if (cam.shape === 'circle') {
      ctx.arc(x + w / 2, y + h / 2, w / 2, 0, Math.PI * 2);
    } else if (cam.shape === 'rounded' || cam.shape === 'portrait') {
      const r = Math.min(24 * (W / 1280), w * 0.14);
      ctx.roundRect(x, y, w, h, r);
    } else {
      ctx.rect(x, y, w, h);
    }

    ctx.fillStyle = '#0b111c';
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;

    ctx.save();
    ctx.clip();

    if (activeSrc) {
      let drawSource = activeSrc;
      if (cam.chromaKeyEnabled) {
        drawSource = this._processChromaKey(activeSrc, cam.chromaKeyColor, cam.chromaKeyTolerance);
      }

      const sw = drawSource.videoWidth || drawSource.width || 640;
      const sh = drawSource.videoHeight || drawSource.height || 360;
      const zoom = cam.zoom || 1;
      // Use 'contain' by default (for non-circle) so portrait/landscape camera feeds never over-zoom or look pixelated!
      const useCover = cam.fitMode === 'cover' || cam.shape === 'circle';
      const fitScale = (useCover ? Math.max(w / sw, h / sh) : Math.min(w / sw, h / sh)) * zoom;
      const dw = sw * fitScale;
      const dh = sh * fitScale;
      const dx = x + (w - dw) / 2;
      const dy = y + (h - dh) / 2;

      if (cam.mirror) {
        ctx.translate(x + w, y);
        ctx.scale(-1, 1);
        ctx.drawImage(drawSource, w - (dx - x) - dw, dy - y, dw, dh);
      } else {
        ctx.drawImage(drawSource, dx, dy, dw, dh);
      }
    } else {
      ctx.fillStyle = '#111a2b';
      ctx.fillRect(x, y, w, h);
      ctx.fillStyle = '#00E5FF';
      ctx.font = `700 ${Math.max(12, Math.round(w * 0.08))}px Segoe UI, sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillText(cam.source === 'phone' ? 'PHONE WI-FI CAM' : 'WEBCAM', x + w / 2, y + h / 2);
      ctx.fillStyle = '#8B98B0';
      ctx.font = `500 ${Math.max(10, Math.round(w * 0.055))}px Segoe UI, sans-serif`;
      ctx.fillText('Waiting for video stream...', x + w / 2, y + h / 2 + Math.max(16, w * 0.09));
    }
    ctx.restore();

    if ((cam.borderWidth || 0) > 0) {
      ctx.lineWidth = cam.borderWidth * (W / 1280);
      ctx.strokeStyle = cam.borderColor || '#00E5FF';
      ctx.stroke();
    }
    ctx.restore();
  }

  _processChromaKey(source, hexColor, tolerance) {
    const cw = 480;
    const ch = 270;
    this.chromaCtx.clearRect(0, 0, cw, ch);
    this.chromaCtx.drawImage(source, 0, 0, cw, ch);
    const frame = this.chromaCtx.getImageData(0, 0, cw, ch);
    const data = frame.data;
    const target = this._hexToRgb(hexColor || '#00FF00');
    const maxDist = (tolerance || 0.28) * 441.67;

    for (let i = 0; i < data.length; i += 4) {
      const dr = data[i] - target.r;
      const dg = data[i + 1] - target.g;
      const db = data[i + 2] - target.b;
      const dist = Math.sqrt(dr * dr + dg * dg + db * db);
      if (dist < maxDist) {
        data[i + 3] = 0;
      } else if (dist < maxDist * 1.25) {
        data[i + 3] = Math.round(((dist - maxDist) / (maxDist * 0.25)) * 255);
      }
    }
    this.chromaCtx.putImageData(frame, 0, 0);
    return this.chromaCanvas;
  }

  _drawLogoOverlay(ctx, W, H, logo) {
    const img = this.logoImage || this.defaultLogoImage;
    if (!img || !img.complete || !img.naturalWidth) return;
    const x = logo.x * W;
    const y = logo.y * H;
    const w = logo.w * W;
    const aspect = img.naturalHeight / img.naturalWidth;
    const h = w * aspect;

    ctx.save();
    ctx.globalAlpha = logo.opacity ?? 0.92;
    ctx.translate(x + w / 2, y + h / 2);
    if (logo.rotation) ctx.rotate((logo.rotation * Math.PI) / 180);
    ctx.drawImage(img, -w / 2, -h / 2, w, h);
    ctx.restore();
  }

  _drawTitleOverlay(ctx, W, H, title) {
    const x = title.x * W;
    const y = title.y * H;
    const w = title.w * W;
    const h = title.h * H;
    const scale = W / 1280;
    const fontPx = (title.fontSize || 24) * scale;
    const subPx = Math.max(11 * scale, fontPx * 0.56);

    ctx.save();
    ctx.beginPath();
    if (title.template === 'glass_pill') {
      ctx.roundRect(x, y, w, h, h / 2);
      ctx.fillStyle = `rgba(11, 16, 26, ${title.bgOpacity ?? 0.78})`;
      ctx.fill();
      ctx.lineWidth = 2 * scale;
      ctx.strokeStyle = title.accentColor || '#00E5FF';
      ctx.stroke();
    } else if (title.template === 'broadcast_bar') {
      ctx.roundRect(x, y, w, h, 8 * scale);
      ctx.fillStyle = `rgba(12, 17, 28, ${title.bgOpacity ?? 0.85})`;
      ctx.fill();
      ctx.fillStyle = title.accentColor || '#00E5FF';
      ctx.fillRect(x, y, 7 * scale, h);
    } else if (title.template === 'neon_badge') {
      ctx.roundRect(x, y, w, h, 12 * scale);
      ctx.shadowColor = title.accentColor || '#00E5FF';
      ctx.shadowBlur = 18 * scale;
      ctx.fillStyle = `rgba(8, 12, 20, ${title.bgOpacity ?? 0.82})`;
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.lineWidth = 2 * scale;
      ctx.strokeStyle = title.accentColor || '#00E5FF';
      ctx.stroke();
    }

    const padX = title.template === 'glass_pill' ? h * 0.36 : 20 * scale;
    ctx.fillStyle = title.textColor || '#FFFFFF';
    ctx.font = `800 ${fontPx}px Segoe UI, sans-serif`;
    ctx.textBaseline = 'middle';
    const hasSub = Boolean(title.subtitle && title.subtitle.trim());
    ctx.fillText(title.text || '', x + padX, hasSub ? y + h * 0.37 : y + h * 0.5, w - padX * 1.5);

    if (hasSub) {
      ctx.fillStyle = title.accentColor || '#00E5FF';
      ctx.font = `600 ${subPx}px Segoe UI, sans-serif`;
      ctx.fillText(title.subtitle, x + padX, y + h * 0.71, w - padX * 1.5);
    }
    ctx.restore();
  }

  _drawAnnotations(ctx, W, H) {
    const all = this.inProgressAnnotation
      ? [...this.annotations, this.inProgressAnnotation]
      : this.annotations;
    for (const ann of all) {
      ctx.save();
      ctx.strokeStyle = ann.color || '#00E5FF';
      ctx.fillStyle = ann.color || '#00E5FF';
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.lineWidth = (ann.tool === 'highlight' ? 16 : 4) * (W / 1280);
      if (ann.tool === 'highlight') ctx.globalAlpha = 0.38;

      if (ann.tool === 'pen' || ann.tool === 'highlight') {
        if (ann.points.length > 1) {
          ctx.beginPath();
          ctx.moveTo(ann.points[0].x * W, ann.points[0].y * H);
          for (let i = 1; i < ann.points.length; i++) {
            ctx.lineTo(ann.points[i].x * W, ann.points[i].y * H);
          }
          ctx.stroke();
        }
      } else if (ann.tool === 'rect') {
        const x = ann.x1 * W;
        const y = ann.y1 * H;
        ctx.strokeRect(x, y, (ann.x2 - ann.x1) * W, (ann.y2 - ann.y1) * H);
      } else if (ann.tool === 'arrow') {
        const x1 = ann.x1 * W, y1 = ann.y1 * H;
        const x2 = ann.x2 * W, y2 = ann.y2 * H;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
        const angle = Math.atan2(y2 - y1, x2 - x1);
        const head = 16 * (W / 1280);
        ctx.beginPath();
        ctx.moveTo(x2, y2);
        ctx.lineTo(x2 - head * Math.cos(angle - Math.PI / 6), y2 - head * Math.sin(angle - Math.PI / 6));
        ctx.lineTo(x2 - head * Math.cos(angle + Math.PI / 6), y2 - head * Math.sin(angle + Math.PI / 6));
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }
  }

  _renderPreviewFrame(state) {
    const pCtx = this.previewCtx;
    const PW = this.previewCanvas.width;
    const PH = this.previewCanvas.height;
    pCtx.drawImage(this.recordCanvas, 0, 0, PW, PH);

    if (!this.showHandles) return;

    pCtx.save();
    pCtx.strokeStyle = 'rgba(0, 229, 255, 0.65)';
    pCtx.lineWidth = 1;
    pCtx.setLineDash([5, 5]);
    if (this.snapLines.x !== null) {
      const gx = this.snapLines.x * PW;
      pCtx.beginPath(); pCtx.moveTo(gx, 0); pCtx.lineTo(gx, PH); pCtx.stroke();
    }
    if (this.snapLines.y !== null) {
      const gy = this.snapLines.y * PH;
      pCtx.beginPath(); pCtx.moveTo(0, gy); pCtx.lineTo(PW, gy); pCtx.stroke();
    }
    pCtx.restore();

    const key = this.activeOverlay;
    if (key && state[key]?.enabled) {
      const o = state[key];
      const rx = o.x * PW;
      const ry = o.y * PH;
      const rw = o.w * PW;
      const rh = o.h * PH;
      pCtx.save();
      pCtx.strokeStyle = '#00E5FF';
      pCtx.lineWidth = 1.5;
      pCtx.setLineDash([6, 4]);
      pCtx.strokeRect(rx, ry, rw, rh);
      pCtx.setLineDash([]);
      pCtx.fillStyle = '#00E5FF';
      pCtx.fillRect(rx + rw - 7, ry + rh - 7, 14, 14);
      pCtx.restore();
    }
  }

  _hexToRgb(hex) {
    const clean = hex.replace('#', '');
    const num = parseInt(clean.length === 3 ? clean.replace(/(.)/g, '$1$1') : clean, 16) || 0;
    return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255 };
  }

  _hexWithAlpha(hex, alpha) {
    const { r, g, b } = this._hexToRgb(hex);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
}
