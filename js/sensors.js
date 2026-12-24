/**
 * On-phone Camera, Motion/Scene-Change Detection, Mic (SpeechRecognition + MediaRecorder fallback),
 * Voice Output (iOS-safe SpeechSynthesis + WebAudio chime + base64 audio playback),
 * and Screen Wake Lock ($0, browser-native).
 */

export class PhoneSensors extends EventTarget {
  constructor(videoEl, logger = () => {}) {
    super();
    this.video = videoEl;
    this.log = logger;

    // Camera state
    this.stream = null;
    this.cameraActive = false;
    this.snapCanvas = document.createElement("canvas");
    this.snapCanvas.width = 320;
    this.snapCanvas.height = 240;
    this.snapCtx = this.snapCanvas.getContext("2d", { willReadFrequently: true });

    // Motion detector state (64x48 grayscale)
    this.diffCanvas = document.createElement("canvas");
    this.diffCanvas.width = 64;
    this.diffCanvas.height = 48;
    this.diffCtx = this.diffCanvas.getContext("2d", { willReadFrequently: true });
    this.prevGray = null;
    this.motionTimer = null;
    this.brightness = 0.5;

    // SpeechRecognition
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    this.speechSupported = !!SR;
    this.SpeechRecognitionCtor = SR || null;
    this.speechFailed = false;
    const ua = navigator.userAgent || "";
    this.isIOS =
      /iP(hone|ad|od)/.test(ua) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1) ||
      /Bluefy/i.test(ua);
    // iOS third-party WKWebView browsers (Bluefy) expose webkitSpeechRecognition but
    // always fail with service-not-allowed. Go straight to getUserMedia recording there.
    this.srBlocked = this.isIOS;
    this.recognition = null;
    this.listening = false;

    // MediaRecorder fallback state
    this.recordingAudio = false;
    this.mediaRecorder = null;
    this.micStream = null;
    this.micChunks = [];
    this.micMeterTimer = null;
    this.micMaxTimer = null;
    this.micSourceNode = null;
    this.micAnalyser = null;
    this.micStartedAt = 0;

    // AudioContext + SpeechSynthesis + HTML5 Audio
    this.audioCtx = null;
    this.audioCtxUnlocked = false;
    this.ttsUnlocked = false;
    this.speaking = false;
    this.currentAudioEl = null;
    this.voiceAudioEl = null; // single reusable <audio> element, unlocked on first tap (v1.5)
    this.voiceAudioUnlocked = false;
    this.activeSource = null;
    this.preferredVoice = null;
    this._loadVoices();
    if (window.speechSynthesis && "onvoiceschanged" in window.speechSynthesis) {
      window.speechSynthesis.onvoiceschanged = () => this._loadVoices();
    }

    // Wake lock
    this.wakeLock = null;

    // Hands-free wake-word listening
    this.handsFree = false;
    this.hfRec = null;
    this.hfRunning = false;
    this.hfPaused = false;
    this.hfRestartTimer = null;
    this.hfFailures = 0;

