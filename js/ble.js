/**
 * LOOI Robot Web Bluetooth Driver (Bluefy iOS + Desktop Chrome compatible)
 * Implements dual-handshake (GrinZero live-verified first, community fallback),
 * stepped FED1 head control, 35ms FED0 heartbeat, FED8 battery polling,
 * FED9 sensor decoding, instant cliff/undock reflexes, and expressive moves.
 */

export const LOOI_SERVICE_UUID = "000000ff-0000-1000-8000-00805f9b34fb";

export const CHAR_UUIDS = Object.freeze({
  drive: "0000fed0-0000-1000-8000-00805f9b34fb",
  head: "0000fed1-0000-1000-8000-00805f9b34fb",
  light: "0000fed2-0000-1000-8000-00805f9b34fb",
  sensorNotify: "0000fed5-0000-1000-8000-00805f9b34fb",
  power: "0000fed8-0000-1000-8000-00805f9b34fb",
  dockNotify: "0000fed9-0000-1000-8000-00805f9b34fb",
  handshakeControl: "0000feda-0000-1000-8000-00805f9b34fb",
  handshakeData: "0000fef0-0000-1000-8000-00805f9b34fb",
});

const HEARTBEAT_MS = 35;
const BLUEFY_STEP_DELAY_MS = 350;
const BATTERY_POLL_MS = 30000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function toSignedByte(n) {
  const clamped = Math.max(-127, Math.min(127, Math.round(n)));
  return (clamped + 256) & 0xff;
}

function makeDriveBytes(speed, turn) {
  return new Uint8Array([toSignedByte(speed), toSignedByte(turn)]);
}

function makeInitTimeBytes(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const ascii = `A${date.getFullYear()} ${pad(date.getMonth() + 1)} ${pad(date.getDate())} ${pad(date.getHours())} ${pad(date.getMinutes())} ${pad(date.getSeconds())}`;
  const out = new Uint8Array(ascii.length);
  for (let i = 0; i < ascii.length; i++) out[i] = ascii.charCodeAt(i);
  return out;
}

function headDegreesToByte(degrees) {
  const angle = Math.max(25, Math.min(85, degrees));
  if (angle >= 55) {
    return Math.round(((85 - angle) * 0x87) / 30);
  }
  return 0x87 + Math.round(((55 - angle) * (0xff - 0x87)) / 30);
}

function bytesToHex(arr) {
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join(" ");
}

export class LooiBLE extends EventTarget {
  constructor(logger = () => {}) {
    super();
    this.log = logger;
    this.device = null;
    this.server = null;
    this.service = null;
    this.chars = {};
    this.connected = false;

    this.driveSpeed = 0;
    this.driveTurn = 0;
    this.headDegrees = 55;
    this.lightLevel = 0;

    this.heartbeatTimer = null;
    this.batteryTimer = null;
    this.heartbeatPaused = false;
    this.writeInFlight = false;

    this.moveToken = 0;
    this.isSleeping = false;
    this.cliffReflexActive = false;

    this.sensors = {
      batteryPercent: null,
      externalPower: false,
      cliff: { fl: 1, fr: 1, rl: 1, rr: 1, safe: true },
      docked: true,
      lastTouch: null,
      imu: { a: 0, b: 0 },
    };

    this._onDisconnected = this._onDisconnected.bind(this);
    this._onFed9 = this._onFed9.bind(this);
    this._onFed5 = this._onFed5.bind(this);
  }

  static isSupported() {
    return typeof navigator !== "undefined" && !!navigator.bluetooth;
  }

  _emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  async _writeNoResponse(char, bytes) {
    if (!char) return;
    if (typeof char.writeValueWithoutResponse === "function") {
      try {
        await char.writeValueWithoutResponse(bytes);
        return;
      } catch (err) {
        if (typeof char.writeValue === "function") {
          await char.writeValue(bytes);
          return;
        }
        throw err;
      }
    }
    if (typeof char.writeValue === "function") {
      await char.writeValue(bytes);
    } else if (typeof char.writeValueWithResponse === "function") {
      await char.writeValueWithResponse(bytes);
    }
  }

