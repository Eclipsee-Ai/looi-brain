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

        if (this.prevGray) {
          let changedPixels = 0;
          let sumX = 0;
          for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
              const idx = y * w + x;
              if (Math.abs(gray[idx] - this.prevGray[idx]) > 24) {
                changedPixels++;
                sumX += x;
              }
            }
          }
          const score = changedPixels / (w * h);
          if (score > 0.045) {
            // Front camera is mirrored horizontally for natural gaze
            const normX = -(((sumX / changedPixels) / w) * 2 - 1);
            this._emit("motion", {
              score: Number(score.toFixed(3)),
              gazeX: Math.max(-1, Math.min(1, normX)),
              brightness: Number(this.brightness.toFixed(2)),
            });
          }
        }
        this.prevGray = gray;
      } catch {}
    }, 1500);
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

  speak(text) {
    return new Promise((resolve) => {
      const clean = String(text || "").trim();
      if (!clean || !window.speechSynthesis) {
        resolve();
        return;
      }
      this.stopListening();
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
  }
}
