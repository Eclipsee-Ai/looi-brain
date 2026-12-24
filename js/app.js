/**
 * LOOI Brain App Coordinator
 * Ties together BLE driver, 60fps Face, Camera/Mic/Voice, Grok Bot Brain,
 * Proactive mode, local safety/touch reflexes, and Setup UI.
 */

import { LooiBLE } from "./ble.js?v=1.5";
import { LooiFace } from "./face.js?v=1.5";
import { PhoneSensors } from "./sensors.js?v=1.5";
import { GrokBrainClient, DEFAULT_WEBHOOK_URL } from "./brain.js?v=1.5";

const $ = (id) => document.getElementById(id);

const SETTINGS_KEY = "looi_brain_settings";
const defaultSettings = {
  mode: "respond", // "respond" | "proactive"
  proactiveCooldownSec: 60,
  autoListen: false,
  subtitles: true,
  touchBrain: true,
  idleMoves: true,
  movementMode: "stay", // stay | explore | follow
  wakeWords: "hey grok, hey looi",
  handsFree: false,
  spinMs: 2100,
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
let lastTrackAt = 0;
let lastTrackSeenAt = 0;
let lastExploreAt = Date.now();
let trackingActive = false;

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
    movement_mode: settings.movementMode,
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

sensors.addEventListener("listen_start", (e) => {
  const recMode = e.detail?.mode === "recorder";
  $("btnTalk").classList.add("listening");
  $("micDot").className = "dot dot-green";
  $("micLabel").textContent = recMode ? "Recording… (tap to send)" : "Listening...";
  face.setEmotion("listening");
  ble.setLight(120);
});

sensors.addEventListener("mic_level", (e) => {
  const lvl = Number(e.detail?.level || 0);
  $("btnTalk").style.setProperty("--mic-level", String(lvl));
});

sensors.addEventListener("listen_audio", (e) => {
  $("btnTalk").classList.remove("listening");
  $("btnTalk").style.setProperty("--mic-level", "0");
  $("micDot").className = "dot dot-off";
  $("micLabel").textContent = "Tap to Talk";
  const { audioBase64, audioMime, durationMs } = e.detail || {};
  if (audioBase64) {
    const secs = Math.max(0.1, Math.round((durationMs || 0) / 100) / 10);
    showSubtitle("YOU", `[Voice clip ${secs}s — sending...]`, 8000);
    wakeBrain({
      trigger: "voice_audio",
      userText: "[Voice clip attached]",
      audioBase64,
      audioMime,
    });
  } else if (!busyThinking) {
    face.setEmotion("neutral");
  }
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
  if (settings.autoListen && !sleeping && !busyThinking && (sensors.speechSupported || sensors.canRecordAudio())) {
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

  if (r.movement_mode) setMovementMode(String(r.movement_mode).toLowerCase().trim(), "brain");

  if (r.stay_quiet) {
    log("Brain chose to stay quiet");
    face.setEmotion("neutral");
    ble.setLight("soft");
    return;
  }

  if (r.face) face.setEmotion(r.face, 7000);
  else face.setEmotion("happy", 5000);

  if (r.light) ble.setLight(r.light);
  if (r.move) ble.performMove(r.move, { spinMs: settings.spinMs });

  if (r.say) {
    showSubtitle("LOOI", r.say, 12000);
  }
  // v1.5: natural neural voice clip (URL) first, then embedded base64 clip, then built-in voice
  let played = false;
  if (r.audio_url) {
    played = await sensors.playAudioUrl(r.audio_url);
    if (!played) log("Audio: audio_url did not play, falling back");
  }
  if (!played && r.audio_base64) {
    played = await sensors.playAudioBase64(r.audio_base64, r.audio_mime);
  }
  if (!played && r.say) {
    await sensors.speak(r.say);
  }
});

async function wakeBrain({ trigger, userText, audioBase64 = null, audioMime = null }) {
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
      audioBase64,
      audioMime,
      sensors: buildSensorSnapshot(),
      mode: settings.mode,
      movementMode: settings.movementMode,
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

  // Stay / Follow: occasionally turn in place a little so it feels alive but stays put
  if (
    ble.connected &&
    ble.sensors.cliff.safe &&
    ble.sensors.docked &&
    settings.movementMode === "stay" &&
    !ble.busyMove &&
    Date.now() - lastTrackAt > 15000 &&
    Math.random() < 0.25
  ) {
    ble.performMove(Math.random() < 0.5 ? "turn_left" : "turn_right");
  }
}, 9000);

// Explore: periodic safe mini-wander
setInterval(() => {
  if (sleeping || busyThinking || sensors.listening || sensors.speaking) return;
  if (settings.movementMode !== "explore") return;
  if (!ble.connected || !ble.sensors.cliff.safe || !ble.sensors.docked || ble.busyMove) return;
  if (Date.now() - lastExploreAt < 25000) return;
  lastExploreAt = Date.now();
  const pick = ["wander_short", "turn_left", "turn_right", "wander_short", "look_up"][Math.floor(Math.random() * 5)];
  face.setEmotion("curious", 3000);
  log(`Explore: ${pick}`);
  ble.performMove(pick);
}, 5000);

// -------- UI Bindings --------
function firstInteractionUnlock() {
  sensors.unlockAudio();
  sensors.requestWakeLock();
}

$("faceCanvas").addEventListener("pointerdown", (e) => {
  firstInteractionUnlock();
  if (faceOnly) {
    // Pure Face mode: a tap only fades in the single floating Controls button
    showFaceControlsButton();
    return;
  }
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
  ble.stopTrackingDrive();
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
  $("inpWakeWords").value = settings.wakeWords || defaultSettings.wakeWords;
  $("inpSpin").value = String(settings.spinMs || 2100);
  $("lblSpin").textContent = `${settings.spinMs || 2100}ms`;
  $("brainTestResult").textContent = "";
  sensors.logCapabilities();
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
      movementMode: settings.movementMode,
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

$("inpWakeWords").addEventListener("change", (e) => {
  settings.wakeWords = e.target.value.trim() || defaultSettings.wakeWords;
  saveSettings();
  updateHandsFreeUI();
});
$("inpSpin").addEventListener("input", (e) => {
  settings.spinMs = Number(e.target.value);
  $("lblSpin").textContent = `${settings.spinMs}ms`;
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
    const manual = { manual: true, spinMs: settings.spinMs };
    switch (action) {
      case "head":
        face.setEmotion("curious", 2500);
        await ble.performMove("nod", manual);
        break;
      case "wiggle":
        face.setEmotion("happy", 2500);
        await ble.performMove("wiggle", manual);
        break;
      case "left":
        await ble.performMove("turn_left", manual);
        break;
      case "right":
        await ble.performMove("turn_right", manual);
        break;
      case "forward":
        await ble.performMove("lean_in", manual);
        break;
      case "back":
        await ble.performMove("back_up", manual);
        break;
      case "light":
        await ble.pulseLight(255, 650, 45);
        break;
      case "voice": {
        face.setEmotion("excited", 3500);
        sensors.logCapabilities();
        const chimeOk = sensors.chime();
        log(`Test Voice: WebAudio chime=${chimeOk ? "played" : "unavailable"}`);
        showSubtitle("LOOI", "Hey! My voice, face, and sensors are online!", 4500);
        await new Promise((r) => setTimeout(r, 280));
        await sensors.speak("Hey! My voice, face, and sensors are online!");
        break;
      }
      case "spin":
        face.setEmotion("excited", 3200);
        await ble.performMove("spin_happy", { manual: true, spinMs: settings.spinMs });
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


// ================= Movement Mode: Stay / Explore / Follow =================
const MOVE_MODES = ["stay", "explore", "follow"];

function updateMovementUI() {
  $("mvStay").classList.toggle("active", settings.movementMode === "stay");
  $("mvExplore").classList.toggle("active", settings.movementMode === "explore");
  $("mvFollow").classList.toggle("active", settings.movementMode === "follow");
  $("mvFollow").classList.toggle("mv-follow", settings.movementMode === "follow");
}

async function setMovementMode(mode, source = "tap") {
  if (!MOVE_MODES.includes(mode)) return;
  const changed = settings.movementMode !== mode;
  settings.movementMode = mode;
  saveSettings();
  ble.setMovementMode(mode);
  ble.stopTrackingDrive();
  updateMovementUI();
  if (changed) log(`Movement mode: ${mode} (${source})`);
  if ((mode === "follow" || mode === "stay") && !sensors.cameraActive) {
    // Camera lets LOOI see where you are so it can turn to face you
    await sensors.startCamera();
  }
  if (changed && source === "tap") {
    const msg = {
      stay: "Stay mode: I'll turn to face you, but stay in my spot.",
      explore: "Explore mode: I'll wander around safely.",
      follow: "Follow mode: I'll turn and roll toward you.",
    }[mode];
    showSubtitle("LOOI", msg, 3000);
    face.setEmotion(mode === "stay" ? "neutral" : "curious", 1800);
  }
}

$("mvStay").addEventListener("click", () => { firstInteractionUnlock(); setMovementMode("stay"); });
$("mvExplore").addEventListener("click", () => { firstInteractionUnlock(); setMovementMode("explore"); });
$("mvFollow").addEventListener("click", () => { firstInteractionUnlock(); setMovementMode("follow"); });

// Camera tracking: turn toward where motion is seen; Follow may also roll forward gently.
function stopTracking() {
  if (trackingActive) {
    trackingActive = false;
    ble.stopTrackingDrive();
  }
}

sensors.addEventListener("track", (e) => {
  if (sleeping) return;
  const mode = settings.movementMode;
  if (mode !== "stay" && mode !== "follow") return;
  if (!ble.connected || busyThinking || ble.busyMove || ble.cliffReflexActive) return;
  if (!ble.sensors.cliff.safe || !ble.sensors.docked) { stopTracking(); return; }
  const now = Date.now();
  // Don't chase the room while LOOI itself is turning from a choreography
  lastTrackSeenAt = now;
  const x = e.detail.gazeX; // -1 left .. +1 right (mirrored to user's view)
  let turn = 0;
  let speed = 0;
  if (Math.abs(x) > 0.22) {
    // gazeX > 0 means motion on the right side of the screen -> turn right (negative turn byte)
    turn = -Math.sign(x) * Math.round(42 + Math.min(1, Math.abs(x)) * 22);
    lastTrackAt = now;
  } else if (mode === "follow" && !e.detail.near && e.detail.score < 0.3) {
    // Centered but small/far: creep forward gently (Follow only, cliff-clear)
    speed = 32;
    lastTrackAt = now;
  }
  if (turn !== 0 || speed !== 0) {
    trackingActive = true;
    ble.setTrackingDrive(speed, turn);
  } else {
    stopTracking();
  }
});

sensors.addEventListener("track_lost", () => stopTracking());

// Safety net: stop tracking wheels shortly after motion stops
setInterval(() => {
  if (trackingActive && Date.now() - lastTrackSeenAt > 700) stopTracking();
}, 250);

ble.addEventListener("cliff_reflex", () => { trackingActive = false; });
ble.addEventListener("dock", (e) => { if (!e.detail.docked) trackingActive = false; });

// ================= Full Screen + Face-Only Mode =================
let faceOnly = false;
let peekTimer = null;

function nativeFsElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || null;
}

async function enterNativeFullscreen() {
  const el = document.documentElement;
  try {
    if (nativeFsElement()) return;
    if (typeof el.requestFullscreen === "function") {
      await el.requestFullscreen({ navigationUI: "hide" });
    } else if (typeof el.webkitRequestFullscreen === "function") {
      el.webkitRequestFullscreen();
    }
  } catch {
    // iPhone browsers often don't allow page fullscreen; Face-Only mode still hides the app's own bars
  }
}

async function exitNativeFullscreen() {
  try {
    if (!nativeFsElement()) return;
    if (typeof document.exitFullscreen === "function") await document.exitFullscreen();
    else if (typeof document.webkitExitFullscreen === "function") document.webkitExitFullscreen();
  } catch {}
}

function setFaceOnly(on) {
  faceOnly = on;
  document.body.classList.toggle("face-only", on);
  document.body.classList.remove("fs-peek");
  hideFaceControlsButton();
  if (peekTimer) { clearTimeout(peekTimer); peekTimer = null; }
  window.scrollTo(0, 0);
  log(on ? "Face-Only / Full Screen ON" : "Face-Only / Full Screen OFF");
}

function showFaceControlsButton() {
  if (!faceOnly) return;
  document.body.classList.add("fs-controls");
  const b = $("btnFaceControls");
  b.setAttribute("aria-hidden", "false");
  b.removeAttribute("tabindex");
  if (peekTimer) clearTimeout(peekTimer);
  peekTimer = setTimeout(() => {
    hideFaceControlsButton();
    peekTimer = null;
  }, 4000);
}

function hideFaceControlsButton() {
  document.body.classList.remove("fs-controls");
  const b = $("btnFaceControls");
  b.setAttribute("aria-hidden", "true");
  b.setAttribute("tabindex", "-1");
}

$("btnFullscreen").addEventListener("click", async () => {
  firstInteractionUnlock();
  setFaceOnly(true);
  await enterNativeFullscreen();
});

$("btnFaceControls").addEventListener("click", async (e) => {
  e.stopPropagation();
  // Bring back the full UI (top bar + bottom bar + captions)
  setFaceOnly(false);
  await exitNativeFullscreen();
});
$("btnFaceControls").addEventListener("pointerdown", (e) => e.stopPropagation());

// If the user leaves native fullscreen (e.g. gesture), also leave Face-Only mode
["fullscreenchange", "webkitfullscreenchange"].forEach((ev) => {
  document.addEventListener(ev, () => {
    if (!nativeFsElement() && faceOnly && wasNativeFs) setFaceOnly(false);
    wasNativeFs = !!nativeFsElement();
  });
});
let wasNativeFs = false;

// ================= Hands-Free "Hey Grok" wake word =================
let awaitingCommandUntil = 0;

function wakeWordList() {
  const raw = settings.wakeWords || defaultSettings.wakeWords;
  const list = raw.split(",").map((w) => normalizeSpeech(w)).filter(Boolean);
  return list.length ? list : ["hey grok", "hey looi"];
}

function normalizeSpeech(t) {
  return String(t || "")
    .toLowerCase()
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Common mis-hearings of the wake words on iOS dictation
const WAKE_ALIASES = {
  "hey grok": ["hey grok", "hey grock", "hey croc", "hey grog", "a grok", "hey brock", "hey g rock"],
  "hey looi": ["hey looi", "hey louie", "hey louis", "hey lui", "hey looey", "hey loo i", "hey loui"],
};

function findWake(text) {
  const t = normalizeSpeech(text);
  for (const w of wakeWordList()) {
    const variants = WAKE_ALIASES[w] || [w];
    for (const v of variants) {
      const idx = t.indexOf(v);
      if (idx >= 0 && idx <= 12) {
        const rest = t.slice(idx + v.length).replace(/^[,.!? ]+/, "").trim();
        return { wake: w, rest };
      }
    }
  }
  return null;
}

function updateHandsFreeUI(armed = false) {
  const btn = $("btnHandsFree");
  const on = !!settings.handsFree && sensors.handsFree;
  btn.classList.toggle("on", on && !armed);
  btn.classList.toggle("armed", on && armed);
  btn.setAttribute("aria-pressed", on ? "true" : "false");
  const first = wakeWordList()[0] || "hey grok";
  const name = first.replace(/\b\w/g, (c) => c.toUpperCase());
  $("hfDot").className = on ? "dot dot-green" : "dot dot-off";
  $("hfLabel").textContent = on ? (armed ? "Listening…" : `${name}: on`) : `${name}: off`;
}

function setHandsFree(on, announce = true) {
  settings.handsFree = !!on;
  saveSettings();
  if (on) {
    const ok = sensors.startHandsFree();
    if (!ok) {
      settings.handsFree = false;
      saveSettings();
      showSubtitle("MIC", sensors.srBlocked || sensors.isIOS ? "Bluefy blocks continuous wake-word; use Tap to Talk to record your voice!" : "Hands-free listening isn't available in this browser — use Tap to Talk or Type.", 6000);
    } else if (announce) {
      showSubtitle("LOOI", `Hands-free on. Say "${wakeWordList()[0]}" to talk to me.`, 4000);
    }
  } else {
    sensors.stopHandsFree();
  }
  updateHandsFreeUI();
}

$("btnHandsFree").addEventListener("click", () => {
  firstInteractionUnlock();
  sensors.chime();
  setHandsFree(!sensors.handsFree);
});

async function perkUpForCommand() {
  awaitingCommandUntil = Date.now() + 9000;
  face.setEmotion("listening");
  ble.pulseLight(230, 260, 90);
  sensors.chime();
  if (ble.connected) ble.setHeadDegrees(70, 4, 35);
  updateHandsFreeUI(true);
  showSubtitle("LOOI", "Yes? I'm listening…", 8000);
}

async function handleHandsFreePhrase(raw) {
  if (sleeping) return;
  const text = String(raw || "").trim();
  if (!text) return;
  const hit = findWake(text);
  const armed = Date.now() < awaitingCommandUntil;

  if (hit) {
    if (hit.rest && hit.rest.length > 1) {
      awaitingCommandUntil = 0;
      updateHandsFreeUI();
      showSubtitle("YOU", hit.rest, 8000);
      log(`Wake word heard -> "${hit.rest}"`);
      wakeBrain({ trigger: "voice", userText: hit.rest });
    } else {
      await perkUpForCommand();
    }
    return;
  }

  if (armed) {
    awaitingCommandUntil = 0;
    updateHandsFreeUI();
    showSubtitle("YOU", text, 8000);
    wakeBrain({ trigger: "voice", userText: text });
    return;
  }
  // Room chatter without the wake word: ignore
  log(`Hands-free ignored (no wake word): "${text.slice(0, 40)}"`);
}

sensors.addEventListener("hf_phrase", (e) => { handleHandsFreePhrase(e.detail.text); });

sensors.addEventListener("hf_heard", (e) => {
  if (sleeping) return;
  const hit = findWake(e.detail.text);
  if (hit || Date.now() < awaitingCommandUntil) {
    if (face.emotion !== "listening") face.setEmotion("listening");
    if (hit && hit.rest) showSubtitle("YOU", hit.rest, 0);
  }
});

sensors.addEventListener("hf_blocked", () => {
  settings.handsFree = false;
  saveSettings();
  updateHandsFreeUI();
  showSubtitle("MIC", "Bluefy blocks continuous wake-word; use Tap to Talk to record your voice!", 6000);
});

// If wake-only timed out, relax the face
setInterval(() => {
  if (awaitingCommandUntil && Date.now() > awaitingCommandUntil) {
    awaitingCommandUntil = 0;
    updateHandsFreeUI();
    if (!busyThinking && !sensors.speaking) face.setEmotion("neutral");
  }
}, 1000);

// ================= Brain readiness helpers =================
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    brain.ensureConnected();
    sensors.requestWakeLock();
    if (settings.handsFree && !sensors.handsFree) sensors.startHandsFree();
  }
});

// Init
updateModeUI();
if (!MOVE_MODES.includes(settings.movementMode)) settings.movementMode = "stay";
ble.setMovementMode(settings.movementMode);
updateMovementUI();
if (!settings.spinMs) settings.spinMs = 2100;
updateHandsFreeUI();
updateLightUI(0);
updateBrainPill();
brain.connectSSE();
log("LOOI Brain ready. Tap Connect LOOI in Bluefy or open Setup -> Test Body.");

// Log browser audio/mic capabilities on boot
sensors.logCapabilities();
