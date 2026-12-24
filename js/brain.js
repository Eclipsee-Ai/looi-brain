/**
 * Grok Bot Brain Client
 * - Stores Webhook/Relay URL, Bearer Secret, and 40-char ntfy.sh reply_topic ONLY in localStorage.
 * - Subscribes to https://ntfy.sh/<reply_topic>/sse with auto-reconnect & request_id dedupe.
 * - Sends structured JSON payloads with last 6 turns of history + optional camera snapshot or voice clip.
 */

export const DEFAULT_WEBHOOK_URL =
  "https://looi-brain-relay.eclipsee-looi.workers.dev";

const LEGACY_DIRECT_WEBHOOK_URL =
  "https://api2.cursor.sh/automations/webhook/a87d5d9e-2825-5dee-81a4-5c84b663eef1";

const STORAGE_KEYS = {
  webhookUrl: "looi_brain_webhook_url",
  secret: "looi_brain_secret",
  replyTopic: "looi_brain_reply_topic",
  history: "looi_brain_history",
};

function randomTopic(len = 40) {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const prefix = "looi_";
  const bytes = new Uint8Array(len - prefix.length);
  crypto.getRandomValues(bytes);
  let out = prefix;
  for (let i = 0; i < bytes.length; i++) {
    out += chars[bytes[i] % chars.length];
  }
  return out;
}

function makeRequestId() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID().slice(0, 12);
  }
  return "req_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 7);
}

function extractJsonReply(rawText) {
  if (!rawText) return null;
  let text = String(rawText).trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {}
    }
  }
  return null;
}

