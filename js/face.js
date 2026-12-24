/**
 * LOOI 60fps Expressive Face Renderer
 * Glowing cyan/blue animated eyes matching the dark glossy landscape iPhone mockup.
 * Supports: neutral, happy, curious, excited, sleepy, sassy, surprised,
 *           thinking, love, listening, edge_alert.
 */

const VALID_EMOTIONS = new Set([
  "neutral",
  "happy",
  "curious",
  "excited",
  "sleepy",
  "sassy",
  "surprised",
  "thinking",
  "love",
  "listening",
  "edge_alert",
]);

function lerp(a, b, t) {
  return a + (b - a) * t;
}

export class LooiFace {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.emotion = "neutral";
    this.prevEmotion = "neutral";
    this.revertTimer = null;

    this.speaking = false;
    this.audioLevel = 0;

    // Gaze in [-1, 1]
    this.targetGazeX = 0;
    this.targetGazeY = 0;
    this.gazeX = 0;
    this.gazeY = 0;

    // Blinking
    this.blinkProgress = 0; // 0 = open, 1 = closed
    this.nextBlinkAt = performance.now() + 2600;
    this.blinkPhase = 0;

    // Subtle animated parameters
    this.scaleL = 1;
    this.scaleR = 1;
    this.squashY = 1;

    this.rafId = null;
    this._resize = this._resize.bind(this);
    this._tick = this._tick.bind(this);

