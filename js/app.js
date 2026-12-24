/**
 * LOOI Brain App Coordinator
 * Ties together BLE driver, 60fps Face, Camera/Mic/Voice, Grok Bot Brain,
 * Proactive mode, local safety/touch reflexes, and Setup UI.
 */

import { LooiBLE } from "./ble.js";
import { LooiFace } from "./face.js";
import { PhoneSensors } from "./sensors.js";
import { GrokBrainClient, DEFAULT_WEBHOOK_URL } from "./brain.js";

const $ = (id) => document.getElementById(id);

const SETTINGS_KEY = "looi_brain_settings";
const defaultSettings = {
  mode: "respond", // "respond" | "proactive"
  proactiveCooldownSec: 60,
  autoListen: false,
  subtitles: true,
  touchBrain: true,
  idleMoves: true,
};

function loadSettings() {
  try {
    return { ...defaultSettings, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") };
  } catch {
    return { ...defaultSettings };
  }
}

const settings = loadSettings();
function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {}
}

// Debug logger
const logLines = [];
function log(msg) {
  const ts = new Date().toTimeString().slice(0, 8);
  const line = `[${ts}] ${msg}`;
  logLines.push(line);
  if (logLines.length > 120) logLines.shift();
  const el = $("debugLog");
  if (el) {
    el.textContent = logLines.join("\n");
    el.scrollTop = el.scrollHeight;
  }
}

// Core modules
const face = new LooiFace($("faceCanvas"));
const ble = new LooiBLE(log);
const sensors = new PhoneSensors($("camVideo"), log);
const brain = new GrokBrainClient(log);

let sleeping = false;
let busyThinking = false;
let lastProactiveAt = 0;
let lastTouchAt = 0;
let lightCycleIndex = 0; // 0=off, 1=soft, 2=bright

// Subtitle helper
let subtitleHideTimer = null;
function showSubtitle(role, text, autoHideMs = 10000) {
  const bar = $("subtitleBar");
  if (!settings.subtitles || !text) {
    bar.classList.add("hidden");
    return;
  }
  $("subtitleRole").textContent = role;
  $("subtitleText").textContent = text;
  bar.classList.remove("hidden");
  if (subtitleHideTimer) clearTimeout(subtitleHideTimer);
  if (autoHideMs > 0) {
    subtitleHideTimer = setTimeout(() => bar.classList.add("hidden"), autoHideMs);
  }
}

function updateBrainPill() {
  const dot = $("brainDot");
  const label = $("brainLabel");
  dot.className = "dot";
  if (!brain.isConfigured()) {
    dot.classList.add("dot-off");
    label.textContent = "Brain · setup";
  } else if (brain.sseConnected) {
    dot.classList.add("dot-green");
    label.textContent = "Brain · ready";
  } else {
    dot.classList.add("dot-amber");
    label.textContent = "Brain · linking";
  }
}

function updateModeUI() {
  $("modeRespond").classList.toggle("active", settings.mode === "respond");
  $("modeProactive").classList.toggle("active", settings.mode === "proactive");
}

function updateLightUI(level) {
  const dot = $("lightDot");
  const label = $("lightLabel");
  dot.className = "bulb";
  if (level <= 0) {
    label.textContent = "Light · off";
  } else if (level < 160) {
    dot.classList.add("on");
    label.textContent = "Light · soft";
  } else {
    dot.classList.add("bright");
    label.textContent = "Light · bright";
  }
}

function buildSensorSnapshot() {
  return {
    ble_connected: ble.connected,
    battery_percent: ble.sensors.batteryPercent,
    external_power: ble.sensors.externalPower,
    cliff_safe: ble.sensors.cliff.safe,
    docked: ble.sensors.docked,
    room_brightness: Number(sensors.brightness.toFixed(2)),
    last_touch: ble.sensors.lastTouch ? ble.sensors.lastTouch.side : null,
  };
}

// -------- BLE Events --------
ble.addEventListener("connected", (e) => {
  $("bleDot").className = "dot dot-green";
  $("bleLabel").textContent = e.detail.name || "LOOI Connected";
  face.setEmotion("happy", 2400);
  ble.setLight("soft");
  ble.performMove("nod");
});