  async _writeWithResponse(char, bytes) {
    if (!char) return;
    if (typeof char.writeValueWithResponse === "function") {
      try {
        await char.writeValueWithResponse(bytes);
        return;
      } catch (err) {
        if (typeof char.writeValue === "function") {
          await char.writeValue(bytes);
          return;
        }
        throw err;
      }
    }
    if (typeof char.writeValue === "function") {
      await char.writeValue(bytes);
    } else if (typeof char.writeValueWithoutResponse === "function") {
      await char.writeValueWithoutResponse(bytes);
    }
  }

  async connect() {
    if (!LooiBLE.isSupported()) {
      throw new Error("Web Bluetooth is not available in this browser. Open this page in Bluefy on iPhone (or Chrome on desktop).");
    }

    this.log("BLE: scanning for LOOI...");
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: "LOOI" }],
      optionalServices: [LOOI_SERVICE_UUID],
    });

    this.device = device;
    device.addEventListener("gattserverdisconnected", this._onDisconnected);

    this.log(`BLE: connecting to ${device.name || "LOOI"}...`);
    this.server = await device.gatt.connect();
    await sleep(BLUEFY_STEP_DELAY_MS);

    this.service = await this.server.getPrimaryService(LOOI_SERVICE_UUID);
    await sleep(BLUEFY_STEP_DELAY_MS);

    // Resolve characteristics gracefully
    this.chars = {};
    for (const [key, uuid] of Object.entries(CHAR_UUIDS)) {
      try {
        this.chars[key] = await this.service.getCharacteristic(uuid);
      } catch {
        this.log(`BLE: optional char ${key} not found`);
      }
    }
    if (!this.chars.drive || !this.chars.handshakeControl) {
      throw new Error("Connected device is missing required LOOI characteristics (FED0/FEDA).");
    }
    await sleep(BLUEFY_STEP_DELAY_MS);

    // Handshake: try GrinZero live-verified sequence first, then community fallback
    let handshakeOk = false;
    try {
      await this._handshakeGrinZero();
      handshakeOk = true;
      this.log("BLE: GrinZero handshake succeeded");
    } catch (err) {
      this.log(`BLE: GrinZero handshake failed (${err.message}), trying fallback...`);
      await sleep(250);
      await this._handshakeCommunity();
      handshakeOk = true;
      this.log("BLE: community fallback handshake succeeded");
    }

    if (!handshakeOk) throw new Error("LOOI handshake failed.");

    this.connected = true;
    this.isSleeping = false;
    this.driveSpeed = 0;
    this.driveTurn = 0;

    await this._writeNoResponse(this.chars.drive, makeDriveBytes(0, 0));
    this._startHeartbeat();
    await this.readBattery().catch(() => {});
    this._startBatteryPolling();

    this._emit("connected", { name: device.name || "LOOI" });
    return device.name || "LOOI";
  }

  async _subscribe(char, handler, label) {
    if (!char) return;
    try {
      char.addEventListener("characteristicvaluechanged", handler);
      await char.startNotifications();
      this.log(`BLE: subscribed ${label}`);
      await sleep(BLUEFY_STEP_DELAY_MS);
    } catch (err) {
      this.log(`BLE: ${label} notify skipped (${err.message})`);
    }
  }

  async _handshakeGrinZero() {
    if (!this.chars.handshakeData) {
      throw new Error("FEF0 missing");
    }
    await this._subscribe(this.chars.dockNotify, this._onFed9, "FED9");
    await this._writeWithResponse(this.chars.handshakeControl, new Uint8Array([0x03]));
    await sleep(180);
    await this._writeWithResponse(this.chars.handshakeData, makeInitTimeBytes());
    await sleep(180);
    await this._writeWithResponse(this.chars.handshakeControl, new Uint8Array([0x81, 0x01]));
    await sleep(180);
  }

  async _handshakeCommunity() {
    await this._writeWithResponse(this.chars.handshakeControl, new Uint8Array([0x01]));
    await sleep(200);
    await this._subscribe(this.chars.sensorNotify, this._onFed5, "FED5");
    await this._subscribe(this.chars.dockNotify, this._onFed9, "FED9");
    await this._writeWithResponse(this.chars.handshakeControl, new Uint8Array([0x03]));
    await sleep(200);
  }

  async disconnect() {
    this.cancelMoves();
    this.driveSpeed = 0;
    this.driveTurn = 0;
    try {
      if (this.connected && this.chars.drive) {
        await this._writeNoResponse(this.chars.drive, makeDriveBytes(0, 0));
      }
    } catch {}
    this._stopHeartbeat();
    this._stopBatteryPolling();
    try {
      if (this.device && this.device.gatt.connected) {
        this.device.gatt.disconnect();
      }
    } catch {}
    this._onDisconnected();
  }

  _onDisconnected() {
    const wasConnected = this.connected;
    this.connected = false;
    this.driveSpeed = 0;
    this.driveTurn = 0;
    this._stopHeartbeat();
    this._stopBatteryPolling();
    this.cancelMoves();
    if (wasConnected) {
      this.log("BLE: disconnected");
      this._emit("disconnected");
    }
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this.heartbeatTimer = setInterval(async () => {
      if (!this.connected || this.heartbeatPaused || this.writeInFlight || !this.chars.drive) return;
      this.writeInFlight = true;
      try {
        const s = this.isSleeping ? 0 : this.driveSpeed;
        const t = this.isSleeping ? 0 : this.driveTurn;
        await this._writeNoResponse(this.chars.drive, makeDriveBytes(s, t));
      } catch (err) {
        // Ignore transient GATT busy errors on Bluefy
      } finally {
        this.writeInFlight = false;
      }
    }, HEARTBEAT_MS);
  }

  _stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  _startBatteryPolling() {
    this._stopBatteryPolling();
    this.batteryTimer = setInterval(() => {
      if (this.connected) this.readBattery().catch(() => {});
    }, BATTERY_POLL_MS);
  }

  _stopBatteryPolling() {
    if (this.batteryTimer) {
      clearInterval(this.batteryTimer);
      this.batteryTimer = null;
    }
  }

  async _withPausedHeartbeat(fn) {
    this.heartbeatPaused = true;
    await sleep(HEARTBEAT_MS * 2);
    try {
      return await fn();
    } finally {
      this.heartbeatPaused = false;
    }
  }

  async readBattery() {
    if (!this.connected || !this.chars.power) return null;
    const val = await this._withPausedHeartbeat(() => this.chars.power.readValue());
    if (val && val.byteLength >= 2) {
      this.sensors.batteryPercent = val.getUint8(0);
      this.sensors.externalPower = val.getUint8(1) === 1;
      this._emit("battery", {
        percent: this.sensors.batteryPercent,
        externalPower: this.sensors.externalPower,
      });
      return this.sensors;
    }
    return null;
  }

  async setLight(levelOrMode) {
    let level = 0;
    if (typeof levelOrMode === "number") {
      level = Math.max(0, Math.min(255, Math.round(levelOrMode)));
    } else if (typeof levelOrMode === "string") {
      const m = levelOrMode.toLowerCase();
      if (m === "off" || m === "none") level = 0;
      else if (m === "soft" || m === "dim" || m === "pulse") level = 64;
      else if (m === "on" || m === "medium") level = 150;
      else if (m === "bright" || m === "flash" || m === "max") level = 255;
      else level = 80;
    }
    this.lightLevel = level;
    this._emit("light", { level });
    if (!this.connected || !this.chars.light) return;
    try {
      await this._withPausedHeartbeat(() =>
        this._writeWithResponse(this.chars.light, new Uint8Array([level]))
      );
    } catch (err) {
      this.log(`BLE: light write err: ${err.message}`);
    }
  }

  async pulseLight(peak = 200, durationMs = 450, returnLevel = 40) {
    await this.setLight(peak);
    await sleep(durationMs);
    await this.setLight(returnLevel);
  }

  async setHeadDegrees(targetDegrees, steps = 6, stepDelayMs = 45) {
    const clamped = Math.max(25, Math.min(85, targetDegrees));
    const start = this.headDegrees;
    this.headDegrees = clamped;
    if (!this.connected || !this.chars.head) return;
    const count = Math.max(1, steps);
    for (let i = 1; i <= count; i++) {
      const deg = start + ((clamped - start) * i) / count;
      const byte = headDegreesToByte(deg);
      try {
        await this._writeNoResponse(this.chars.head, new Uint8Array([byte]));
      } catch {}
      if (i < count) await sleep(stepDelayMs);
    }
  }

  setDrive(speed, turn) {
    if (this.isSleeping || (!this.sensors.cliff.safe && speed > 0)) {
      this.driveSpeed = 0;
      this.driveTurn = 0;
      return;
    }
    this.driveSpeed = Math.max(-90, Math.min(90, Math.round(speed)));
    this.driveTurn = Math.max(-90, Math.min(90, Math.round(turn)));
  }

  cancelMoves() {
    this.moveToken++;
    this.driveSpeed = 0;
    this.driveTurn = 0;
  }

  async emergencyStop() {
    this.cancelMoves();
    this.isSleeping = true;
    if (this.connected && this.chars.drive) {
      for (let i = 0; i < 3; i++) {
        try {
          await this._writeNoResponse(this.chars.drive, makeDriveBytes(0, 0));
        } catch {}
        await sleep(30);
      }
    }
    await this.setLight(0);
    this.log("BLE: EMERGENCY STOP");
  }

  wake() {
    this.isSleeping = false;
  }

  async _driveFor(speed, turn, ms, token) {
    if (token !== this.moveToken || this.isSleeping) return false;
    this.setDrive(speed, turn);
    const step = 40;
    let elapsed = 0;
    while (elapsed < ms) {
      await sleep(step);
      elapsed += step;
      if (token !== this.moveToken || this.isSleeping) {
        this.driveSpeed = 0;
        this.driveTurn = 0;
        return false;
      }
    }
    this.driveSpeed = 0;
    this.driveTurn = 0;
    return true;
  }

  /**
   * Safe named movement choreography. AI can only request named moves,
   * never arbitrary BLE bytes.
   */
  async performMove(name) {
    if (!name || name === "none" || this.isSleeping) return;
    if (!this.sensors.cliff.safe && !name.startsWith("look_") && name !== "nod") {
      this.log(`BLE: blocked move "${name}" because cliff sensor is active`);
      return;
    }
    const token = ++this.moveToken;
    this.log(`BLE: move -> ${name}`);

    switch (name) {
      case "look_up":
        await this.setHeadDegrees(80, 6, 40);
        break;
      case "look_down":
        await this.setHeadDegrees(32, 6, 40);
        break;
      case "look_center":
        await this.setHeadDegrees(55, 5, 40);
        break;
      case "nod":
        await this.setHeadDegrees(36, 4, 35);
        if (token !== this.moveToken) return;
        await this.setHeadDegrees(70, 5, 35);
        if (token !== this.moveToken) return;
        await this.setHeadDegrees(40, 4, 35);
        if (token !== this.moveToken) return;
        await this.setHeadDegrees(58, 4, 35);
        break;
      case "wiggle":
        if (!(await this._driveFor(0, 48, 220, token))) return;
        if (!(await this._driveFor(0, -48, 240, token))) return;
        if (!(await this._driveFor(0, 44, 200, token))) return;
        await this._driveFor(0, -40, 180, token);
        break;
      case "spin_happy":
        await this.setHeadDegrees(74, 4, 35);
        if (!(await this._driveFor(0, 62, 680, token))) return;
        await this._driveFor(0, -62, 680, token);
        await this.setHeadDegrees(58, 4, 35);
        break;
      case "lean_in":
        await this.setHeadDegrees(68, 4, 35);
        await this._driveFor(34, 0, 320, token);
        break;
      case "back_up":
        await this._driveFor(-36, 0, 380, token);
        break;
      case "turn_left":
        await this._driveFor(0, 46, 380, token);
        break;
      case "turn_right":
        await this._driveFor(0, -46, 380, token);
        break;
      case "wander_short":
        if (!(await this._driveFor(28, 18, 520, token))) return;
        await sleep(160);
        if (token !== this.moveToken) return;
        await this.setHeadDegrees(68, 4, 35);
        await this._driveFor(0, -38, 360, token);
        await this.setHeadDegrees(55, 4, 35);
        break;
      default:
        this.log(`BLE: unknown move "${name}" ignored`);
    }
    if (token === this.moveToken) {
      this.driveSpeed = 0;
      this.driveTurn = 0;
    }
  }

  _onFed5(event) {
    const dv = event.target.value;
    if (!dv || dv.byteLength === 0) return;
    const bytes = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
    this.log(`FED5: ${bytesToHex(bytes)}`);
  }

  _onFed9(event) {
    const dv = event.target.value;
    if (!dv || dv.byteLength === 0) return;
    const bytes = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
    const kind = bytes[0];

    if (kind === 0x01 && bytes.length >= 5) {
      const fl = bytes[1];
      const fr = bytes[2];
      const rl = bytes[3];
      const rr = bytes[4];
      const safe = fl === 1 && fr === 1 && rl === 1 && rr === 1;
      const prevSafe = this.sensors.cliff.safe;
      this.sensors.cliff = { fl, fr, rl, rr, safe };
      this._emit("cliff", { ...this.sensors.cliff });

      if (!safe && prevSafe) {
        this._triggerCliffReflex({ fl, fr, rl, rr });
      }
      return;
    }

    if (kind === 0x05) {
      this.sensors.docked = true;
      this.log("FED9: phone docked");
      this._emit("dock", { docked: true });
      return;
    }

    if (kind === 0x06) {
      this.sensors.docked = false;
      this.cancelMoves();
      this.driveSpeed = 0;
      this.driveTurn = 0;
      if (this.connected && this.chars.drive) {
        this._writeNoResponse(this.chars.drive, makeDriveBytes(0, 0)).catch(() => {});
      }
      this.log("FED9: phone removed -> wheels halted");
      this._emit("dock", { docked: false });
      return;
    }

    if (kind === 0x09 && bytes.length >= 2) {
      if (bytes[1] === 0x01) {
        this.sensors.lastTouch = { side: "left", ts: Date.now() };
        this.log("FED9: left touch");
        this._emit("touch", { side: "left" });
      }
      return;
    }

    if (kind === 0x0a && bytes.length >= 2) {
      if (bytes[1] === 0x01) {
        this.sensors.lastTouch = { side: "right", ts: Date.now() };
        this.log("FED9: right touch");
        this._emit("touch", { side: "right" });
      }
      return;
    }

    if (kind === 0x12) {
      this.sensors.lastTouch = { side: "front", ts: Date.now() };
      this.log("FED9: front touch");
      this._emit("touch", { side: "front" });
      return;
    }

    if (kind === 0x0b && bytes.length >= 2) {
      this.sensors.externalPower = bytes[1] === 0x01;
      this._emit("battery", {
        percent: this.sensors.batteryPercent,
        externalPower: this.sensors.externalPower,
      });
      return;
    }

    if (kind === 0x02 && bytes.length >= 3) {
      const a = bytes[1] > 127 ? bytes[1] - 256 : bytes[1];
      const b = bytes[2] > 127 ? bytes[2] - 256 : bytes[2];
      this.sensors.imu = { a, b };
      return;
    }
  }

  /**
   * Instant local desk-edge reflex:
   * Immediately halts wheels in milliseconds without waiting on the AI,
   * backs away gently if front sensors triggered, turns away from the edge,
   * and flashes the headlight.
   */
  async _triggerCliffReflex({ fl, fr, rl, rr }) {
    this.cancelMoves();
    this.driveSpeed = 0;
    this.driveTurn = 0;
    if (this.connected && this.chars.drive) {
      this._writeNoResponse(this.chars.drive, makeDriveBytes(0, 0)).catch(() => {});
    }

    if (this.cliffReflexActive || this.isSleeping) return;
    this.cliffReflexActive = true;
    const token = ++this.moveToken;
    this.log(`SAFETY: CLIFF TRIGGERED (FL=${fl} FR=${fr} RL=${rl} RR=${rr})`);
    this._emit("cliff_reflex", { fl, fr, rl, rr });

    try {
      // Flash light twice
      this.setLight(255);
      await sleep(110);

      const frontTriggered = fl === 0 || fr === 0;
      const rearSafe = rl === 1 && rr === 1;

      if (frontTriggered && rearSafe) {
        // Gently back up away from desk edge
        this.driveSpeed = -42;
        this.driveTurn = 0;
        await sleep(340);
        this.driveSpeed = 0;
        await sleep(60);

        // Turn away from whichever front side saw the edge
        const turnDir = fl === 0 && fr === 1 ? -52 : 52;
        this.driveTurn = turnDir;
        await sleep(380);
        this.driveTurn = 0;
      }

      if (token === this.moveToken) {
        this.driveSpeed = 0;
        this.driveTurn = 0;
      }
      await this.setLight(40);
    } finally {
      this.cliffReflexActive = false;
    }
  }
}