export class GrokBrainClient extends EventTarget {
  constructor(logger = () => {}) {
    super();
    this.log = logger;

    let savedUrl = (localStorage.getItem(STORAGE_KEYS.webhookUrl) || "").trim();
    if (!savedUrl || savedUrl === LEGACY_DIRECT_WEBHOOK_URL || savedUrl.includes("api2.cursor.sh/automations/webhook/a87d5d9e-2825-5dee-81a4-5c84b663eef1")) {
      const wasLegacy = Boolean(savedUrl && savedUrl !== DEFAULT_WEBHOOK_URL);
      savedUrl = DEFAULT_WEBHOOK_URL;
      try {
        localStorage.setItem(STORAGE_KEYS.webhookUrl, savedUrl);
      } catch {}
      if (wasLegacy) {
        this.log("Brain: auto-migrated webhook URL to Cloudflare relay (saved secret preserved)");
      }
    }

    this.webhookUrl = savedUrl;
    this.secret = localStorage.getItem(STORAGE_KEYS.secret) || "";
    this.replyTopic = localStorage.getItem(STORAGE_KEYS.replyTopic) || "";
    if (!this.replyTopic || this.replyTopic.length < 24) {
      this.replyTopic = randomTopic(40);
      localStorage.setItem(STORAGE_KEYS.replyTopic, this.replyTopic);
    }

    this.history = [];
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEYS.history) || "[]");
      if (Array.isArray(saved)) this.history = saved.slice(-6);
    } catch {}

    this.es = null;
    this.sseConnected = false;
    this.reconnectTimer = null;
    this.reconnectDelay = 1500;
    this.seenRequests = new Set();
    this.pendingRequestId = null;
  }

  _emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  isConfigured() {
    return Boolean(this.webhookUrl && this.secret);
  }

  saveConfig({ webhookUrl, secret }) {
    this.webhookUrl = (webhookUrl || DEFAULT_WEBHOOK_URL).trim();
    this.secret = (secret || "").trim();
    localStorage.setItem(STORAGE_KEYS.webhookUrl, this.webhookUrl);
    localStorage.setItem(STORAGE_KEYS.secret, this.secret);
    this.log(`Brain: saved config (url=${this.webhookUrl})`);
    this.connectSSE();
  }

  regenerateTopic() {
    this.replyTopic = randomTopic(40);
    localStorage.setItem(STORAGE_KEYS.replyTopic, this.replyTopic);
    this.seenRequests.clear();
    this.log(`Brain: generated new reply topic ${this.replyTopic}`);
    this.connectSSE();
    return this.replyTopic;
  }

  pushHistory(role, text) {
    const clean = String(text || "").trim();
    if (!clean) return;
    this.history.push({ role, text: clean.slice(0, 400), ts: Date.now() });
    if (this.history.length > 6) this.history = this.history.slice(-6);
    try {
      localStorage.setItem(STORAGE_KEYS.history, JSON.stringify(this.history));
    } catch {}
  }

  connectSSE() {
    this.disconnectSSE();
    const url = `https://ntfy.sh/${encodeURIComponent(this.replyTopic)}/sse`;
    this.log("Brain SSE: connecting to ntfy.sh...");
    try {
      const es = new EventSource(url);
      this.es = es;

      es.onopen = () => {
        this.sseConnected = true;
        this.reconnectDelay = 1500;
        this.log("Brain SSE: connected");
        this._emit("status", { sseConnected: true, configured: this.isConfigured() });
      };

      es.onmessage = (event) => {
        this._handleNtfyEvent(event.data);
      };

      es.onerror = () => {
        this.sseConnected = false;
        this._emit("status", { sseConnected: false, configured: this.isConfigured() });
        this._scheduleReconnect();
      };
    } catch (err) {
      this.log(`Brain SSE error: ${err.message}`);
      this._scheduleReconnect();
    }
  }

  disconnectSSE() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.es) {
      try {
        this.es.close();
      } catch {}
      this.es = null;
    }
    this.sseConnected = false;
  }

  ensureConnected() {
    if (!this.es && !this.reconnectTimer) this.connectSSE();
  }

  _scheduleReconnect() {
    if (this.reconnectTimer) return;
    this.disconnectSSE();
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(15000, Math.round(this.reconnectDelay * 1.6));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectSSE();
    }, delay);
  }

  _handleNtfyEvent(rawData) {
    let envelope;
    try {
      envelope = JSON.parse(rawData);
    } catch {
      return;
    }
    if (envelope.event !== "message") return;
    const reply = extractJsonReply(envelope.message);
    if (!reply) {
      this.log(`Brain SSE: non-JSON message ignored: ${String(envelope.message).slice(0, 80)}`);
      return;
    }
    const reqId = reply.request_id || envelope.id;
    if (reqId && this.seenRequests.has(reqId)) return;
    if (reqId) {
      this.seenRequests.add(reqId);
      if (this.seenRequests.size > 60) {
        const first = this.seenRequests.values().next().value;
        this.seenRequests.delete(first);
      }
    }
    if (this.pendingRequestId === reqId) this.pendingRequestId = null;
    if (reply.say && !reply.stay_quiet) {
      this.pushHistory("looi", reply.say);
    }
    this.log(`Brain reply (${reqId}): quiet=${!!reply.stay_quiet} face=${reply.face || "-"} move=${reply.move || "-"} audio=${reply.audio_base64 ? "yes" : "no"}`);
    this._emit("reply", reply);
  }

  async sendTurn({
    trigger,
    userText = "",
    imageBase64 = null,
    audioBase64 = null,
    audioMime = null,
    sensors = {},
    mode = "respond",
    movementMode = "stay",
  }) {
    if (!this.isConfigured()) {
      throw new Error("Brain not configured yet. Open Setup (gear icon) and paste your Webhook Secret.");
    }
    const request_id = makeRequestId();
    this.pendingRequestId = request_id;
    if (userText) this.pushHistory("user", userText);

    const payload = {
      reply_topic: this.replyTopic,
      request_id,
      mode,
      movement_mode: movementMode,
      trigger,
      user_text: userText,
      image_base64: imageBase64 || null,
      audio_base64: audioBase64 || null,
      audio_mime: audioMime || null,
      sensors,
      recent_history: this.history.slice(-6),
    };

    const imgInfo = imageBase64 ? Math.round(imageBase64.length / 1024) + "KB" : "none";
    const audInfo = audioBase64 ? Math.round(audioBase64.length / 1024) + "KB" : "none";
    this.log(`Brain POST (${request_id}): trigger=${trigger} text="${userText.slice(0, 40)}" img=${imgInfo} aud=${audInfo}`);

    let resp;
    try {
      resp = await fetch(this.webhookUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      const hint = this.webhookUrl.includes("api2.cursor.sh")
        ? "Browser blocked direct POST (CORS). Switch Webhook URL to the Cloudflare relay in Setup."
        : `Network error: ${err.message}`;
      this.log(`Brain POST failed: ${hint}`);
      throw new Error(hint);
    }

    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      const msg = `Webhook HTTP ${resp.status}${txt ? ": " + txt.slice(0, 120) : ""}`;
      this.log(`Brain POST error: ${msg}`);
      throw new Error(msg);
    }

    this.log(`Brain POST accepted (HTTP ${resp.status}), waiting on ntfy SSE...`);
    return { request_id, status: resp.status };
  }
}