    // Tracking
    this.lastMotionAt = 0;
    this.trackPresent = false;
  }

  _emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  getCapabilities() {
    const voices = window.speechSynthesis ? (window.speechSynthesis.getVoices() || []).length : 0;
    return {
      speechRecognition: Boolean(window.SpeechRecognition || window.webkitSpeechRecognition),
      getUserMedia: Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia),
      mediaRecorder: typeof window.MediaRecorder !== "undefined",
      speechSynthesis: Boolean(window.speechSynthesis),
      voices,
      audioContext: Boolean(window.AudioContext || window.webkitAudioContext),
    };
  }

  logCapabilities() {
    const c = this.getCapabilities();
    const yn = (b) => (b ? "yes" : "no");
    this.log(
      `Audio/Mic check: SpeechRecognition=${yn(c.speechRecognition)} | getUserMedia=${yn(c.getUserMedia)} | MediaRecorder=${yn(c.mediaRecorder)} | speechSynthesis=${yn(c.speechSynthesis)} (voices=${c.voices}) | AudioContext=${yn(c.audioContext)} | iOS=${yn(this.isIOS)} | TapToTalk=${this.speechSupported && !this.srBlocked ? "speech" : "recorder"}`
    );
    return c;
  }

  _ensureAudioContext() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!this.audioCtx) {
      try {
        this.audioCtx = new AC();
      } catch {
        return null;
      }
    }
    if (this.audioCtx.state === "suspended") {
      this.audioCtx.resume().catch(() => {});
    }
    return this.audioCtx;
  }

  _loadVoices() {
    if (!window.speechSynthesis) return;
    const voices = window.speechSynthesis.getVoices() || [];
    if (!voices.length) return;
    this.preferredVoice =
      voices.find((v) => /en[-_](US|CA|GB)/i.test(v.lang) && /Samantha|Ava|Allison|Aaron|Nicky|Siri|Google US/i.test(v.name)) ||
      voices.find((v) => /^en/i.test(v.lang)) ||
      voices[0];
  }

  unlockAudio() {
    // 1. Unlock Web Audio API with a 1-sample silent buffer (iOS WKWebView requirement)
    const ctx = this._ensureAudioContext();
    if (ctx && !this.audioCtxUnlocked) {
      try {
        const buf = ctx.createBuffer(1, 1, 22050);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        src.start(0);
        this.audioCtxUnlocked = true;
      } catch {}
    }

    // 1b. Keep AudioContext running: resume it on every tap (iOS can re-suspend it)
    if (ctx && ctx.state !== "running") {
      try { ctx.resume().catch(() => {}); } catch {}
    }

    // 1c. Unlock one reusable <audio> element by playing a tiny silent clip inside the tap
    this._unlockVoiceAudioEl();

    // 2. Warm up SpeechSynthesis without calling cancel() right before speak()
    if (window.speechSynthesis) {
      this._loadVoices();
      try {
        window.speechSynthesis.resume();
      } catch {}
      if (!this.ttsUnlocked && !window.speechSynthesis.speaking) {
        try {
          const u = new SpeechSynthesisUtterance(" ");
          u.volume = 0;
          u.rate = 2;
          window.speechSynthesis.speak(u);
          this.ttsUnlocked = true;
        } catch {}
      }
    }
  }

  async requestWakeLock() {
    try {
      if ("wakeLock" in navigator && !this.wakeLock) {
        this.wakeLock = await navigator.wakeLock.request("screen");
        this.wakeLock.addEventListener("release", () => {
          this.wakeLock = null;
        });
        this.log("Screen wake lock active");
      }
    } catch {
      // Not supported in all iOS WebViews; safe to ignore
    }
  }

  async startCamera() {
    if (this.cameraActive) return true;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.log("Camera: getUserMedia unavailable in this browser");
      return false;
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: "user",
          width: { ideal: 640 },
          height: { ideal: 480 },
        },
        audio: false,
      });
      this.video.srcObject = this.stream;
      await this.video.play();
      this.cameraActive = true;
      this.prevGray = null;
      this._startMotionLoop();
      this.log("Camera: active (front)");
      this._emit("camera", { active: true });
      return true;
    } catch (err) {
      this.log(`Camera error: ${err.message}`);
      this._emit("camera", { active: false, error: err.message });
      return false;
    }
  }

  stopCamera() {
    this._stopMotionLoop();
    if (this.stream) {
      for (const t of this.stream.getTracks()) t.stop();
      this.stream = null;
    }
    this.video.srcObject = null;
    this.cameraActive = false;
    this.prevGray = null;
    this._emit("camera", { active: false });
    this.log("Camera: stopped");
  }

  captureSnapshot() {
    if (!this.cameraActive || this.video.readyState < 2) return null;
    try {
      this.snapCtx.drawImage(this.video, 0, 0, 320, 240);
      const dataUrl = this.snapCanvas.toDataURL("image/jpeg", 0.62);
      return dataUrl.replace(/^data:image\/jpeg;base64,/, "");
    } catch {
      return null;
    }
  }

  _startMotionLoop() {
    this._stopMotionLoop();
    this.motionTimer = setInterval(() => {
      if (!this.cameraActive || this.video.readyState < 2) return;
      try {
        const w = 64;
        const h = 48;
        this.diffCtx.drawImage(this.video, 0, 0, w, h);
        const data = this.diffCtx.getImageData(0, 0, w, h).data;
        const gray = new Uint8Array(w * h);
        let sumLuma = 0;
        for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
          const g = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
          gray[i] = g;
          sumLuma += g;
        }
        this.brightness = sumLuma / (gray.length * 255);
        const now = Date.now();

        if (this.prevGray) {
          let changedPixels = 0;
          let sumX = 0;
          let minY = h, maxY = -1;
          for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
              const idx = y * w + x;
              if (Math.abs(gray[idx] - this.prevGray[idx]) > 22) {
                changedPixels++;
                sumX += x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
              }
            }
          }
          const score = changedPixels / (w * h);
          if (score > 0.018) {
            const cx = sumX / changedPixels;
            const normX = -((cx / w) * 2 - 1);
            const vSpan = maxY >= minY ? (maxY - minY + 1) / h : 0;
            const near = vSpan > 0.72 || score > 0.35;
            this.lastMotionAt = now;
            this.trackPresent = true;
            const detail = {
              score: Number(score.toFixed(3)),
              gazeX: Math.max(-1, Math.min(1, normX)),
              vSpan: Number(vSpan.toFixed(2)),
              near,
              brightness: Number(this.brightness.toFixed(2)),
            };
            this._emit("track", detail);
            if (score > 0.045) this._emit("motion", detail);
          } else if (this.trackPresent && now - this.lastMotionAt > 2500) {
            this.trackPresent = false;
            this._emit("track_lost", {});
          }
        }
        this.prevGray = gray;
      } catch {}
    }, 350);
  }

  _stopMotionLoop() {
    if (this.motionTimer) {
      clearInterval(this.motionTimer);
      this.motionTimer = null;
    }
  }

  // ---------------- Smart Microphone (SpeechRecognition -> MediaRecorder fallback) ----------------
  canRecordAudio() {
    return Boolean(
      navigator.mediaDevices &&
      navigator.mediaDevices.getUserMedia &&
      typeof window.MediaRecorder !== "undefined"
    );
  }

  startListening() {
    if (this.listening || this.recordingAudio) return true;
    this.stopSpeaking();
    this._pauseHandsFree();

    if (this.speechSupported && !this.speechFailed && !this.srBlocked) {
      return this._startSpeechRecognition();
    }
    if (this.canRecordAudio()) {
      this.startAudioRecording();
      return true;
    }

    this.log("Mic: SpeechRecognition and MediaRecorder are both unavailable here; use Type button.");
    this._emit("speech_unsupported");
    return false;
  }

  _startSpeechRecognition() {
    try {
      const rec = new this.SpeechRecognitionCtor();
      rec.lang = "en-US";
      rec.interimResults = true;
      rec.continuous = false; // Safer on iOS WebKit / Bluefy
      rec.maxAlternatives = 1;

      let finalTranscript = "";
      let fellBack = false;

      rec.onstart = () => {
        this.listening = true;
        this._emit("listen_start", { mode: "speech" });
      };

      rec.onresult = (event) => {
        let interim = "";
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const text = event.results[i][0].transcript;
          if (event.results[i].isFinal) finalTranscript += text;
          else interim += text;
        }
        this._emit("listen_interim", { text: (finalTranscript + interim).trim() });
      };

      rec.onerror = (event) => {
        const errCode = event.error || "unknown";
        this.log(`Mic (SpeechRecognition) error: ${errCode}`);
        this.listening = false;
        const shouldFallback =
          (errCode === "not-allowed" ||
            errCode === "service-not-allowed" ||
            errCode === "audio-capture" ||
            errCode === "network") &&
          this.canRecordAudio();

        if (shouldFallback) {
          fellBack = true;
          this.speechFailed = true;
          this.srBlocked = true;
          if (this.handsFree) this.stopHandsFree();
          this.log(`Mic: SpeechRecognition failed (${errCode}); switching to MediaRecorder fallback...`);
          this.startAudioRecording();
          return;
        }
        this._emit("listen_error", { error: errCode });
      };

      rec.onend = () => {
        this.listening = false;
        if (fellBack) return;
        const clean = finalTranscript.trim();
        this._emit("listen_end", { transcript: clean });
        this._resumeHandsFree(400);
      };

      this.recognition = rec;
      rec.start();
      return true;
    } catch (err) {
      this.log(`Mic (SpeechRecognition) start threw: ${err.message}`);
      this.listening = false;
      this.speechFailed = true;
      this.srBlocked = true;
      if (this.canRecordAudio()) {
        this.log("Mic: falling back to MediaRecorder...");
        this.startAudioRecording();
        return true;
      }
      this._emit("listen_error", { error: err.message });
      return false;
    }
  }

  _pickRecorderMime() {
    if (typeof window.MediaRecorder === "undefined" || !MediaRecorder.isTypeSupported) return "";
    const candidates = [
      "audio/mp4",
      "audio/webm;codecs=opus",
      "audio/webm",
      "audio/aac",
      "audio/ogg;codecs=opus",
    ];
    for (const mime of candidates) {
      try {
        if (MediaRecorder.isTypeSupported(mime)) return mime;
      } catch {}
    }
    return "";
  }

  async startAudioRecording() {
    if (this.recordingAudio) return true;
    if (!this.canRecordAudio()) {
      this.log("Mic: MediaRecorder/getUserMedia unavailable in this browser.");
      this._emit("speech_unsupported");
      return false;
    }

    try {
      this.micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
    } catch (err) {
      const msg = `${err.name || "Error"}: ${err.message || err}`;
      this.log(`Mic (getUserMedia) denied/failed: ${msg}`);
      this._emit("listen_error", { error: err.name === "NotAllowedError" ? "not-allowed" : msg });
      this._resumeHandsFree(500);
      return false;
    }

    try {
      const mimeType = this._pickRecorderMime();
      const opts = mimeType ? { mimeType, audioBitsPerSecond: 32000 } : {};
      const mr = new MediaRecorder(this.micStream, opts);
      this.mediaRecorder = mr;
      this.micChunks = [];
      this.recordingAudio = true;
      this.listening = true;
      this.micStartedAt = Date.now();

      mr.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) this.micChunks.push(e.data);
      };

      mr.onerror = (e) => {
        this.log(`Mic (MediaRecorder) error: ${e.error?.message || "unknown"}`);
        this._cleanupMicRecorder();
        this._emit("listen_error", { error: e.error?.message || "recorder-error" });
      };

      mr.onstop = () => {
        const chunks = this.micChunks.slice();
        const resolvedMime = mr.mimeType || mimeType || "audio/mp4";
        const durationMs = Date.now() - this.micStartedAt;
        this._cleanupMicRecorder();

        if (!chunks.length) {
          this.log("Mic (MediaRecorder): empty clip");
          this._emit("listen_end", { transcript: "" });
          this._resumeHandsFree(400);
          return;
        }

        const blob = new Blob(chunks, { type: resolvedMime });
        const reader = new FileReader();
        reader.onloadend = () => {
          const dataUrl = String(reader.result || "");
          const base64 = dataUrl.includes(",") ? dataUrl.split(",")[1] : "";
          this.log(`Mic (MediaRecorder): captured ${Math.round(blob.size / 1024)}KB (${resolvedMime}, ${Math.round(durationMs / 100) / 10}s)`);
          this._emit("listen_audio", {
            audioBase64: base64,
            audioMime: resolvedMime,
            durationMs,
          });
          this._resumeHandsFree(400);
        };
        reader.onerror = () => {
          this.log("Mic (MediaRecorder): failed to encode audio clip");
          this._emit("listen_error", { error: "encode-failed" });
          this._resumeHandsFree(400);
        };
        reader.readAsDataURL(blob);
      };

      // Live mic level meter + gentle silence auto-stop
      this._startMicMeter();
      mr.start(250);
      this.log(`Mic (MediaRecorder): recording (${mimeType || "default"}) — tap again or pause to send`);
      this._emit("listen_start", { mode: "recorder" });

      // Auto-stop after 6 seconds max so clips stay compact
      this.micMaxTimer = setTimeout(() => {
        if (this.recordingAudio) this.stopListening();
      }, 6000);
      return true;
    } catch (err) {
      this.log(`Mic (MediaRecorder) start failed: ${err.message}`);
      this._cleanupMicRecorder();
      this._emit("listen_error", { error: err.message });
      return false;
    }
  }

  _startMicMeter() {
    this._stopMicMeter();
    const ctx = this._ensureAudioContext();
    if (!ctx || !this.micStream) return;
    try {
      const src = ctx.createMediaStreamSource(this.micStream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      this.micSourceNode = src;
      this.micAnalyser = analyser;

      const data = new Uint8Array(analyser.fftSize);
      let heardVoice = false;
      let quietSince = 0;

      this.micMeterTimer = setInterval(() => {
        if (!this.recordingAudio || !this.micAnalyser) return;
        this.micAnalyser.getByteTimeDomainData(data);
        let sumSq = 0;
        for (let i = 0; i < data.length; i++) {
          const v = (data[i] - 128) / 128;
          sumSq += v * v;
        }
        const rms = Math.sqrt(sumSq / data.length);
        const level = Math.min(1, rms * 5.5);
        this._emit("mic_level", { level: Number(level.toFixed(3)) });

        const elapsed = Date.now() - this.micStartedAt;
        if (level > 0.14) {
          heardVoice = true;
          quietSince = 0;
        } else if (heardVoice && elapsed > 1400) {
          if (!quietSince) quietSince = Date.now();
          else if (Date.now() - quietSince > 1500) {
            this.stopListening();
          }
        }
      }, 80);
    } catch {}
  }

  _stopMicMeter() {
    if (this.micMeterTimer) {
      clearInterval(this.micMeterTimer);
      this.micMeterTimer = null;
    }
    if (this.micSourceNode) {
      try { this.micSourceNode.disconnect(); } catch {}
      this.micSourceNode = null;
    }
    this.micAnalyser = null;
    this._emit("mic_level", { level: 0 });
  }

  _cleanupMicRecorder() {
    if (this.micMaxTimer) {
      clearTimeout(this.micMaxTimer);
      this.micMaxTimer = null;
    }
    this._stopMicMeter();
    if (this.micStream) {
      for (const t of this.micStream.getTracks()) {
        try { t.stop(); } catch {}
      }
      this.micStream = null;
    }
    this.mediaRecorder = null;
    this.micChunks = [];
    this.recordingAudio = false;
    this.listening = false;
  }

  stopListening() {
    if (this.recordingAudio && this.mediaRecorder) {
      try {
        if (this.mediaRecorder.state !== "inactive") this.mediaRecorder.stop();
      } catch {
        this._cleanupMicRecorder();
      }
      return;
    }
    if (this.recognition && this.listening) {
      try {
        this.recognition.stop();
      } catch {}
    }
    this.listening = false;
  }

  // ---------------- Hands-free wake-word listening ----------------
  startHandsFree() {
    if (!this.speechSupported || this.speechFailed || this.srBlocked) {
      this.log("Hands-free: SpeechRecognition unavailable in this browser; use Tap to Talk.");
      this._emit("speech_unsupported");
      return false;
    }
    this.handsFree = true;
    this.hfFailures = 0;
    if (!this.listening && !this.speaking) this._startHandsFreeSession();
    this.log("Mic: hands-free wake-word listening ON");
    return true;
  }

  stopHandsFree() {
    this.handsFree = false;
    this.hfPaused = false;
    if (this.hfRestartTimer) {
      clearTimeout(this.hfRestartTimer);
      this.hfRestartTimer = null;
    }
    this._abortHandsFreeSession();
    this._emit("hf_state", { active: false });
    this.log("Mic: hands-free wake-word listening OFF");
  }

  _abortHandsFreeSession() {
    const rec = this.hfRec;
    this.hfRec = null;
    this.hfRunning = false;
    if (rec) {
      try { rec.abort(); } catch {}
    }
  }

  _pauseHandsFree() {
    if (!this.handsFree) return;
    this.hfPaused = true;
    if (this.hfRestartTimer) {
      clearTimeout(this.hfRestartTimer);
      this.hfRestartTimer = null;
    }
    this._abortHandsFreeSession();
  }

  _resumeHandsFree(delay = 500) {
    if (!this.handsFree) return;
    this.hfPaused = false;
    this._scheduleHandsFreeRestart(delay);
  }

  _scheduleHandsFreeRestart(delay = 600) {
    if (!this.handsFree || this.hfPaused || this.listening || this.speaking) return;
    if (this.hfRestartTimer) clearTimeout(this.hfRestartTimer);
    this.hfRestartTimer = setTimeout(() => {
      this.hfRestartTimer = null;
      this._startHandsFreeSession();
    }, delay);
  }

  _startHandsFreeSession() {
    if (!this.handsFree || this.hfPaused || this.listening || this.speaking || this.hfRunning) return;
    let rec;
    try {
      rec = new this.SpeechRecognitionCtor();
    } catch (err) {
      this.log(`Hands-free mic error: ${err.message}`);
      return;
    }
    rec.lang = "en-US";
    rec.interimResults = true;
    rec.continuous = true;
    rec.maxAlternatives = 1;
    let finalText = "";
    let silenceTimer = null;
    const armSilence = () => {
      if (silenceTimer) clearTimeout(silenceTimer);
      silenceTimer = setTimeout(() => {
        try { rec.stop(); } catch {}
      }, 1100);
    };

    rec.onstart = () => {
      if (this.hfRec !== rec) return;
      this.hfRunning = true;
      this.hfFailures = 0;
      this._emit("hf_state", { active: true });
    };
    rec.onresult = (event) => {
      if (this.hfRec !== rec) return;
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const t = event.results[i][0].transcript;
        if (event.results[i].isFinal) finalText += " " + t;
        else interim += t;
      }
      const text = (finalText + " " + interim).trim();
      this._emit("hf_heard", { text });
      if (text) armSilence();
    };
    rec.onerror = (event) => {
      if (this.hfRec !== rec) return;
      const e = event.error;
      if (e === "not-allowed" || e === "service-not-allowed") {
        this.handsFree = false;
        this.srBlocked = true;
        this.speechFailed = true;
        this.log(`Hands-free mic blocked: ${e}`);
        this._emit("hf_blocked", { error: e });
        return;
      }
      if (e !== "no-speech" && e !== "aborted") {
        this.hfFailures++;
        this.log(`Hands-free mic: ${e}`);
      }
    };
    rec.onend = () => {
      if (silenceTimer) clearTimeout(silenceTimer);
      if (this.hfRec !== rec) return;
      this.hfRec = null;
      this.hfRunning = false;
      const text = finalText.trim();
      if (text) this._emit("hf_phrase", { text });
      const backoff = Math.min(4000, 350 + this.hfFailures * 600);
      this._scheduleHandsFreeRestart(backoff);
    };

    this.hfRec = rec;
    try {
      rec.start();
    } catch (err) {
      this.hfRec = null;
      this.hfFailures++;
      this._scheduleHandsFreeRestart(Math.min(5000, 800 + this.hfFailures * 800));
    }
  }

  /** Short two-tone acknowledgement chime (Web Audio, $0). */
  chime() {
    try {
      const ctx = this._ensureAudioContext();
      if (!ctx) return false;
      const t0 = ctx.currentTime + 0.01;
      [[880, 0], [1318.5, 0.13]].forEach(([freq, dt]) => {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = "sine";
        o.frequency.value = freq;
        g.gain.setValueAtTime(0.0001, t0 + dt);
        g.gain.exponentialRampToValueAtTime(0.28, t0 + dt + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + dt + 0.18);
        o.connect(g).connect(ctx.destination);
        o.start(t0 + dt);
        o.stop(t0 + dt + 0.2);
      });
      return true;
    } catch (err) {
      this.log(`WebAudio chime failed: ${err.message}`);
      return false;
    }
  }

  /** Tiny silent WAV (data URL) used only to unlock the <audio> element on iOS. */
  static get SILENT_WAV() {
    return "data:audio/wav;base64,UklGRtYBAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgATElTVBoAAABJTkZPSVNGVA0AAABMYXZmNjEuNy4xMDMAAGRhdGGQAQAAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgA==";
  }

  _ensureVoiceAudioEl() {
    if (!this.voiceAudioEl) {
      const el = new Audio();
      el.playsInline = true;
      el.setAttribute("playsinline", "");
      el.setAttribute("webkit-playsinline", "");
      el.preload = "auto";
      this.voiceAudioEl = el;
    }
    return this.voiceAudioEl;
  }

  _unlockVoiceAudioEl() {
    const el = this._ensureVoiceAudioEl();
    if (this.voiceAudioUnlocked) return;
    try {
      el.src = PhoneSensors.SILENT_WAV;
      const p = el.play();
      if (p && typeof p.then === "function") {
        p.then(() => {
          this.voiceAudioUnlocked = true;
        }).catch(() => {});
      } else {
        this.voiceAudioUnlocked = true;
      }
    } catch {}
  }

  _beginSpeaking() {
    this.speaking = true;
    this._emit("speak_start", { text: "" });
  }

  _endSpeaking() {
    this.activeSource = null;
    this.speaking = false;
    this._emit("speak_end");
    this._resumeHandsFree(600);
  }

  /** Play a decoded AudioBuffer through the (unlocked) AudioContext. Resolves when done. */
  _playBuffer(ctx, audioBuf) {
    return new Promise((resolve, reject) => {
      const src = ctx.createBufferSource();
      src.buffer = audioBuf;
      src.connect(ctx.destination);
      this.activeSource = src;
      let started = false;
      src.onended = () => {
        this._endSpeaking();
        resolve();
      };
      try {
        this._beginSpeaking();
        started = true;
        src.start(0);
      } catch (err) {
        if (started) this._endSpeaking();
        reject(err);
      }
      // Safety: if onended never fires, release after the clip length + 2s
      setTimeout(() => {
        if (this.activeSource === src) {
          try { src.stop(); } catch {}
          this._endSpeaking();
          resolve();
        }
      }, Math.ceil(audioBuf.duration * 1000) + 2000);
    });
  }

  /** Play a URL through the unlocked reusable <audio> element. Resolves true if it played to the end. */
  _playViaAudioEl(url) {
    return new Promise((resolve) => {
      const el = this._ensureVoiceAudioEl();
      let settled = false;
      let started = false;
      const finish = (ok, why) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        el.onplay = el.onended = el.onerror = null;
        this.currentAudioEl = null;
        if (started || this.speaking) this._endSpeaking();
        if (!ok) this.log(`<audio> element playback failed (${why || "unknown"})`);
        resolve(ok);
      };
      let timer = setTimeout(() => finish(started, "timeout"), 60000);
      el.onplay = () => {
        // Ignore the silent unlock clip; only the real voice URL counts as speaking
        if (el.src !== url && !el.src.startsWith(url)) return;
        if (!started) {
          started = true;
          this._beginSpeaking();
        }
      };
      el.onended = () => finish(true);
      el.onerror = () => finish(false, "media error");
      try {
        el.pause();
      } catch {}
      el.src = url;
      this.currentAudioEl = el;
      try {
        const p = el.play();
        if (p && typeof p.catch === "function") {
          p.catch((err) => finish(false, err.name || err.message));
        }
      } catch (err) {
        finish(false, err.message);
      }
    });
  }

  /**
   * v1.5: Play a natural-voice MP3 from a URL (e.g. an ntfy.sh attachment).
   * Preferred path: fetch -> decodeAudioData -> BufferSource (works on iOS once the
   * AudioContext was unlocked by a tap). Fallback: the unlocked reusable <audio> element.
   * Returns true if the clip played.
   */
  async playAudioUrl(url) {
    const src = String(url || "").trim();
    if (!/^https?:\/\//i.test(src)) return false;
    this.stopListening();
    this._pauseHandsFree();

    // 1. Web Audio path (fetch needs CORS; ntfy.sh attachments send Access-Control-Allow-Origin: *)
    try {
      const ctx = this._ensureAudioContext();
      if (!ctx) throw new Error("AudioContext unavailable");
      if (ctx.state !== "running") {
        try { await ctx.resume(); } catch {}
      }
      const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const fetchTimer = ctrl ? setTimeout(() => ctrl.abort(), 12000) : null;
      let resp;
      try {
        resp = await fetch(src, { mode: "cors", cache: "no-store", signal: ctrl ? ctrl.signal : undefined });
      } finally {
        if (fetchTimer) clearTimeout(fetchTimer);
      }
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const bytes = await resp.arrayBuffer();
      const audioBuf = await new Promise((resolve, reject) => {
        // callback form for older iOS Safari
        const r = ctx.decodeAudioData(bytes, resolve, reject);
        if (r && typeof r.then === "function") r.then(resolve, reject);
      });
      if (ctx.state !== "running") {
        try { await ctx.resume(); } catch {}
        if (ctx.state !== "running") throw new Error(`AudioContext is ${ctx.state}`);
      }
      await this._playBuffer(ctx, audioBuf);
      this.log(`Audio: played voice clip from URL (AudioContext, ${audioBuf.duration.toFixed(1)}s)`);
      return true;
    } catch (err) {
      this.log(`Audio: URL via AudioContext failed (${err.message}); trying <audio> element...`);
    }

    // 2. Fallback: unlocked reusable <audio> element
    const ok = await this._playViaAudioEl(src);
    if (ok) this.log("Audio: played voice clip from URL (<audio> element)");
    else this._resumeHandsFree(600);
    return ok;
  }

  /** Play base64 audio clip (data URL or raw base64) via HTML5 Audio with AudioContext fallback. */
  async playAudioBase64(audioBase64, mime = "audio/mpeg") {
    const raw = String(audioBase64 || "").trim();
    if (!raw) return false;
    this.stopListening();
    this._pauseHandsFree();

    const dataUrl = raw.startsWith("data:") ? raw : `data:${mime || "audio/mpeg"};base64,${raw}`;

    // Try HTML5 Audio first
    try {
      await new Promise((resolve, reject) => {
        const audio = new Audio(dataUrl);
        audio.playsInline = true;
        this.currentAudioEl = audio;
        let settled = false;
        const finish = (ok) => {
          if (settled) return;
          settled = true;
          this.currentAudioEl = null;
          this.speaking = false;
          this._emit("speak_end");
          this._resumeHandsFree(600);
          if (ok) resolve();
          else reject(new Error("HTML5 Audio playback failed"));
        };
        audio.onplay = () => {
          this.speaking = true;
          this._emit("speak_start", { text: "" });
        };
        audio.onended = () => finish(true);
        audio.onerror = () => finish(false);
        const p = audio.play();
        if (p && typeof p.catch === "function") {
          p.catch((err) => {
            if (!settled) {
              settled = true;
              this.currentAudioEl = null;
              reject(err);
            }
          });
        }
      });
      this.log("Audio: played base64 clip (HTML5 Audio)");
      return true;
    } catch (err) {
      this.log(`Audio: HTML5 Audio failed (${err.message}), trying AudioContext...`);
    }

    // Fallback: Web Audio decodeAudioData
    try {
      const ctx = this._ensureAudioContext();
      if (!ctx) return false;
      const b64 = dataUrl.includes(",") ? dataUrl.split(",")[1] : dataUrl;
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const audioBuf = await ctx.decodeAudioData(bytes.buffer.slice(0));
      await new Promise((resolve) => {
        const src = ctx.createBufferSource();
        src.buffer = audioBuf;
        src.connect(ctx.destination);
        this.speaking = true;
        this._emit("speak_start", { text: "" });
        src.onended = () => {
          this.speaking = false;
          this._emit("speak_end");
          this._resumeHandsFree(600);
          resolve();
        };
        src.start(0);
      });
      this.log("Audio: played base64 clip (AudioContext)");
      return true;
    } catch (err) {
      this.speaking = false;
      this._emit("speak_end");
      this._resumeHandsFree(600);
      this.log(`Audio: AudioContext decode/play failed: ${err.message}`);
      return false;
    }
  }

  speak(text) {
    return new Promise((resolve) => {
      const clean = String(text || "").trim();
      if (!clean) {
        resolve();
        return;
      }
      if (!window.speechSynthesis) {
        this.log("TTS: window.speechSynthesis is not supported in this browser");
        resolve();
        return;
      }

      this.stopListening();
      this._pauseHandsFree();
      this._loadVoices();

      const synth = window.speechSynthesis;
      const voices = synth.getVoices() || [];
      const needCancel = Boolean(synth.speaking || synth.pending);

      if (needCancel) {
        try { synth.cancel(); } catch {}
      }

      const startSpeak = () => {
        try { synth.resume(); } catch {}

        const utter = new SpeechSynthesisUtterance(clean);
        if (this.preferredVoice) utter.voice = this.preferredVoice;
        utter.lang = (this.preferredVoice && this.preferredVoice.lang) || "en-US";
        utter.volume = 1;
        utter.rate = 1.02;
        utter.pitch = 1.06;

        this.log(`TTS: speak ("${clean.slice(0, 36)}") voices=${voices.length} voice=${utter.voice?.name || "default"}`);

        let finished = false;
        let safetyTimer = null;
        const done = (reason = "end") => {
          if (finished) return;
          finished = true;
          if (safetyTimer) clearTimeout(safetyTimer);
          this.speaking = false;
          this._emit("speak_end", { reason });
          this._resumeHandsFree(700);
          resolve();
        };

        utter.onstart = () => {
          this.speaking = true;
          this.log("TTS: onstart");
          this._emit("speak_start", { text: clean });
        };
        utter.onend = () => {
          this.log("TTS: onend");
          done("end");
        };
        utter.onerror = (ev) => {
          this.log(`TTS: onerror (${ev.error || "unknown"})`);
          done(`error:${ev.error || "unknown"}`);
        };

        // Safety timeout in case iOS Safari/WKWebView drops onend
        safetyTimer = setTimeout(() => {
          this.log("TTS: safety timeout reached (no onend fired)");
          done("timeout");
        }, Math.max(4500, clean.length * 115));

        try {
          synth.speak(utter);
        } catch (err) {
          this.log(`TTS: speak() threw: ${err.message}`);
          done("throw");
        }
      };

      // Never call cancel() and speak() in the same tick on iOS WebKit
      if (needCancel) {
        setTimeout(startSpeak, 70);
      } else {
        startSpeak();
      }
    });
  }

  stopSpeaking() {
    if (this.activeSource) {
      const src = this.activeSource;
      this.activeSource = null;
      try { src.stop(); } catch {}  // stop() fires onended, which resolves the playback promise
    }
    if (this.voiceAudioEl && this.voiceAudioEl !== this.currentAudioEl) {
      try { this.voiceAudioEl.pause(); } catch {}
    }
    if (this.currentAudioEl) {
      try {
        this.currentAudioEl.pause();
        this.currentAudioEl = null;
      } catch {}
    }
    if (window.speechSynthesis && (window.speechSynthesis.speaking || window.speechSynthesis.pending)) {
      try {
        window.speechSynthesis.cancel();
      } catch {}
    }
    if (this.speaking) {
      this.speaking = false;
      this._emit("speak_end");
    }
    this._resumeHandsFree(500);
  }
}