ble.addEventListener("disconnected", () => {
  $("bleDot").className = "dot dot-off";
  $("bleLabel").textContent = "Connect LOOI";
});

ble.addEventListener("battery", (e) => {
  const { percent, externalPower } = e.detail;
  if (typeof percent === "number") {
    $("battLabel").textContent = `${percent}%${externalPower ? " ⚡" : ""}`;
    $("battFill").style.width = `${Math.max(4, Math.min(100, percent))}%`;
    $("battFill").style.background = percent < 20 ? "#ff5a64" : percent < 40 ? "#ffb02e" : "#3dffb0";
    $("pillBattery").classList.remove("pill-muted");
  }
});

ble.addEventListener("light", (e) => updateLightUI(e.detail.level));

ble.addEventListener("cliff", (e) => {
  const safe = e.detail.safe;
  const pill = $("pillCliff");
  const dot = $("cliffDot");
  const lbl = $("cliffLabel");
  if (safe) {
    pill.className = "pill pill-safe";
    dot.className = "dot dot-green";
    lbl.textContent = "Cliff-Safe";
  } else {
    pill.className = "pill pill-edge";
    dot.className = "dot dot-amber";
    lbl.textContent = "EDGE!";
  }
});

ble.addEventListener("cliff_reflex", () => {
  face.setEmotion("edge_alert", 2600);
  showSubtitle("SAFETY", "Desk edge detected — stopped and backed away!", 3500);
});

ble.addEventListener("dock", (e) => {
  if (!e.detail.docked) {
    face.setEmotion("surprised", 2000);
    showSubtitle("LOOI", "Whoa, picked up! Wheels stopped.", 3000);
  }
});

ble.addEventListener("touch", (e) => {
  if (sleeping) return;
  const now = Date.now();
  if (now - lastTouchAt < 1400) return;
  lastTouchAt = now;

  const side = e.detail.side;
  face.setEmotion(side === "front" ? "love" : "happy", 2600);
  ble.pulseLight(220, 350, 50);
  ble.performMove("wiggle");
  showSubtitle("LOOI", `Felt a ${side} pat!`, 2500);

  if (settings.touchBrain && brain.isConfigured() && !busyThinking) {
    wakeBrain({ trigger: "touch", userText: `[User patted my ${side} side]` });
  }
});

// -------- Sensors Events --------
sensors.addEventListener("camera", (e) => {
  $("camDot").className = e.detail.active ? "dot dot-cyan" : "dot dot-off";
  $("camLabel").textContent = e.detail.active ? "Camera · on" : "Camera";
});

sensors.addEventListener("motion", (e) => {
  if (sleeping) return;
  // Subtle eye tracking toward movement
  face.setGaze(e.detail.gazeX * 0.75, 0);

  if (settings.mode !== "proactive" || busyThinking || sensors.listening || sensors.speaking) return;
  if (!brain.isConfigured()) return;

  const now = Date.now();
  if (now - lastProactiveAt < settings.proactiveCooldownSec * 1000) return;
  lastProactiveAt = now;

  log(`Proactive: motion score=${e.detail.score}, waking Grok Bot`);
  wakeBrain({
    trigger: "proactive_motion",
    userText: "[Proactive check: motion/scene change detected in front of camera. Decide whether to say something brief and natural or set stay_quiet: true.]",
  });
});

sensors.addEventListener("listen_start", () => {
  $("btnTalk").classList.add("listening");
  $("micDot").className = "dot dot-green";
  $("micLabel").textContent = "Listening...";
  face.setEmotion("listening");
  ble.setLight(120);
});

sensors.addEventListener("listen_interim", (e) => {
  if (e.detail.text) showSubtitle("YOU", e.detail.text, 0);
});

sensors.addEventListener("listen_error", (e) => {
  $("btnTalk").classList.remove("listening");
  $("micDot").className = "dot dot-off";
  $("micLabel").textContent = "Tap to Talk";
  if (!busyThinking) face.setEmotion("neutral");
  if (e.detail.error === "not-allowed" || e.detail.error === "service-not-allowed") {
    showSubtitle("MIC", "Mic permission blocked — tap Type to chat.", 4500);
    $("textForm").classList.remove("hidden");
  }
});

