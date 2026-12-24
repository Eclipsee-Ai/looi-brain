# LOOI Brain

A $0, phone-only custom takeover web app for the LOOI desktop robot, built to run on an iPhone inside the free **Bluefy** Web Bluetooth browser and talk to a Grok Bot webhook brain.

## Features
- **Expressive 60fps robot face** designed for landscape iPhone docking: glowing cyan animated eyes with blinking, breathing, gaze tracking, and 11 distinct states (`neutral`, `happy`, `curious`, `excited`, `sleepy`, `sassy`, `surprised`, `thinking`, `love`, `listening`, `edge_alert`).
- **Direct LOOI BLE control**: wheels (`FED0`), stepped head tilt (`FED1`), headlight (`FED2`), battery (`FED8`), and live sensor telemetry (`FED9`), with dual-handshake support and Bluefy-friendly pacing.
- **Instant local safety & touch reflexes**:
  - Underside cliff sensors halt wheels in milliseconds, back away, turn from the edge, flash the light, and trigger amber startled eyes—no waiting on the AI.
  - Undocking/lifting the phone halts wheels immediately.
  - Side and front touches trigger instant happy reactions and wiggles.
- **Respond-Only & Proactive modes**:
  - **Respond-Only**: stays alive and attentive, speaks only when you talk or type to it.
  - **Proactive**: uses the front camera for lightweight motion/scene-change detection with a configurable cooldown to wake the AI with a fresh snapshot.
- **Offline Test Body panel**: test head tilt, wiggle, spin, light, and voice immediately before configuring any webhook key.

## Quick Start (iPhone)
1. Force-close the stock LOOI app so it releases Bluetooth.
2. Install the free **Bluefy – Web BLE Browser** app on iPhone.
3. Open **https://eclipsee-ai.github.io/looi-brain/** in Bluefy and rotate your phone to landscape on the LOOI dock.
4. Tap **Connect LOOI** and pick your LOOI base.
5. Open **Setup (gear icon)** to test motors/voice offline, or paste your Webhook Secret and Relay URL to connect the Grok Bot brain.

## CORS Relay (Optional / Recommended for GitHub Pages)
Browsers enforce CORS on cross-origin `POST` requests that include an `Authorization` header. If your browser blocks direct calls to the webhook URL, deploy `cloudflare-worker/worker.js` on Cloudflare Workers (free tier, no credit card) and paste your Worker URL into **Setup -> Webhook / Relay URL**.

## Privacy & Security
- Zero secrets are stored in this repository.
- Your webhook secret and generated `ntfy.sh` reply topic live only in your iPhone's `localStorage`.

---
Built by **Eclipsee** (`Eclipsee-Ai`).
