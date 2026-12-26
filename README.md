# FIZZL — Tilt Board

app-link:- https://board12-five.vercel.app/

A fast, tactile 3D-shaded wooden labyrinth game built for **FIZZL™**, an original fictional sparkling soda brand — shipped in **exactly 3 files** with plain HTML, CSS, and JavaScript. No frameworks, no libraries, no CDNs, and no external assets.

## Official Brief
- **Problem Statement #6 — Two Screens:** Main game board in one tab and a live spirit-level controller in a second tab (`#remote=<ROOM>`), linked directly in the browser.
- **Brand:** Original code-drawn SVG logo, procedural Web Audio SFX (wood knocks, bumper pops, cap chimes, fall & victory fanfare), and a post-run cold-drop reward screen.

## Features
- **20 Handcrafted Boards:** Escalating across 4 chapters — Citrus Warmup, Bumper Arcade, Hazard Runs, and Master Drops — from `CITRUS DROP` to `FIZZL ROYALE`. Includes a 20-board level selector, transient board banners, cleared-board tracking (`localStorage`), and **80** golden Fizzl bottle caps to collect before dropping into the `GO` pocket.
- **Sub-Stepped Marble Physics:** 4 sub-steps per frame with wall collision, hop arc & dynamic contact shadow, hazard fall respawn, and fizz burst particles.
- **Real Hardware Controls (zero setup):**
  1. **Gamepad API** — Plug in an Xbox/PlayStation controller (left stick to tilt, `A` to Fizz Hop, with dual-rumble haptic feedback).
  2. **Device Gyroscope** — Native `DeviceOrientationEvent` tilt control (with iOS `requestPermission()` support and **Zero Tilt** recalibration).
  3. **2nd-Tab Spirit-Level Remote** — Open `#remote=<ROOM>` in a second browser tab via `BroadcastChannel` + `localStorage` + `postMessage` sync.
  4. **Keyboard** — Arrow keys or `WASD` to tilt, `Space` to Fizz Hop.
  5. **Mouse / Pointer** — Move cursor to tilt, click to Fizz Hop.
- **Built-in Pure-JS QR Modal:** Generates a scannable ISO/IEC 18004 QR code (Byte mode, ECC-L, Versions 1–10, `GF(256)` Reed-Solomon, all 8 masks, BCH format info & V7+ version info) directly on `<canvas>` with zero external APIs.

## How to Run
1. Open `index.html` in any modern browser (or serve it via VS Code **Live Server** / GitHub Pages).
2. Click **PLAY NOW →** to tilt with mouse, keyboard, gamepad, or device gyro.
3. Click **QR / Remote** in the lobby or **QR / REMOTE** in the HUD:
   - Click **Open in 2nd Tab (Live)** for instant same-browser two-screen control.
   - Once hosted on **HTTPS** (e.g., GitHub Pages), scan the QR code with your phone camera to open the Mobile Gyro Remote (note: `DeviceOrientationEvent` requires HTTPS or `localhost`).

## Cross-Device Note
Because this entry strictly contains only 3 static client-side files with no backend or relay server:
- **Same browser:** Two tabs sync tilt and **FIZZ HOP!** live via `BroadcastChannel`, `localStorage`, and `postMessage`.
- **Separate phone:** Scanning the QR on an HTTPS host opens the Mobile Gyro Remote UI on the phone, where you can tap **Play Board on This Device →** to play solo with hardware gyro. Live phone-to-laptop tilt relay would require an external server outside the 3-file rule.

## File Structure
```text
index.html   — Lobby, HUD, canvas, QR modal & #remote=<ROOM> controller markup
style.css    — Pop-art cream/mint/ink theme, spirit-level styling & responsive layout
script.js    — Physics, 3D-shaded renderer, Web Audio SFX, input hub, tab bridge & pure-JS QR encoder
```

## Technical Highlights
- **Code-drawn graphics & audio:** Inline SVG logos, layered Canvas wood grain/bevels/shadows, and synthesized Web Audio tones.
- **Input priority pipeline:** `Gamepad → Hardware Gyro → 2nd-Tab Remote → Keyboard → Mouse`, with smoothed tilt interpolation and a live HUD spirit-level bubble.
- **Self-contained QR generator:** Full `renderQR(canvas, text)` implementation supporting URLs up to Version 10 with 4-module quiet zone and integer-pixel canvas scaling (`image-rendering: pixelated`).

## License / Submission Note
All brand art, code, audio, and QR encoding are original and self-contained in the 3 files above.