sensors.addEventListener("listen_end", (e) => {
  $("btnTalk").classList.remove("listening");
  $("micDot").className = "dot dot-off";
  $("micLabel").textContent = "Tap to Talk";
  const transcript = e.detail.transcript;
  if (transcript) {
    showSubtitle("YOU", transcript, 8000);
    wakeBrain({ trigger: "voice", userText: transcript });
  } else if (!busyThinking) {
    face.setEmotion("neutral");
  }
});

sensors.addEventListener("speech_unsupported", () => {
  showSubtitle("MIC", "Voice input unavailable here — use the Type bar below.", 5000);
  $("textForm").classList.remove("hidden");
  $("textInput").focus();
});

sensors.addEventListener("speak_start", () => face.setSpeaking(true));
sensors.addEventListener("speak_end", () => {
  face.setSpeaking(false);
  if (settings.autoListen && !sleeping && !busyThinking && sensors.speechSupported) {
    setTimeout(() => {
      if (!sleeping && !busyThinking && !sensors.speaking) sensors.startListening();
    }, 550);
  }
});

// -------- Brain Events --------
brain.addEventListener("status", updateBrainPill);

brain.addEventListener("reply", async (e) => {
  busyThinking = false;
  const r = e.detail;
  if (sleeping) return;

  if (r.stay_quiet) {
    log("Brain chose to stay quiet");
    face.setEmotion("neutral");
    ble.setLight("soft");
    return;
  }

  if (r.face) face.setEmotion(r.face, 7000);
  else face.setEmotion("happy", 5000);

  if (r.light) ble.setLight(r.light);
  if (r.move) ble.performMove(r.move);

  if (r.say) {
    showSubtitle("LOOI", r.say, 12000);
    await sensors.speak(r.say);
  }
});

async function wakeBrain({ trigger, userText }) {
  if (sleeping) return;
  if (!brain.isConfigured()) {
    face.setEmotion("curious", 2500);
    showSubtitle("SETUP", "Tap the gear icon to paste your Webhook Secret and connect Grok Bot.", 6000);
    return;
  }

  busyThinking = true;
  face.setEmotion("thinking");
  ble.setLight("soft");
  if (trigger === "voice" || trigger === "text") {
    ble.setHeadDegrees(66, 4, 35);
  }

  const snap = sensors.captureSnapshot();
  try {
    await brain.sendTurn({
      trigger,
      userText,
      imageBase64: snap,
      sensors: buildSensorSnapshot(),
      mode: settings.mode,
    });
    // Fallback timeout if no SSE reply arrives within 35s
    setTimeout(() => {
      if (busyThinking) {
        busyThinking = false;
        face.setEmotion("neutral");
        log("Brain: timed out waiting for reply");
      }
    }, 35000);
  } catch (err) {
    busyThinking = false;
    face.setEmotion("surprised", 2500);
    showSubtitle("BRAIN", err.message, 8000);
  }
}

// -------- Subtle Alive Idle Loop --------
setInterval(() => {
  if (sleeping || busyThinking || sensors.listening || sensors.speaking) return;
  if (!settings.idleMoves) return;

  // Gentle eye glance
  const gx = (Math.random() - 0.5) * 0.9;
  const gy = (Math.random() - 0.5) * 0.4;
  face.setGaze(gx, gy);

  // Occasional subtle head micro-movement when connected & cliff-safe
  if (ble.connected && ble.sensors.cliff.safe && Math.random() < 0.35) {
    const targetDeg = 46 + Math.round(Math.random() * 24);
    ble.setHeadDegrees(targetDeg, 4, 45);
  }
}, 9000);

// -------- UI Bindings --------
function firstInteractionUnlock() {
  sensors.unlockAudio();
  sensors.requestWakeLock();
}

$("faceCanvas").addEventListener("pointerdown", (e) => {
  firstInteractionUnlock();
  if (sleeping) {
    wakeFromSleep();
    return;
  }
  const rect = $("faceCanvas").getBoundingClientRect();
  const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  const ny = ((e.clientY - rect.top) / rect.height) * 2 - 1;
  face.setGaze(nx, ny);
  face.setEmotion("happy", 1200);
});

