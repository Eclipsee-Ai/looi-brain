/**
 * On-phone Camera, Motion/Scene-Change Detection, Mic (SpeechRecognition),
 * Voice Output (SpeechSynthesis), and Screen Wake Lock ($0, browser-native).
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
    this.recognition = null;
    this.listening = false;

    // SpeechSynthesis
    this.ttsUnlocked = false;
    this.speaking = false;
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

  _loadVoices() {
    if (!window.speechSynthesis) return;
    const voices = window.speechSynthesis.getVoices() || [];
    if (!voices.length) return;
    this.preferredVoice =
      voices.find((v) => /en[-_](US|CA|GB)/i.test(v.lang) && /Samantha|Ava|Allison|Aaron|Nicky|Google US/i.test(v.name)) ||
      voices.find((v) => /^en/i.test(v.lang)) ||
      voices[0];
  }

  unlockAudio() {
    if (this.ttsUnlocked || !window.speechSynthesis) return;
    try {
      const u = new SpeechSynthesisUtterance("");
      u.volume = 0;
      window.speechSynthesis.speak(u);
      this.ttsUnlocked = true;
    } catch {}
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
            // Front camera is mirrored horizontally for natural left/right
            const cx = sumX / changedPixels;
            const normX = -((cx / w) * 2 - 1);
            const vSpan = maxY >= minY ? (maxY - minY + 1) / h : 0;
            // Rough near/far hint: a person close to the camera fills more of the frame vertically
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

  startListening() {
    if (this.listening) return true;
    if (!this.speechSupported) {
      this.log("Mic: SpeechRecognition not supported in this browser; use Type button.");
      this._emit("speech_unsupported");
      return false;
    }
    this.stopSpeaking();
    this._pauseHandsFree();

    try {
      const rec = new this.SpeechRecognitionCtor();
      rec.lang = "en-US";
      rec.interimResults = true;
      rec.continuous = false; // Safer on iOS WebKit / Bluefy
      rec.maxAlternatives = 1;

      let finalTranscript = "";

      rec.onstart = () => {
        this.listening = true;
        this._emit("listen_start");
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
        this.log(`Mic error: ${event.error}`);
        this.listening = false;
        this._emit("listen_error", { error: event.error });
      };

      rec.onend = () => {
        this.listening = false;
        const clean = finalTranscript.trim();
        this._emit("listen_end", { transcript: clean });
        this._resumeHandsFree(400);
      };

      this.recognition = rec;
      rec.start();
      return true;
    } catch (err) {
      this.log(`Mic start error: ${err.message}`);
      this.listening = false;
      this._emit("listen_error", { error: err.message });
      return false;
    }
  }

  stopListening() {
    if (this.recognition && this.listening) {
      try {
        this.recognition.stop();
      } catch {}
    }
    this.listening = false;
  }

  // ---------------- Hands-free wake-word listening ----------------
  startHandsFree() {
    if (!this.speechSupported) {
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
    rec.continuous = true; // iOS may still end sessions on silence; we restart below
    rec.maxAlternatives = 1;
    let finalText = "";
    let silenceTimer = null;
    const armSilence = () => {
      if (silenceTimer) clearTimeout(silenceTimer);
      silenceTimer = setTimeout(() => {
        // End the phrase after a short pause so commands are delivered promptly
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
      // iOS/Bluefy ends sessions after silence: gently restart while enabled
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
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!this.audioCtx) this.audioCtx = new AC();
      const ctx = this.audioCtx;
      if (ctx.state === "suspended") ctx.resume().catch(() => {});
      const t0 = ctx.currentTime;
      [[880, 0], [1318.5, 0.13]].forEach(([freq, dt]) => {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = "sine";
        o.frequency.value = freq;
        g.gain.setValueAtTime(0.0001, t0 + dt);
        g.gain.exponentialRampToValueAtTime(0.22, t0 + dt + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + dt + 0.16);
        o.connect(g).connect(ctx.destination);
        o.start(t0 + dt);
        o.stop(t0 + dt + 0.18);
      });
    } catch {}
  }

  speak(text) {
    return new Promise((resolve) => {
      const clean = String(text || "").trim();
      if (!clean || !window.speechSynthesis) {
        resolve();
        return;
      }
      this.stopListening();
      this._pauseHandsFree();
      try {
        window.speechSynthesis.cancel();
      } catch {}

      const utter = new SpeechSynthesisUtterance(clean);
      if (this.preferredVoice) utter.voice = this.preferredVoice;
      utter.rate = 1.03;
      utter.pitch = 1.08;

      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        this.speaking = false;
        this._emit("speak_end");
        this._resumeHandsFree(700);
        resolve();
      };

      utter.onstart = () => {
        this.speaking = true;
        this._emit("speak_start", { text: clean });
      };
      utter.onend = done;
      utter.onerror = done;

      // Safety timeout in case iOS Safari drops onend
      setTimeout(done, Math.max(4000, clean.length * 110));

      try {
        window.speechSynthesis.speak(utter);
      } catch {
        done();
      }
    });
  }

  stopSpeaking() {
    if (window.speechSynthesis) {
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