    window.addEventListener("resize", this._resize);
    this._resize();
    this.start();
  }

  _resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = this.canvas.clientWidth || window.innerWidth;
    const h = this.canvas.clientHeight || window.innerHeight;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.w = w;
    this.h = h;
    this.dpr = dpr;
  }

  start() {
    if (!this.rafId) this.rafId = requestAnimationFrame(this._tick);
  }

  stop() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  setEmotion(name, durationMs = 0) {
    const emo = VALID_EMOTIONS.has(name) ? name : "neutral";
    if (this.revertTimer) {
      clearTimeout(this.revertTimer);
      this.revertTimer = null;
    }
    this.emotion = emo;
    if (durationMs > 0) {
      this.revertTimer = setTimeout(() => {
        if (this.emotion === emo) this.emotion = "neutral";
        this.revertTimer = null;
      }, durationMs);
    }
  }

  setGaze(x, y) {
    this.targetGazeX = Math.max(-1, Math.min(1, x));
    this.targetGazeY = Math.max(-1, Math.min(1, y));
  }

  setSpeaking(isSpeaking) {
    this.speaking = !!isSpeaking;
  }

  setAudioLevel(level) {
    this.audioLevel = Math.max(0, Math.min(1, level));
  }

  _tick(now) {
    this.rafId = requestAnimationFrame(this._tick);
    const ctx = this.ctx;
    const w = this.w;
    const h = this.h;
    if (!w || !h) return;

    ctx.save();
    ctx.scale(this.dpr, this.dpr);
    ctx.clearRect(0, 0, w, h);

    // Smooth gaze
    const idleDriftX = Math.sin(now * 0.00055) * 0.16;
    const idleDriftY = Math.cos(now * 0.00043) * 0.08;
    const gx = this.emotion === "neutral" || this.emotion === "curious" ? this.targetGazeX + idleDriftX : this.targetGazeX * 0.5;
    const gy = this.emotion === "neutral" || this.emotion === "curious" ? this.targetGazeY + idleDriftY : this.targetGazeY * 0.5;
    this.gazeX = lerp(this.gazeX, gx, 0.08);
    this.gazeY = lerp(this.gazeY, gy, 0.08);

    // Blink scheduler (skip during edge_alert / sleepy / happy arches)
    const canBlink = !["edge_alert", "sleepy", "happy", "love"].includes(this.emotion);
    if (canBlink && now >= this.nextBlinkAt && this.blinkPhase === 0) {
      this.blinkPhase = 1;
    }
    if (this.blinkPhase === 1) {
      this.blinkProgress += 0.24;
      if (this.blinkProgress >= 1) {
        this.blinkProgress = 1;
        this.blinkPhase = 2;
      }
    } else if (this.blinkPhase === 2) {
      this.blinkProgress -= 0.18;
      if (this.blinkProgress <= 0) {
        this.blinkProgress = 0;
        this.blinkPhase = 0;
        this.nextBlinkAt = now + 2400 + Math.random() * 3400;
      }
    } else {
      this.blinkProgress = lerp(this.blinkProgress, 0, 0.2);
    }

    // Edge alert amber screen vignette
    if (this.emotion === "edge_alert") {
      const pulse = 0.5 + 0.5 * Math.sin(now * 0.015);
      const grad = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.2, w / 2, h / 2, Math.max(w, h) * 0.65);
      grad.addColorStop(0, "rgba(255,165,30,0)");
      grad.addColorStop(1, `rgba(255,145,20,${0.28 + pulse * 0.2})`);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);
    }

    // Base geometry proportional to viewport
    const minDim = Math.min(w, h);
    const eyeW = Math.min(minDim * 0.34, 155);
    const eyeH = Math.min(minDim * 0.42, 188);
    const gap = Math.min(w * 0.16, 118);

    const breathe = Math.sin(now * 0.0022) * 3.5;
    const speakBounce = this.speaking ? Math.sin(now * 0.022) * 5.5 : 0;
    const centerX = w / 2 + this.gazeX * (minDim * 0.065);
    const centerY = h * 0.49 + this.gazeY * (minDim * 0.04) + breathe + speakBounce;

    const leftX = centerX - (eyeW * 0.5 + gap * 0.5);
    const rightX = centerX + (eyeW * 0.5 + gap * 0.5);

    switch (this.emotion) {
      case "happy":
        this._drawHappyArch(ctx, leftX, centerY, eyeW * 1.12, eyeH * 0.58, now);
        this._drawHappyArch(ctx, rightX, centerY, eyeW * 1.12, eyeH * 0.58, now);
        break;
      case "love":
        this._drawHeartEye(ctx, leftX, centerY, eyeW * 0.92, now);
        this._drawHeartEye(ctx, rightX, centerY, eyeW * 0.92, now);
        break;
      case "edge_alert":
        this._drawStartledEye(ctx, leftX, centerY, eyeW * 0.92, now);
        this._drawStartledEye(ctx, rightX, centerY, eyeW * 0.92, now);
        this._drawEdgeBadge(ctx, w / 2, centerY + eyeH * 0.65);
        break;
      case "thinking":
        this._drawThinkingEye(ctx, leftX, centerY, eyeW * 0.9, eyeH * 0.52, -0.1);
        this._drawThinkingEye(ctx, rightX, centerY, eyeW * 0.9, eyeH * 0.52, 0.1);
        this._drawThinkingDots(ctx, rightX + eyeW * 0.45, centerY - eyeH * 0.65, now);
        break;
      case "listening":
        this._drawStandardEye(ctx, leftX, centerY - 6, eyeW * 1.04, eyeH * 1.08, now, { bright: true });
        this._drawStandardEye(ctx, rightX, centerY - 6, eyeW * 1.04, eyeH * 1.08, now, { bright: true });
        this._drawAudioBars(ctx, w / 2, centerY + eyeH * 0.66, now);
        break;
      case "sleepy":
        this._drawStandardEye(ctx, leftX, centerY + 12, eyeW * 0.98, eyeH * 0.46, now, { dim: true, topLid: 0.45 });
        this._drawStandardEye(ctx, rightX, centerY + 12, eyeW * 0.98, eyeH * 0.46, now, { dim: true, topLid: 0.45 });
        break;
      case "sassy":
        this._drawStandardEye(ctx, leftX, centerY, eyeW * 0.98, eyeH * 0.72, now, { tilt: 0.16, topLid: 0.25 });
        this._drawStandardEye(ctx, rightX, centerY - 8, eyeW * 1.02, eyeH * 0.85, now, { tilt: -0.12, topLid: 0.12 });
        break;
      case "curious":
        this._drawStandardEye(ctx, leftX, centerY + 4, eyeW * 0.92, eyeH * 0.88, now, {});
        this._drawStandardEye(ctx, rightX, centerY - 12, eyeW * 1.12, eyeH * 1.1, now, { bright: true });
        break;
      case "excited": {
        const hop = Math.abs(Math.sin(now * 0.011)) * 12;
        this._drawStandardEye(ctx, leftX, centerY - hop, eyeW * 1.08, eyeH * 1.06, now, { bright: true, sparkle: true });
        this._drawStandardEye(ctx, rightX, centerY - hop, eyeW * 1.08, eyeH * 1.06, now, { bright: true, sparkle: true });
        break;
      }
      case "surprised":
        this._drawStandardEye(ctx, leftX, centerY - 6, eyeW * 1.06, eyeH * 1.18, now, { bright: true });
        this._drawStandardEye(ctx, rightX, centerY - 6, eyeW * 1.06, eyeH * 1.18, now, { bright: true });
        break;
      case "neutral":
      default:
        this._drawStandardEye(ctx, leftX, centerY, eyeW, eyeH, now, {});
        this._drawStandardEye(ctx, rightX, centerY, eyeW, eyeH, now, {});
        break;
    }

    ctx.restore();
  }

  _drawStandardEye(ctx, cx, cy, ew, eh, now, opts) {
    const blinkScale = Math.max(0.08, 1 - this.blinkProgress * 0.92);
    const h = eh * blinkScale;
    const r = Math.min(ew * 0.44, h * 0.48);

    ctx.save();
    ctx.translate(cx, cy);
    if (opts.tilt) ctx.rotate(opts.tilt);

    const grad = ctx.createLinearGradient(0, -h / 2, 0, h / 2);
    if (opts.dim) {
      grad.addColorStop(0, "#5ca8c8");
      grad.addColorStop(1, "#0a4c8a");
    } else if (opts.bright) {
      grad.addColorStop(0, "#c8fbff");
      grad.addColorStop(0.4, "#47dcff");
      grad.addColorStop(1, "#0e95ff");
    } else {
      grad.addColorStop(0, "#a8f5ff");
      grad.addColorStop(0.38, "#36d2ff");
      grad.addColorStop(1, "#0a8dff");
    }

    ctx.shadowColor = opts.dim ? "rgba(30,130,220,0.45)" : "rgba(40,195,255,0.78)";
    ctx.shadowBlur = opts.bright ? 48 : 34;

    this._roundRect(ctx, -ew / 2, -h / 2, ew, h, r);
    ctx.fillStyle = grad;
    ctx.fill();

    // Specular highlights when eye is open enough
    if (blinkScale > 0.35) {
      ctx.shadowBlur = 0;
      ctx.fillStyle = "rgba(255,255,255,0.82)";
      ctx.beginPath();
      ctx.ellipse(-ew * 0.19, -h * 0.22, ew * 0.14, h * 0.15, -0.25, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = "rgba(255,255,255,0.5)";
      ctx.beginPath();
      ctx.arc(ew * 0.17, h * 0.17, Math.min(ew, h) * 0.065, 0, Math.PI * 2);
      ctx.fill();

      if (opts.sparkle) {
        const s = 0.7 + 0.3 * Math.sin(now * 0.015);
        ctx.fillStyle = `rgba(255,255,255,${0.85 * s})`;
        ctx.beginPath();
        ctx.arc(ew * 0.22, -h * 0.24, ew * 0.07 * s, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Optional upper eyelid
    if (opts.topLid) {
      ctx.shadowBlur = 0;
      ctx.fillStyle = "#040812";
      ctx.fillRect(-ew * 0.6, -h * 0.56, ew * 1.2, h * opts.topLid);
    }

    ctx.restore();
  }

  _drawHappyArch(ctx, cx, cy, ew, eh, now) {
    const bounce = Math.sin(now * 0.008) * 3;
    ctx.save();
    ctx.translate(cx, cy + bounce);

    const grad = ctx.createLinearGradient(0, -eh / 2, 0, eh / 2);
    grad.addColorStop(0, "#bcf8ff");
    grad.addColorStop(0.5, "#36d2ff");
    grad.addColorStop(1, "#0a8dff");

    ctx.strokeStyle = grad;
    ctx.lineWidth = Math.max(18, ew * 0.18);
    ctx.lineCap = "round";
    ctx.shadowColor = "rgba(40,195,255,0.85)";
    ctx.shadowBlur = 32;

    ctx.beginPath();
    ctx.moveTo(-ew * 0.42, eh * 0.36);
    ctx.bezierCurveTo(-ew * 0.34, -eh * 0.58, ew * 0.34, -eh * 0.58, ew * 0.42, eh * 0.36);
    ctx.stroke();
    ctx.restore();
  }

  _drawThinkingEye(ctx, cx, cy, ew, eh, tilt) {
    ctx.save();
    ctx.translate(cx, cy + 6);
    ctx.rotate(tilt);

    const grad = ctx.createLinearGradient(0, -eh / 2, 0, eh / 2);
    grad.addColorStop(0, "#a8f5ff");
    grad.addColorStop(1, "#0a8dff");

    ctx.shadowColor = "rgba(40,195,255,0.75)";
    ctx.shadowBlur = 28;
    this._roundRect(ctx, -ew / 2, -eh / 2, ew, eh, eh * 0.42);
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.restore();
  }

  _drawThinkingDots(ctx, x, y, now) {
    ctx.save();
    for (let i = 0; i < 3; i++) {
      const phase = (now * 0.006 - i * 0.65) % (Math.PI * 2);
      const alpha = 0.3 + 0.7 * (0.5 + 0.5 * Math.sin(phase));
      const lift = Math.sin(phase) * 4;
      ctx.fillStyle = `rgba(56,214,255,${alpha})`;
      ctx.shadowColor = "rgba(56,214,255,0.85)";
      ctx.shadowBlur = 12;
      ctx.beginPath();
      ctx.arc(x + i * 20, y - lift, 6, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  _drawHeartEye(ctx, cx, cy, size, now) {
    const beat = 1 + 0.06 * Math.sin(now * 0.01);
    const s = size * 0.52 * beat;
    ctx.save();
    ctx.translate(cx, cy + s * 0.08);

    const grad = ctx.createLinearGradient(0, -s, 0, s);
    grad.addColorStop(0, "#ff9ee5");
    grad.addColorStop(0.5, "#ff5bb8");
    grad.addColorStop(1, "#b83dff");

    ctx.shadowColor = "rgba(255,95,185,0.85)";
    ctx.shadowBlur = 36;
    ctx.fillStyle = grad;

    ctx.beginPath();
    ctx.moveTo(0, s * 0.85);
    ctx.bezierCurveTo(-s * 1.3, s * 0.1, -s * 1.15, -s * 0.95, 0, -s * 0.3);
    ctx.bezierCurveTo(s * 1.15, -s * 0.95, s * 1.3, s * 0.1, 0, s * 0.85);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  _drawStartledEye(ctx, cx, cy, size, now) {
    const jitter = Math.sin(now * 0.06) * 2.5;
    const rOuter = size * 0.48;
    const rInner = size * 0.21;
    ctx.save();
    ctx.translate(cx + jitter, cy);

    ctx.shadowColor = "rgba(255,176,46,0.9)";
    ctx.shadowBlur = 34;
    ctx.fillStyle = "#d4faff";
    ctx.beginPath();
    ctx.arc(0, 0, rOuter, 0, Math.PI * 2);
    ctx.fill();

    ctx.shadowBlur = 0;
    ctx.fillStyle = "#06182c";
    ctx.beginPath();
    ctx.arc(0, 0, rInner, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  _drawEdgeBadge(ctx, cx, cy) {
    ctx.save();
    ctx.font = "800 18px -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.fillStyle = "#ffd37a";
    ctx.shadowColor = "rgba(255,176,46,0.9)";
    ctx.shadowBlur = 14;
    ctx.fillText("EDGE! BACKING UP", cx, cy);
    ctx.restore();
  }

  _drawAudioBars(ctx, cx, cy, now) {
    ctx.save();
    const bars = 7;
    const spacing = 12;
    const startX = cx - ((bars - 1) * spacing) / 2;
    for (let i = 0; i < bars; i++) {
      const dist = Math.abs(i - (bars - 1) / 2);
      const wave = 0.35 + 0.65 * Math.abs(Math.sin(now * 0.012 + i * 0.9));
      const h = (10 + wave * (22 - dist * 3)) * (0.7 + this.audioLevel * 0.6);
      ctx.fillStyle = "#3dffb0";
      ctx.shadowColor = "rgba(61,255,176,0.85)";
      ctx.shadowBlur = 10;
      this._roundRect(ctx, startX + i * spacing - 3, cy - h / 2, 6, h, 3);
      ctx.fill();
    }
    ctx.restore();
  }

  _roundRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }
}