$("btnConnect").addEventListener("click", async () => {
  firstInteractionUnlock();
  if (ble.connected) {
    await ble.disconnect();
    return;
  }
  $("bleDot").className = "dot dot-amber";
  $("bleLabel").textContent = "Connecting...";
  try {
    await ble.connect();
  } catch (err) {
    $("bleDot").className = "dot dot-off";
    $("bleLabel").textContent = "Connect LOOI";
    log(`BLE connect failed: ${err.message}`);
    showSubtitle("BLE", err.message, 6000);
  }
});

$("btnLight").addEventListener("click", () => {
  firstInteractionUnlock();
  lightCycleIndex = (lightCycleIndex + 1) % 3;
  const levels = [0, 75, 255];
  ble.setLight(levels[lightCycleIndex]);
});

$("btnCam").addEventListener("click", async () => {
  firstInteractionUnlock();
  if (sensors.cameraActive) sensors.stopCamera();
  else await sensors.startCamera();
});

$("modeRespond").addEventListener("click", () => {
  firstInteractionUnlock();
  settings.mode = "respond";
  saveSettings();
  updateModeUI();
  log("Mode: Respond-Only");
});

$("modeProactive").addEventListener("click", async () => {
  firstInteractionUnlock();
  settings.mode = "proactive";
  saveSettings();
  updateModeUI();
  log("Mode: Proactive");
  if (!sensors.cameraActive) {
    await sensors.startCamera();
  }
});

$("btnTalk").addEventListener("click", () => {
  firstInteractionUnlock();
  if (sleeping) wakeFromSleep();
  if (sensors.listening) {
    sensors.stopListening();
  } else {
    sensors.startListening();
  }
});

$("btnTextToggle").addEventListener("click", () => {
  firstInteractionUnlock();
  $("textForm").classList.toggle("hidden");
  if (!$("textForm").classList.contains("hidden")) {
    $("textInput").focus();
  }
});

$("textForm").addEventListener("submit", (e) => {
  e.preventDefault();
  firstInteractionUnlock();
  const val = $("textInput").value.trim();
  if (!val) return;
  $("textInput").value = "";
  $("textForm").classList.add("hidden");
  showSubtitle("YOU", val, 8000);
  wakeBrain({ trigger: "text", userText: val });
});

function wakeFromSleep() {
  sleeping = false;
  ble.wake();
  $("btnStop").textContent = "■ Sleep / Stop";
  $("btnStop").classList.remove("sleeping");
  face.setEmotion("happy", 1500);
  ble.setLight("soft");
  log("Awake");
}

$("btnStop").addEventListener("click", async () => {
  firstInteractionUnlock();
  if (sleeping) {
    wakeFromSleep();
    return;
  }
  sleeping = true;
  busyThinking = false;
  sensors.stopListening();
  sensors.stopSpeaking();
  await ble.emergencyStop();
  face.setEmotion("sleepy");
  $("btnStop").textContent = "▶ Wake LOOI";
  $("btnStop").classList.add("sleeping");
  showSubtitle("LOOI", "Stopped & sleeping. Tap Wake LOOI when ready.", 4500);
});

// -------- Setup Modal --------
function openSetup() {
  firstInteractionUnlock();
  $("inpWebhookUrl").value = brain.webhookUrl || DEFAULT_WEBHOOK_URL;
  $("inpSecret").value = brain.secret || "";
  $("txtReplyTopic").textContent = brain.replyTopic;
  $("inpCooldown").value = String(settings.proactiveCooldownSec);
  $("lblCooldown").textContent = `${settings.proactiveCooldownSec}s`;
  $("chkAutoListen").checked = settings.autoListen;
  $("chkSubtitles").checked = settings.subtitles;
  $("chkTouchBrain").checked = settings.touchBrain;
  $("chkIdleMoves").checked = settings.idleMoves;
  $("brainTestResult").textContent = "";
  $("setupModal").classList.remove("hidden");
}

function closeSetup() {
  $("setupModal").classList.add("hidden");
}

$("btnSetup").addEventListener("click", openSetup);
$("btnBrainStatus").addEventListener("click", openSetup);
$("btnCloseSetup").addEventListener("click", closeSetup);
$("setupModal").addEventListener("click", (e) => {
  if (e.target === $("setupModal")) closeSetup();
});

$("btnSaveBrain").addEventListener("click", () => {
  brain.saveConfig({
    webhookUrl: $("inpWebhookUrl").value,
    secret: $("inpSecret").value,
  });
  updateBrainPill();
  const note = $("brainTestResult");
  note.className = "status-note ok";
  note.textContent = "Saved locally on this device and reconnected reply listener.";
});

$("btnRegenTopic").addEventListener("click", () => {
  const t = brain.regenerateTopic();
  $("txtReplyTopic").textContent = t;
});

$("btnPingBrain").addEventListener("click", async () => {
  const note = $("brainTestResult");
  brain.saveConfig({
    webhookUrl: $("inpWebhookUrl").value,
    secret: $("inpSecret").value,
  });
  note.className = "status-note";
  note.textContent = "Sending test ping to Grok Bot...";
  try {
    await brain.sendTurn({
      trigger: "test_ping",
      userText: "Hey LOOI! Quick connection test—say hi in one short sentence.",
      imageBase64: null,
      sensors: buildSensorSnapshot(),
      mode: settings.mode,
    });
    note.className = "status-note ok";
    note.textContent = "Ping accepted (HTTP 200)! Waiting for LOOI to reply over ntfy SSE...";
  } catch (err) {
    note.className = "status-note err";
    note.textContent = err.message;
  }
});

$("inpCooldown").addEventListener("input", (e) => {
  settings.proactiveCooldownSec = Number(e.target.value);
  $("lblCooldown").textContent = `${settings.proactiveCooldownSec}s`;
  saveSettings();
});

$("chkAutoListen").addEventListener("change", (e) => {
  settings.autoListen = e.target.checked;
  saveSettings();
});
$("chkSubtitles").addEventListener("change", (e) => {
  settings.subtitles = e.target.checked;
  if (!settings.subtitles) $("subtitleBar").classList.add("hidden");
  saveSettings();
});
$("chkTouchBrain").addEventListener("change", (e) => {
  settings.touchBrain = e.target.checked;
  saveSettings();
});
$("chkIdleMoves").addEventListener("change", (e) => {
  settings.idleMoves = e.target.checked;
  saveSettings();
});

$("btnClearLog").addEventListener("click", () => {
  logLines.length = 0;
  $("debugLog").textContent = "";
});

// Test Body buttons (work offline without webhook key)
document.querySelectorAll("[data-test]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    firstInteractionUnlock();
    const action = btn.getAttribute("data-test");
    if (sleeping) wakeFromSleep();
    log(`Test Body -> ${action}`);
    switch (action) {
      case "head":
        face.setEmotion("curious", 2500);
        await ble.performMove("nod");
        break;
      case "wiggle":
        face.setEmotion("happy", 2500);
        await ble.performMove("wiggle");
        break;
      case "light":
        await ble.pulseLight(255, 650, 45);
        break;
      case "voice":
        face.setEmotion("excited", 3500);
        showSubtitle("LOOI", "Hey! My voice, face, and sensors are online!", 4500);
        await sensors.speak("Hey! My voice, face, and sensors are online!");
        break;
      case "spin":
        face.setEmotion("excited", 2600);
        await ble.performMove("spin_happy");
        break;
      case "edge":
        face.setEmotion("edge_alert", 2600);
        showSubtitle("SAFETY", "Preview: Desk-edge reflex startled eyes + amber alert.", 3000);
        await ble.pulseLight(255, 350, 0);
        break;
    }
  });
});

// Safety halt on page hide / unload
document.addEventListener("visibilitychange", () => {
  if (document.hidden && ble.connected) {
    ble.cancelMoves();
    ble.setDrive(0, 0);
  }
});
window.addEventListener("pagehide", () => {
  if (ble.connected) ble.emergencyStop();
});

// Init
updateModeUI();
updateLightUI(0);
updateBrainPill();
brain.connectSSE();
log("LOOI Brain ready. Tap Connect LOOI in Bluefy or open Setup -> Test Body.");
