/* ============================================================================
   FIZZL — TILT BOARD (Real Gyroscope + Gamepad API + 3D Wood Labyrinth)
   Pure Vanilla JavaScript • Zero External Libraries or Assets
   Sections:
     1. CONFIG        - Physics constants, tilt tuning & room codes
     2. SoundFX       - Wooden clacks, fizzy pops, cap chimes & victory fanfare
     3. createBridge  - Optional 2nd-tab Spirit-Level Gyro Remote sync
     4. BOARDS        - 20 mathematically verified labyrinth boards
     5. InputHub      - Real Hardware Gyro + Gamepad API (+ rumble) + Mouse/Keys
     6. runGame()     - Sub-stepped marble physics & 3D-shaded Canvas renderer
     7. runRemote()   - Dedicated phone/tab Spirit-Level Gyro Controller
   ============================================================================ */

'use strict';

/* ----------------------------------------------------------------------------
   1. CONFIG
   ---------------------------------------------------------------------------- */
const CONFIG = {
  BALL_R: 0.030,
  GRAVITY_TILT: 1.95,
  DAMPING: 0.992,
  BOUNCE: 0.44,
  HOP_VZ: 1.45,
  HOP_GRAVITY: 4.8,
  SUBSTEPS: 4,
  MAX_TILT_DEG: 24,
  ROOM_WORDS: ['FIZZ', 'ZEST', 'SODA', 'ROLL', 'TILT', 'DROP']
};

/* ----------------------------------------------------------------------------
   2. SoundFX — Tactile wood knock, fizzy bumper & sparkling cap chimes
   ---------------------------------------------------------------------------- */
const SoundFX = {
  ctx: null,
  muted: false,
  ensure() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) this.ctx = new AC();
    }
    if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    return this.ctx;
  },
  tone(freq, dur, type = 'triangle', vol = 0.1, end = null, delay = 0) {
    if (this.muted) return;
    const ac = this.ensure();
    if (!ac) return;
    const t = ac.currentTime + delay;
    const o = ac.createOscillator();
    const g = ac.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    if (end) o.frequency.exponentialRampToValueAtTime(Math.max(40, end), t + dur);
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(g); g.connect(ac.destination);
    o.start(t); o.stop(t + dur + 0.02);
  },
  knock(vol = 0.08) { this.tone(175, 0.06, 'triangle', Math.min(0.14, vol), 85); },
  bump()  { this.tone(360, 0.14, 'sine', 0.14, 620); },
  hop()   { this.tone(240, 0.14, 'triangle', 0.1, 560); },
  cap()   { this.tone(784, 0.12, 'triangle', 0.12); this.tone(1175, 0.2, 'sine', 0.12, null, 0.06); },
  fall()  { this.tone(320, 0.34, 'sawtooth', 0.1, 70); },
  win()   { [523, 659, 784, 1046].forEach((f, i) => this.tone(f, 0.28, 'triangle', 0.12, null, i * 0.08)); }
};

/* ----------------------------------------------------------------------------
   3. createBridge — Dual Transport: Same-Browser Sync + PeerJS WebRTC (Phone↔PC)
   ---------------------------------------------------------------------------- */
const PEER_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' }
];

function makeRoomCode() {
  const word = CONFIG.ROOM_WORDS[Math.floor(Math.random() * CONFIG.ROOM_WORDS.length)];
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let suffix = '';
  for (let i = 0; i < 3; i++) suffix += chars[Math.floor(Math.random() * chars.length)];
  return word + suffix;
}

function createBridge(roomCode, onMsg, opts = {}) {
  const room = roomCode.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  const role = opts.role || 'host';
  const onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : () => {};
  const hostPeerId = 'fizzl-tb-' + room.toLowerCase();
  const id = 'fz_' + Math.random().toString(36).slice(2, 8);
  const seen = new Set();
  const children = [];
  const conns = new Set();
  let peer = null;
  let remoteConn = null;
  let retryTimer = null;
  let destroyed = false;
  let seq = 0;
  let lastStatus = '';

  function emitStatus(state, detail = '') {
    const key = state + '|' + detail;
    if (key === lastStatus) return;
    lastStatus = key;
    onStatus(state, detail);
  }

  let bc = null;
  try { if ('BroadcastChannel' in window) bc = new BroadcastChannel('fizzl_' + room); } catch (_) {}

  function recv(msg) {
    if (!msg || !msg.__fz || msg.room !== room || msg.from === id) return;
    if (seen.has(msg.id)) return;
    seen.add(msg.id);
    if (seen.size > 400) seen.clear();
    onMsg(msg.type, msg.data || {});
  }

  if (bc) bc.onmessage = (e) => recv(e.data);
  window.addEventListener('storage', (e) => {
    if (e.key === 'fizzl_bus_' + room && e.newValue) {
      try { recv(JSON.parse(e.newValue)); } catch (_) {}
    }
  });
  window.addEventListener('message', (e) => recv(e.data));

  function makeMsg(type, data = {}) {
    return { __fz: true, id: id + ':' + (++seq), room, from: id, type, data };
  }

  function attachConn(conn) {
    conns.add(conn);
    conn.on('data', (data) => recv(data));
    conn.on('open', () => {
      emitStatus('linked', 'p2p');
      if (role === 'remote') {
        try { conn.send(makeMsg('HELLO', { via: 'p2p' })); } catch (_) {}
      } else if (typeof opts.onPeerOpen === 'function') {
        opts.onPeerOpen();
      }
    });
    const cleanup = () => {
      conns.delete(conn);
      if (conn === remoteConn) remoteConn = null;
      if (role === 'remote' && !destroyed) {
        emitStatus('connecting', 'reconnecting');
        scheduleRemoteConnect(1200);
      } else if (role === 'host' && conns.size === 0 && !destroyed) {
        emitStatus('ready', 'waiting');
      }
    };
    conn.on('close', cleanup);
    conn.on('error', cleanup);
  }

  function scheduleRemoteConnect(delay = 2200) {
    if (destroyed || role !== 'remote') return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      if (destroyed || !peer || peer.destroyed || peer.disconnected) return;
      if (remoteConn && remoteConn.open) return;
      if (remoteConn) {
        try { remoteConn.close(); } catch (_) {}
        remoteConn = null;
      }
      try {
        emitStatus('connecting', 'dialing');
        const c = peer.connect(hostPeerId, { reliable: true, serialization: 'json' });
        remoteConn = c;
        attachConn(c);
      } catch (_) {
        emitStatus('error', 'connect-failed');
        scheduleRemoteConnect(2500);
      }
    }, delay);
  }

  function initPeer() {
    if (typeof window.Peer !== 'function') {
      emitStatus('local-only', 'no-peerjs');
      return;
    }
    try {
      const cfg = { debug: 0, config: { iceServers: PEER_ICE_SERVERS } };
      peer = role === 'host' ? new window.Peer(hostPeerId, cfg) : new window.Peer(undefined, cfg);
    } catch (_) {
      emitStatus('error', 'peer-init');
      return;
    }

    emitStatus('connecting', 'broker');

    peer.on('open', () => {
      if (role === 'host') {
        emitStatus('ready', 'waiting');
      } else {
        scheduleRemoteConnect(100);
      }
    });

    peer.on('connection', (conn) => {
      if (role === 'host') attachConn(conn);
    });

    peer.on('disconnected', () => {
      if (destroyed) return;
      emitStatus('connecting', 'reconnecting');
      setTimeout(() => {
        if (!destroyed && peer && !peer.destroyed && peer.disconnected) {
          try { peer.reconnect(); } catch (_) {}
        }
      }, 1000);
    });

    peer.on('error', (err) => {
      if (destroyed) return;
      const t = (err && err.type) || 'unknown';
      if (t === 'unavailable-id' && role === 'host') {
        emitStatus('error', 'id-taken');
      } else if (t === 'peer-unavailable' && role === 'remote') {
        emitStatus('error', 'host-missing');
        scheduleRemoteConnect(2500);
      } else if (t === 'network' || t === 'server-error' || t === 'socket-error' || t === 'socket-closed') {
        emitStatus('error', 'network');
        if (role === 'remote') scheduleRemoteConnect(3000);
      } else {
        emitStatus('error', t);
      }
    });
  }

  initPeer();

  window.addEventListener('beforeunload', () => {
    destroyed = true;
    clearTimeout(retryTimer);
    if (peer && !peer.destroyed) { try { peer.destroy(); } catch (_) {} }
  });

  return {
    room,
    addChild(w) { if (w) children.push(w); },
    hasP2P() { return [...conns].some((c) => c && c.open); },
    retry() {
      if (destroyed) return;
      if (peer && !peer.destroyed) {
        if (peer.disconnected) { try { peer.reconnect(); } catch (_) {} }
        if (role === 'remote') scheduleRemoteConnect(50);
      } else {
        initPeer();
      }
    },
    send(type, data = {}) {
      const msg = makeMsg(type, data);
      // 1. Live WebRTC P2P connections (cross-device phone ↔ laptop)
      for (const c of conns) {
        if (c && c.open) { try { c.send(msg); } catch (_) {} }
      }
      // 2. Same-browser instant transports
      if (bc) try { bc.postMessage(msg); } catch (_) {}
      if (window.opener && !window.opener.closed) { try { window.opener.postMessage(msg, '*'); } catch (_) {} }
      for (const c of children) { if (c && !c.closed) try { c.postMessage(msg, '*'); } catch (_) {} }
      try { localStorage.setItem('fizzl_bus_' + room, JSON.stringify(msg)); } catch (_) {}
    }
  };
}

/* ----------------------------------------------------------------------------
   4. BOARDS — 20 Glossy Wooden Labyrinth Layouts (verified solvable & clear)
   ---------------------------------------------------------------------------- */
const BOARDS = [
  // 1-5: Citrus Warmup
  {
    name: 'CITRUS DROP',
    start: { x: 0.13, y: 0.15 },
    goal:  { x: 0.85, y: 0.84, r: 0.056 },
    walls: [
      { x: 0.00, y: 0.30, w: 0.68, h: 0.048 },
      { x: 0.32, y: 0.64, w: 0.68, h: 0.048 }
    ],
    holes: [
      { x: 0.42, y: 0.48, r: 0.044 },
      { x: 0.56, y: 0.82, r: 0.044 }
    ],
    bumpers: [
      { x: 0.78, y: 0.48, r: 0.046, color: '#ff6b2b' }
    ],
    caps: [
      { x: 0.52, y: 0.15 },
      { x: 0.18, y: 0.48 },
      { x: 0.34, y: 0.84 }
    ]
  },
  {
    name: 'BERRY TWIST',
    start: { x: 0.12, y: 0.85 },
    goal:  { x: 0.88, y: 0.14, r: 0.054 },
    walls: [
      { x: 0.25, y: 0.24, w: 0.046, h: 0.76 },
      { x: 0.50, y: 0.00, w: 0.046, h: 0.74 },
      { x: 0.74, y: 0.26, w: 0.046, h: 0.74 }
    ],
    holes: [
      { x: 0.12, y: 0.34, r: 0.043 },
      { x: 0.40, y: 0.52, r: 0.043 },
      { x: 0.64, y: 0.32, r: 0.043 }
    ],
    bumpers: [
      { x: 0.40, y: 0.85, r: 0.042, color: '#e6285a' },
      { x: 0.88, y: 0.56, r: 0.044, color: '#ff6b2b' }
    ],
    caps: [
      { x: 0.14, y: 0.14 },
      { x: 0.39, y: 0.28 },
      { x: 0.64, y: 0.85 }
    ]
  },
  {
    name: 'FIZZL GRAND',
    start: { x: 0.50, y: 0.50 },
    goal:  { x: 0.87, y: 0.87, r: 0.054 },
    walls: [
      { x: 0.24, y: 0.24, w: 0.36, h: 0.042 },
      { x: 0.24, y: 0.24, w: 0.042, h: 0.52 },
      { x: 0.40, y: 0.72, w: 0.36, h: 0.042 },
      { x: 0.72, y: 0.24, w: 0.042, h: 0.34 }
    ],
    holes: [
      { x: 0.12, y: 0.50, r: 0.042 },
      { x: 0.50, y: 0.12, r: 0.042 },
      { x: 0.88, y: 0.36, r: 0.042 },
      { x: 0.36, y: 0.88, r: 0.042 }
    ],
    bumpers: [
      { x: 0.62, y: 0.50, r: 0.042, color: '#e6285a' },
      { x: 0.12, y: 0.12, r: 0.042, color: '#ffd12a' },
      { x: 0.88, y: 0.12, r: 0.042, color: '#ff6b2b' }
    ],
    caps: [
      { x: 0.12, y: 0.84 },
      { x: 0.66, y: 0.12 },
      { x: 0.88, y: 0.60 }
    ]
  },
  {
    name: 'LIME ZIGZAG',
    start: { x: 0.12, y: 0.86 },
    goal:  { x: 0.88, y: 0.12, r: 0.054 },
    walls: [
      { x: 0.00, y: 0.70, w: 0.46, h: 0.044 },
      { x: 0.28, y: 0.46, w: 0.72, h: 0.044 },
      { x: 0.00, y: 0.22, w: 0.54, h: 0.044 },
      { x: 0.68, y: 0.00, w: 0.044, h: 0.26 }
    ],
    holes: [
      { x: 0.66, y: 0.72, r: 0.042 },
      { x: 0.14, y: 0.44, r: 0.041 },
      { x: 0.44, y: 0.11, r: 0.040 }
    ],
    bumpers: [
      { x: 0.86, y: 0.84, r: 0.044, color: '#14965b' },
      { x: 0.84, y: 0.34, r: 0.040, color: '#ffd12a' }
    ],
    caps: [
      { x: 0.46, y: 0.86 },
      { x: 0.86, y: 0.60 },
      { x: 0.14, y: 0.10 }
    ]
  },
  {
    name: 'MINT GARDEN',
    start: { x: 0.12, y: 0.12 },
    goal:  { x: 0.88, y: 0.88, r: 0.054 },
    walls: [
      { x: 0.26, y: 0.00, w: 0.044, h: 0.28 },
      { x: 0.70, y: 0.72, w: 0.044, h: 0.28 },
      { x: 0.00, y: 0.68, w: 0.28, h: 0.044 },
      { x: 0.72, y: 0.28, w: 0.28, h: 0.044 }
    ],
    holes: [
      { x: 0.50, y: 0.50, r: 0.046 },
      { x: 0.14, y: 0.86, r: 0.042 },
      { x: 0.86, y: 0.14, r: 0.042 },
      { x: 0.50, y: 0.88, r: 0.040 }
    ],
    bumpers: [
      { x: 0.34, y: 0.34, r: 0.040, color: '#14965b' },
      { x: 0.66, y: 0.34, r: 0.040, color: '#ff6b2b' },
      { x: 0.34, y: 0.66, r: 0.040, color: '#ffd12a' },
      { x: 0.66, y: 0.66, r: 0.040, color: '#e6285a' }
    ],
    caps: [
      { x: 0.50, y: 0.12 },
      { x: 0.12, y: 0.50 },
      { x: 0.88, y: 0.50 }
    ]
  },

  // 6-10: Bumper Arcade
  {
    name: 'ORANGE PINBALL',
    start: { x: 0.12, y: 0.88 },
    goal:  { x: 0.88, y: 0.12, r: 0.053 },
    walls: [
      { x: 0.24, y: 0.34, w: 0.044, h: 0.66 },
      { x: 0.72, y: 0.00, w: 0.044, h: 0.66 },
      { x: 0.42, y: 0.46, w: 0.16, h: 0.044 }
    ],
    holes: [
      { x: 0.11, y: 0.42, r: 0.040 },
      { x: 0.38, y: 0.86, r: 0.041 },
      { x: 0.62, y: 0.14, r: 0.041 },
      { x: 0.89, y: 0.58, r: 0.040 }
    ],
    bumpers: [
      { x: 0.12, y: 0.12, r: 0.042, color: '#ff6b2b' },
      { x: 0.40, y: 0.24, r: 0.040, color: '#ffd12a' },
      { x: 0.60, y: 0.68, r: 0.040, color: '#e6285a' },
      { x: 0.88, y: 0.88, r: 0.042, color: '#ff6b2b' },
      { x: 0.50, y: 0.30, r: 0.036, color: '#14965b' }
    ],
    caps: [
      { x: 0.12, y: 0.26 },
      { x: 0.50, y: 0.60 },
      { x: 0.88, y: 0.74 }
    ]
  },
  {
    name: 'CHERRY SWITCH',
    start: { x: 0.11, y: 0.14 },
    goal:  { x: 0.89, y: 0.86, r: 0.053 },
    walls: [
      { x: 0.00, y: 0.28, w: 0.76, h: 0.042 },
      { x: 0.24, y: 0.50, w: 0.76, h: 0.042 },
      { x: 0.00, y: 0.72, w: 0.76, h: 0.042 },
      { x: 0.48, y: 0.00, w: 0.042, h: 0.14 },
      { x: 0.48, y: 0.86, w: 0.042, h: 0.14 }
    ],
    holes: [
      { x: 0.32, y: 0.14, r: 0.039 },
      { x: 0.68, y: 0.41, r: 0.039 },
      { x: 0.32, y: 0.63, r: 0.039 },
      { x: 0.68, y: 0.88, r: 0.039 }
    ],
    bumpers: [
      { x: 0.90, y: 0.14, r: 0.042, color: '#e6285a' },
      { x: 0.10, y: 0.50, r: 0.042, color: '#ff6b2b' },
      { x: 0.90, y: 0.63, r: 0.038, color: '#ffd12a' }
    ],
    caps: [
      { x: 0.72, y: 0.14 },
      { x: 0.40, y: 0.41 },
      { x: 0.60, y: 0.63 },
      { x: 0.16, y: 0.88 }
    ]
  },
  {
    name: 'MELON CROSS',
    start: { x: 0.13, y: 0.13 },
    goal:  { x: 0.87, y: 0.13, r: 0.052 },
    walls: [
      { x: 0.48, y: 0.00, w: 0.042, h: 0.36 },
      { x: 0.48, y: 0.62, w: 0.042, h: 0.14 },
      { x: 0.18, y: 0.48, w: 0.22, h: 0.042 },
      { x: 0.60, y: 0.48, w: 0.22, h: 0.042 }
    ],
    holes: [
      { x: 0.28, y: 0.26, r: 0.042 },
      { x: 0.28, y: 0.74, r: 0.042 },
      { x: 0.72, y: 0.74, r: 0.042 },
      { x: 0.72, y: 0.26, r: 0.042 }
    ],
    bumpers: [
      { x: 0.50, y: 0.50, r: 0.040, color: '#14965b' },
      { x: 0.10, y: 0.88, r: 0.040, color: '#ff6b2b' },
      { x: 0.90, y: 0.88, r: 0.040, color: '#e6285a' },
      { x: 0.50, y: 0.92, r: 0.036, color: '#ffd12a' }
    ],
    caps: [
      { x: 0.10, y: 0.50 },
      { x: 0.36, y: 0.88 },
      { x: 0.64, y: 0.88 },
      { x: 0.90, y: 0.50 }
    ]
  },
  {
    name: 'PEACH CANYON',
    start: { x: 0.50, y: 0.11 },
    goal:  { x: 0.50, y: 0.89, r: 0.052 },
    walls: [
      { x: 0.00, y: 0.24, w: 0.38, h: 0.042 },
      { x: 0.62, y: 0.24, w: 0.38, h: 0.042 },
      { x: 0.20, y: 0.48, w: 0.60, h: 0.042 },
      { x: 0.00, y: 0.72, w: 0.38, h: 0.042 },
      { x: 0.62, y: 0.72, w: 0.38, h: 0.042 }
    ],
    holes: [
      { x: 0.24, y: 0.12, r: 0.040 },
      { x: 0.76, y: 0.12, r: 0.040 },
      { x: 0.50, y: 0.36, r: 0.042 },
      { x: 0.24, y: 0.88, r: 0.040 },
      { x: 0.76, y: 0.88, r: 0.040 }
    ],
    bumpers: [
      { x: 0.10, y: 0.38, r: 0.038, color: '#ff6b2b' },
      { x: 0.90, y: 0.38, r: 0.038, color: '#ff6b2b' },
      { x: 0.50, y: 0.62, r: 0.040, color: '#ffd12a' }
    ],
    caps: [
      { x: 0.10, y: 0.12 },
      { x: 0.90, y: 0.12 },
      { x: 0.10, y: 0.62 },
      { x: 0.90, y: 0.62 }
    ]
  },
  {
    name: 'SODA SLALOM',
    start: { x: 0.09, y: 0.12 },
    goal:  { x: 0.91, y: 0.88, r: 0.052 },
    walls: [
      { x: 0.20, y: 0.00, w: 0.040, h: 0.72 },
      { x: 0.40, y: 0.28, w: 0.040, h: 0.72 },
      { x: 0.60, y: 0.00, w: 0.040, h: 0.72 },
      { x: 0.78, y: 0.28, w: 0.040, h: 0.72 }
    ],
    holes: [
      { x: 0.10, y: 0.46, r: 0.040 },
      { x: 0.32, y: 0.36, r: 0.040 },
      { x: 0.52, y: 0.62, r: 0.040 },
      { x: 0.71, y: 0.36, r: 0.040 },
      { x: 0.90, y: 0.52, r: 0.040 }
    ],
    bumpers: [
      { x: 0.10, y: 0.88, r: 0.038, color: '#e6285a' },
      { x: 0.32, y: 0.12, r: 0.036, color: '#ffd12a' },
      { x: 0.52, y: 0.88, r: 0.036, color: '#14965b' },
      { x: 0.90, y: 0.12, r: 0.038, color: '#ff6b2b' }
    ],
    caps: [
      { x: 0.10, y: 0.68 },
      { x: 0.32, y: 0.64 },
      { x: 0.52, y: 0.24 },
      { x: 0.71, y: 0.76 }
    ]
  },

  // 11-15: Hazard Runs
  {
    name: 'MANGO GAUNTLET',
    start: { x: 0.11, y: 0.50 },
    goal:  { x: 0.89, y: 0.50, r: 0.050 },
    walls: [
      { x: 0.22, y: 0.24, w: 0.56, h: 0.040 },
      { x: 0.22, y: 0.72, w: 0.56, h: 0.040 },
      { x: 0.00, y: 0.24, w: 0.040, h: 0.040 },
      { x: 0.96, y: 0.72, w: 0.040, h: 0.040 }
    ],
    holes: [
      { x: 0.30, y: 0.40, r: 0.038 },
      { x: 0.46, y: 0.60, r: 0.038 },
      { x: 0.62, y: 0.40, r: 0.038 },
      { x: 0.72, y: 0.60, r: 0.036 },
      { x: 0.50, y: 0.11, r: 0.040 },
      { x: 0.50, y: 0.89, r: 0.040 }
    ],
    bumpers: [
      { x: 0.28, y: 0.11, r: 0.036, color: '#ff6b2b' },
      { x: 0.72, y: 0.89, r: 0.036, color: '#e6285a' },
      { x: 0.11, y: 0.88, r: 0.038, color: '#ffd12a' }
    ],
    caps: [
      { x: 0.11, y: 0.11 },
      { x: 0.88, y: 0.11 },
      { x: 0.30, y: 0.89 },
      { x: 0.52, y: 0.42 }
    ]
  },
  {
    name: 'GRAPE SPIRAL',
    start: { x: 0.09, y: 0.09 },
    goal:  { x: 0.50, y: 0.50, r: 0.050 },
    walls: [
      { x: 0.18, y: 0.18, w: 0.64, h: 0.038 },
      { x: 0.78, y: 0.18, w: 0.038, h: 0.64 },
      { x: 0.18, y: 0.78, w: 0.64, h: 0.038 },
      { x: 0.18, y: 0.38, w: 0.038, h: 0.44 },
      { x: 0.34, y: 0.34, w: 0.32, h: 0.038 },
      { x: 0.34, y: 0.34, w: 0.038, h: 0.28 },
      { x: 0.34, y: 0.62, w: 0.32, h: 0.038 }
    ],
    holes: [
      { x: 0.50, y: 0.09, r: 0.037 },
      { x: 0.91, y: 0.46, r: 0.037 },
      { x: 0.48, y: 0.91, r: 0.037 },
      { x: 0.09, y: 0.62, r: 0.037 },
      { x: 0.50, y: 0.72, r: 0.035 }
    ],
    bumpers: [
      { x: 0.91, y: 0.09, r: 0.036, color: '#e6285a' },
      { x: 0.91, y: 0.91, r: 0.036, color: '#ff6b2b' },
      { x: 0.09, y: 0.91, r: 0.036, color: '#ffd12a' }
    ],
    caps: [
      { x: 0.74, y: 0.09 },
      { x: 0.91, y: 0.70 },
      { x: 0.28, y: 0.91 },
      { x: 0.26, y: 0.48 }
    ]
  },
  {
    name: 'FIZZ FOUNTAINS',
    start: { x: 0.50, y: 0.90 },
    goal:  { x: 0.50, y: 0.10, r: 0.050 },
    walls: [
      { x: 0.48, y: 0.32, w: 0.040, h: 0.36 },
      { x: 0.14, y: 0.62, w: 0.18, h: 0.040 },
      { x: 0.68, y: 0.62, w: 0.18, h: 0.040 },
      { x: 0.32, y: 0.20, w: 0.36, h: 0.040 }
    ],
    holes: [
      { x: 0.14, y: 0.14, r: 0.040 },
      { x: 0.86, y: 0.14, r: 0.040 },
      { x: 0.36, y: 0.44, r: 0.038 },
      { x: 0.64, y: 0.44, r: 0.038 },
      { x: 0.22, y: 0.84, r: 0.039 },
      { x: 0.78, y: 0.84, r: 0.039 }
    ],
    bumpers: [
      { x: 0.22, y: 0.44, r: 0.038, color: '#ff6b2b' },
      { x: 0.78, y: 0.44, r: 0.038, color: '#ff6b2b' },
      { x: 0.10, y: 0.50, r: 0.035, color: '#ffd12a' },
      { x: 0.90, y: 0.50, r: 0.035, color: '#ffd12a' }
    ],
    caps: [
      { x: 0.22, y: 0.28 },
      { x: 0.78, y: 0.28 },
      { x: 0.10, y: 0.76 },
      { x: 0.90, y: 0.76 }
    ]
  },
  {
    name: 'COLA VAULT',
    start: { x: 0.10, y: 0.90 },
    goal:  { x: 0.50, y: 0.50, r: 0.050 },
    walls: [
      { x: 0.24, y: 0.24, w: 0.52, h: 0.038 },
      { x: 0.24, y: 0.72, w: 0.52, h: 0.038 },
      { x: 0.24, y: 0.24, w: 0.038, h: 0.518 },
      { x: 0.72, y: 0.24, w: 0.038, h: 0.16 },
      { x: 0.72, y: 0.60, w: 0.038, h: 0.16 }
    ],
    holes: [
      { x: 0.12, y: 0.50, r: 0.038 },
      { x: 0.88, y: 0.50, r: 0.038 },
      { x: 0.50, y: 0.12, r: 0.039 },
      { x: 0.50, y: 0.88, r: 0.039 },
      { x: 0.36, y: 0.36, r: 0.034 },
      { x: 0.64, y: 0.64, r: 0.034 }
    ],
    bumpers: [
      { x: 0.10, y: 0.10, r: 0.038, color: '#e6285a' },
      { x: 0.90, y: 0.10, r: 0.038, color: '#ff6b2b' },
      { x: 0.90, y: 0.90, r: 0.038, color: '#ffd12a' },
      { x: 0.64, y: 0.36, r: 0.033, color: '#14965b' }
    ],
    caps: [
      { x: 0.12, y: 0.28 },
      { x: 0.74, y: 0.10 },
      { x: 0.88, y: 0.72 },
      { x: 0.36, y: 0.64 }
    ]
  },
  {
    name: 'KIWI CHICANE',
    start: { x: 0.10, y: 0.10 },
    goal:  { x: 0.90, y: 0.90, r: 0.049 },
    walls: [
      { x: 0.00, y: 0.22, w: 0.80, h: 0.038 },
      { x: 0.20, y: 0.40, w: 0.80, h: 0.038 },
      { x: 0.00, y: 0.58, w: 0.80, h: 0.038 },
      { x: 0.20, y: 0.76, w: 0.80, h: 0.038 },
      { x: 0.44, y: 0.00, w: 0.036, h: 0.09 },
      { x: 0.52, y: 0.91, w: 0.036, h: 0.09 }
    ],
    holes: [
      { x: 0.64, y: 0.11, r: 0.036 },
      { x: 0.32, y: 0.32, r: 0.036 },
      { x: 0.70, y: 0.50, r: 0.036 },
      { x: 0.32, y: 0.68, r: 0.036 },
      { x: 0.64, y: 0.89, r: 0.036 },
      { x: 0.12, y: 0.89, r: 0.036 }
    ],
    bumpers: [
      { x: 0.90, y: 0.11, r: 0.038, color: '#14965b' },
      { x: 0.045, y: 0.49, r: 0.032, color: '#ffd12a' },
      { x: 0.955, y: 0.68, r: 0.032, color: '#ff6b2b' }
    ],
    caps: [
      { x: 0.28, y: 0.11 },
      { x: 0.86, y: 0.32 },
      { x: 0.44, y: 0.50 },
      { x: 0.68, y: 0.68 },
      { x: 0.36, y: 0.89 }
    ]
  },

  // 16-20: Master Drops
  {
    name: 'TROPIC WEAVE',
    start: { x: 0.09, y: 0.91 },
    goal:  { x: 0.91, y: 0.09, r: 0.049 },
    walls: [
      { x: 0.20, y: 0.74, w: 0.038, h: 0.26 },
      { x: 0.20, y: 0.54, w: 0.26, h: 0.038 },
      { x: 0.42, y: 0.36, w: 0.038, h: 0.22 },
      { x: 0.42, y: 0.36, w: 0.26, h: 0.038 },
      { x: 0.64, y: 0.18, w: 0.038, h: 0.22 },
      { x: 0.18, y: 0.20, w: 0.26, h: 0.038 },
      { x: 0.62, y: 0.62, w: 0.38, h: 0.038 }
    ],
    holes: [
      { x: 0.09, y: 0.36, r: 0.038 },
      { x: 0.32, y: 0.72, r: 0.038 },
      { x: 0.56, y: 0.78, r: 0.038 },
      { x: 0.52, y: 0.12, r: 0.038 },
      { x: 0.82, y: 0.48, r: 0.038 },
      { x: 0.88, y: 0.86, r: 0.038 }
    ],
    bumpers: [
      { x: 0.09, y: 0.09, r: 0.038, color: '#ff6b2b' },
      { x: 0.32, y: 0.40, r: 0.035, color: '#ffd12a' },
      { x: 0.56, y: 0.50, r: 0.035, color: '#e6285a' },
      { x: 0.90, y: 0.26, r: 0.036, color: '#14965b' }
    ],
    caps: [
      { x: 0.09, y: 0.64 },
      { x: 0.32, y: 0.10 },
      { x: 0.34, y: 0.90 },
      { x: 0.54, y: 0.26 },
      { x: 0.74, y: 0.86 }
    ]
  },
  {
    name: 'BUBBLE PINBALL',
    start: { x: 0.50, y: 0.50 },
    goal:  { x: 0.90, y: 0.10, r: 0.049 },
    walls: [
      { x: 0.32, y: 0.32, w: 0.22, h: 0.036 },
      { x: 0.32, y: 0.64, w: 0.36, h: 0.036 },
      { x: 0.64, y: 0.32, w: 0.036, h: 0.22 },
      { x: 0.00, y: 0.50, w: 0.14, h: 0.036 },
      { x: 0.86, y: 0.50, w: 0.14, h: 0.036 }
    ],
    holes: [
      { x: 0.10, y: 0.10, r: 0.040 },
      { x: 0.10, y: 0.90, r: 0.040 },
      { x: 0.90, y: 0.90, r: 0.040 },
      { x: 0.50, y: 0.18, r: 0.037 },
      { x: 0.50, y: 0.82, r: 0.037 },
      { x: 0.20, y: 0.68, r: 0.036 }
    ],
    bumpers: [
      { x: 0.26, y: 0.18, r: 0.036, color: '#e6285a' },
      { x: 0.74, y: 0.18, r: 0.036, color: '#ff6b2b' },
      { x: 0.22, y: 0.34, r: 0.035, color: '#ffd12a' },
      { x: 0.78, y: 0.68, r: 0.035, color: '#14965b' },
      { x: 0.32, y: 0.84, r: 0.035, color: '#ff6b2b' },
      { x: 0.68, y: 0.84, r: 0.035, color: '#e6285a' }
    ],
    caps: [
      { x: 0.09, y: 0.32 },
      { x: 0.09, y: 0.72 },
      { x: 0.36, y: 0.50 },
      { x: 0.84, y: 0.34 },
      { x: 0.90, y: 0.72 }
    ]
  },
  {
    name: 'ZEST LABYRINTH',
    start: { x: 0.09, y: 0.09 },
    goal:  { x: 0.91, y: 0.91, r: 0.048 },
    walls: [
      { x: 0.20, y: 0.00, w: 0.036, h: 0.36 },
      { x: 0.00, y: 0.52, w: 0.24, h: 0.036 },
      { x: 0.20, y: 0.72, w: 0.22, h: 0.036 },
      { x: 0.38, y: 0.20, w: 0.036, h: 0.56 },
      { x: 0.38, y: 0.20, w: 0.38, h: 0.036 },
      { x: 0.56, y: 0.40, w: 0.036, h: 0.60 },
      { x: 0.76, y: 0.20, w: 0.036, h: 0.46 },
      { x: 0.76, y: 0.76, w: 0.10, h: 0.036 }
    ],
    holes: [
      { x: 0.09, y: 0.36, r: 0.036 },
      { x: 0.09, y: 0.88, r: 0.037 },
      { x: 0.30, y: 0.56, r: 0.035 },
      { x: 0.50, y: 0.09, r: 0.036 },
      { x: 0.68, y: 0.34, r: 0.035 },
      { x: 0.68, y: 0.88, r: 0.035 },
      { x: 0.90, y: 0.42, r: 0.036 }
    ],
    bumpers: [
      { x: 0.29, y: 0.12, r: 0.034, color: '#ffd12a' },
      { x: 0.90, y: 0.10, r: 0.038, color: '#ff6b2b' },
      { x: 0.48, y: 0.88, r: 0.034, color: '#e6285a' },
      { x: 0.90, y: 0.66, r: 0.034, color: '#14965b' }
    ],
    caps: [
      { x: 0.09, y: 0.64 },
      { x: 0.29, y: 0.88 },
      { x: 0.48, y: 0.34 },
      { x: 0.68, y: 0.64 },
      { x: 0.90, y: 0.25 }
    ]
  },
  {
    name: 'RUBY RIDGE',
    start: { x: 0.09, y: 0.90 },
    goal:  { x: 0.91, y: 0.90, r: 0.048 },
    walls: [
      { x: 0.18, y: 0.24, w: 0.034, h: 0.76 },
      { x: 0.36, y: 0.00, w: 0.034, h: 0.70 },
      { x: 0.606, y: 0.00, w: 0.034, h: 0.70 },
      { x: 0.786, y: 0.24, w: 0.034, h: 0.76 },
      { x: 0.40, y: 0.86, w: 0.20, h: 0.034 }
    ],
    holes: [
      { x: 0.09, y: 0.40, r: 0.034 },
      { x: 0.09, y: 0.12, r: 0.034 },
      { x: 0.29, y: 0.34, r: 0.032 },
      { x: 0.29, y: 0.78, r: 0.032 },
      { x: 0.71, y: 0.34, r: 0.032 },
      { x: 0.71, y: 0.78, r: 0.032 },
      { x: 0.91, y: 0.40, r: 0.034 },
      { x: 0.91, y: 0.12, r: 0.034 }
    ],
    bumpers: [
      { x: 0.28, y: 0.09, r: 0.032, color: '#e6285a' },
      { x: 0.71, y: 0.09, r: 0.032, color: '#e6285a' },
      { x: 0.50, y: 0.18, r: 0.034, color: '#ffd12a' },
      { x: 0.50, y: 0.72, r: 0.034, color: '#ff6b2b' },
      { x: 0.955, y: 0.66, r: 0.032, color: '#14965b' }
    ],
    caps: [
      { x: 0.09, y: 0.62 },
      { x: 0.29, y: 0.56 },
      { x: 0.50, y: 0.44 },
      { x: 0.71, y: 0.56 },
      { x: 0.91, y: 0.25 }
    ]
  },
  {
    name: 'FIZZL ROYALE',
    start: { x: 0.08, y: 0.50 },
    goal:  { x: 0.50, y: 0.50, r: 0.048 },
    walls: [
      { x: 0.16, y: 0.16, w: 0.68, h: 0.034 },
      { x: 0.16, y: 0.806, w: 0.24, h: 0.034 },
      { x: 0.60, y: 0.806, w: 0.24, h: 0.034 },
      { x: 0.16, y: 0.16, w: 0.034, h: 0.68 },
      { x: 0.806, y: 0.16, w: 0.034, h: 0.68 },
      { x: 0.36, y: 0.58, w: 0.28, h: 0.034 },
      { x: 0.36, y: 0.38, w: 0.034, h: 0.20 },
      { x: 0.606, y: 0.38, w: 0.034, h: 0.20 }
    ],
    holes: [
      { x: 0.08, y: 0.10, r: 0.034 },
      { x: 0.08, y: 0.90, r: 0.034 },
      { x: 0.92, y: 0.10, r: 0.034 },
      { x: 0.92, y: 0.90, r: 0.034 },
      { x: 0.28, y: 0.28, r: 0.034 },
      { x: 0.72, y: 0.28, r: 0.034 },
      { x: 0.50, y: 0.70, r: 0.032 }
    ],
    bumpers: [
      { x: 0.50, y: 0.042, r: 0.032, color: '#ffd12a' },
      { x: 0.50, y: 0.958, r: 0.032, color: '#ffd12a' },
      { x: 0.958, y: 0.50, r: 0.032, color: '#e6285a' },
      { x: 0.28, y: 0.70, r: 0.031, color: '#ff6b2b' },
      { x: 0.72, y: 0.70, r: 0.031, color: '#ff6b2b' },
      { x: 0.50, y: 0.28, r: 0.031, color: '#14965b' }
    ],
    caps: [
      { x: 0.26, y: 0.08 },
      { x: 0.74, y: 0.08 },
      { x: 0.26, y: 0.92 },
      { x: 0.74, y: 0.92 },
      { x: 0.72, y: 0.50 }
    ]
  }
];

const TOTAL_CAPS = BOARDS.reduce((sum, b) => sum + b.caps.length, 0);

/* ----------------------------------------------------------------------------
   5. Real Hardware Input Helper (Gyroscope + Gamepad API + Rumble)
   ---------------------------------------------------------------------------- */
let gyroListenerAttached = false;
let gyroCallback = null;

function mapOrientation(gamma, beta) {
  let angle = 0;
  if (screen.orientation && typeof screen.orientation.angle === 'number') {
    angle = screen.orientation.angle;
  } else if (typeof window.orientation === 'number') {
    angle = window.orientation;
  }
  const a = ((angle % 360) + 360) % 360;
  if (a === 90) return { g: beta, b: -gamma };
  if (a === 270) return { g: -beta, b: gamma };
  if (a === 180) return { g: -gamma, b: -beta };
  return { g: gamma, b: beta };
}

async function enableDeviceGyro(onAngles) {
  if (!window.isSecureContext && window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1') {
    return { ok: false, reason: 'insecure' };
  }
  if (!('DeviceOrientationEvent' in window)) {
    return { ok: false, reason: 'unsupported' };
  }
  if (typeof DeviceOrientationEvent.requestPermission === 'function') {
    try {
      const res = await DeviceOrientationEvent.requestPermission();
      if (res !== 'granted') return { ok: false, reason: 'denied' };
    } catch (_) {
      return { ok: false, reason: 'denied' };
    }
  }
  gyroCallback = onAngles;
  let gotReading = false;
  if (!gyroListenerAttached) {
    gyroListenerAttached = true;
    const handleOrient = (e) => {
      if (typeof e.gamma === 'number' && typeof e.beta === 'number' && gyroCallback) {
        const mapped = mapOrientation(e.gamma, e.beta);
        gyroCallback(mapped.g, mapped.b);
      }
    };
    window.addEventListener('deviceorientation', handleOrient, true);
    if ('ondeviceorientationabsolute' in window) {
      window.addEventListener('deviceorientationabsolute', handleOrient, true);
    }
  }
  // Confirm actual sensor events arrive (desktops often expose DeviceOrientationEvent with null data)
  const confirmed = await new Promise((resolve) => {
    const startCb = gyroCallback;
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (gyroCallback === wrapped) gyroCallback = startCb;
      resolve(val);
    };
    const wrapped = (g, b) => {
      gotReading = true;
      if (startCb) startCb(g, b);
      finish(true);
    };
    gyroCallback = wrapped;
    const timer = setTimeout(() => finish(gotReading), 750);
  });
  if (!confirmed) return { ok: false, reason: 'no-sensor' };
  return { ok: true, reason: 'ok' };
}

function triggerGamepadRumble(ms = 90, strong = 0.4) {
  if (!navigator.getGamepads) return;
  const pads = navigator.getGamepads();
  for (const gp of pads) {
    if (gp && gp.vibrationActuator && gp.vibrationActuator.playEffect) {
      gp.vibrationActuator.playEffect('dual-rumble', {
        duration: ms,
        strongMagnitude: strong,
        weakMagnitude: strong * 0.5
      }).catch(() => {});
    }
  }
}

/* ----------------------------------------------------------------------------
   5b. Pure-JS QR Code Encoder (ISO/IEC 18004 Byte Mode, ECC-L, Versions 1–10)
       Zero external libraries or APIs — renders crisp scannable QR on Canvas.
   ---------------------------------------------------------------------------- */
function renderQR(canvas, text) {
  const bytes = new TextEncoder().encode(text);
  // [version, dataCodewords, ecPerBlock, group1Blocks, group1Data, group2Blocks, group2Data, alignCenters]
  const SPECS = [
    null,
    [1,  19,  7, 1, 19, 0,  0, []],
    [2,  34, 10, 1, 34, 0,  0, [6, 18]],
    [3,  55, 15, 1, 55, 0,  0, [6, 22]],
    [4,  80, 20, 1, 80, 0,  0, [6, 26]],
    [5, 108, 26, 1, 108, 0, 0, [6, 30]],
    [6, 136, 18, 2, 68, 0,  0, [6, 34]],
    [7, 156, 20, 2, 78, 0,  0, [6, 22, 38]],
    [8, 194, 24, 2, 97, 0,  0, [6, 24, 42]],
    [9, 232, 30, 2, 116, 0, 0, [6, 26, 46]],
    [10, 274, 18, 2, 68, 2, 69, [6, 28, 50]]
  ];

  let spec = null;
  for (let v = 1; v <= 10; v++) {
    const countBits = v <= 9 ? 8 : 16;
    const capBits = SPECS[v][1] * 8;
    if (4 + countBits + bytes.length * 8 <= capBits) { spec = SPECS[v]; break; }
  }
  if (!spec) spec = SPECS[10];

  const [ver, dataCap, ecLen, g1b, g1d, g2b, g2d, aligns] = spec;
  const countBits = ver <= 9 ? 8 : 16;
  const maxBytes = Math.floor((dataCap * 8 - 4 - countBits) / 8);
  const payload = bytes.slice(0, maxBytes);

  // GF(256) log/exp tables (primitive poly 0x11D)
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  const gfMul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

  function rsGenerator(deg) {
    let poly = [1];
    for (let i = 0; i < deg; i++) {
      const next = new Array(poly.length + 1).fill(0);
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], EXP[i]);
      }
      poly = next;
    }
    return poly;
  }

  function rsEncode(data, ecCount) {
    const gen = rsGenerator(ecCount);
    const res = new Array(ecCount).fill(0);
    for (const byte of data) {
      const factor = byte ^ res.shift();
      res.push(0);
      if (factor !== 0) {
        for (let i = 0; i < ecCount; i++) res[i] ^= gfMul(gen[i + 1], factor);
      }
    }
    return res;
  }

  // Pack bitstream (Byte mode 0100)
  const bits = [];
  const pushBits = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  pushBits(0b0100, 4);
  pushBits(payload.length, countBits);
  for (const b of payload) pushBits(b, 8);
  const totalBits = dataCap * 8;
  for (let i = 0; i < 4 && bits.length < totalBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    dataBytes.push(v);
  }
  const pad = [0xec, 0x11];
  let pi = 0;
  while (dataBytes.length < dataCap) dataBytes.push(pad[pi++ % 2]);

  // Split into RS blocks & interleave
  const dBlocks = [];
  const eBlocks = [];
  let off = 0;
  for (let i = 0; i < g1b; i++) {
    const blk = dataBytes.slice(off, off + g1d); off += g1d;
    dBlocks.push(blk); eBlocks.push(rsEncode(blk, ecLen));
  }
  for (let i = 0; i < g2b; i++) {
    const blk = dataBytes.slice(off, off + g2d); off += g2d;
    dBlocks.push(blk); eBlocks.push(rsEncode(blk, ecLen));
  }
  const finalBytes = [];
  const maxD = Math.max(g1d, g2d);
  for (let i = 0; i < maxD; i++) for (const b of dBlocks) if (i < b.length) finalBytes.push(b[i]);
  for (let i = 0; i < ecLen; i++) for (const b of eBlocks) finalBytes.push(b[i]);

  const size = 17 + 4 * ver;
  const grid = Array.from({ length: size }, () => new Array(size).fill(null));
  const reserved = Array.from({ length: size }, () => new Array(size).fill(false));

  const setMod = (r, c, val) => {
    if (r >= 0 && r < size && c >= 0 && c < size) { grid[r][c] = Boolean(val); reserved[r][c] = true; }
  };

  function placeFinder(r0, c0) {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const inside = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const dark = inside && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
        setMod(r0 + r, c0 + c, dark);
      }
    }
  }
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Alignment patterns (before timing so V7+ centers on row/col 6 are placed!)
  for (const r of aligns) {
    for (const c of aligns) {
      if (reserved[r][c]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setMod(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setMod(6, i, i % 2 === 0);
    setMod(i, 6, i % 2 === 0);
  }

  // Reserve format info areas, then set mandatory dark module (4*ver+9, 8)
  for (let i = 0; i < 9; i++) {
    if (!reserved[8][i]) { reserved[8][i] = true; grid[8][i] = false; }
    if (!reserved[i][8]) { reserved[i][8] = true; grid[i][8] = false; }
  }
  for (let i = 0; i < 8; i++) {
    if (!reserved[8][size - 1 - i]) { reserved[8][size - 1 - i] = true; grid[8][size - 1 - i] = false; }
    if (!reserved[size - 1 - i][8]) { reserved[size - 1 - i][8] = true; grid[size - 1 - i][8] = false; }
  }
  setMod(4 * ver + 9, 8, true);

  // Version info for V7+
  if (ver >= 7) {
    let rem = ver << 12;
    for (let i = 17; i >= 12; i--) if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
    const vBits = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = Boolean((vBits >>> i) & 1);
      const r = Math.floor(i / 3);
      const c = size - 11 + (i % 3);
      setMod(r, c, bit);
      setMod(c, r, bit);
    }
  }

  // Place data bits zig-zag
  const allBits = [];
  for (const b of finalBytes) for (let i = 7; i >= 0; i--) allBits.push((b >>> i) & 1);
  let bi = 0;
  let up = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let step = 0; step < size; step++) {
      const r = up ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (!reserved[r][c]) {
          grid[r][c] = bi < allBits.length ? Boolean(allBits[bi++]) : false;
        }
      }
    }
    up = !up;
  }

  const maskFns = [
    (r, c) => (r + c) % 2 === 0,
    (r) => r % 2 === 0,
    (_, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  ];

  const writeFormat = (m, maskId) => {
    const data5 = (0b01 << 3) | maskId; // ECC Level L = 01
    let rem = data5 << 10;
    for (let i = 14; i >= 10; i--) if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
    const fmt = ((data5 << 10) | rem) ^ 0x5412;
    const bit = (i) => Boolean((fmt >>> i) & 1);
    for (let i = 0; i <= 5; i++) m[8][i] = bit(14 - i);
    m[8][7] = bit(8);
    m[8][8] = bit(7);
    m[7][8] = bit(6);
    for (let i = 9; i < 15; i++) m[14 - i][8] = bit(14 - i);
    for (let i = 0; i < 8; i++) m[8][size - 1 - i] = bit(i);
    for (let i = 0; i < 7; i++) m[size - 7 + i][8] = bit(8 + i);
  };

  const scoreMask = (m) => {
    let pen = 0;
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 1; c < size; c++) {
        if (m[r][c] === m[r][c - 1]) { run++; if (run === 5) pen += 3; else if (run > 5) pen++; }
        else run = 1;
      }
    }
    for (let c = 0; c < size; c++) {
      let run = 1;
      for (let r = 1; r < size; r++) {
        if (m[r][c] === m[r - 1][c]) { run++; if (run === 5) pen += 3; else if (run > 5) pen++; }
        else run = 1;
      }
    }
    return pen;
  };

  let bestMask = 0;
  let bestScore = Infinity;
  let bestMat = grid;
  for (let mid = 0; mid < 8; mid++) {
    const m = grid.map((row) => row.slice());
    const fn = maskFns[mid];
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!reserved[r][c] && fn(r, c)) m[r][c] = !m[r][c];
      }
    }
    writeFormat(m, mid);
    const sc = scoreMask(m);
    if (sc < bestScore) { bestScore = sc; bestMask = mid; bestMat = m; }
  }
  void bestMask;

  // Render crisp pixels with 4-module quiet zone
  const quiet = 4;
  const total = size + quiet * 2;
  const scale = Math.max(4, Math.floor(240 / total));
  canvas.width = total * scale;
  canvas.height = total * scale;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000000';
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (bestMat[r][c]) ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
    }
  }
}

// Router: Main Board vs Optional 2nd-Tab Gyro Remote
const remoteMatch = (window.location.hash || '').match(/#remote=([^&]+)/i);
if (remoteMatch) runRemote(decodeURIComponent(remoteMatch[1]));
else runGame();

/* ----------------------------------------------------------------------------
   6. runGame() — 3D-Shaded Wood Labyrinth, Sub-Stepped Physics & Live Inputs
   ---------------------------------------------------------------------------- */
function runGame() {
  document.getElementById('host-view').classList.add('active');
  const canvas = document.getElementById('board-canvas');
  const ctx = canvas.getContext('2d');
  let room = '';
  try { room = sessionStorage.getItem('fizzl_room_v1') || ''; } catch (_) {}
  if (!room || !/^[A-Z0-9]{4,12}$/.test(room)) {
    room = makeRoomCode();
    try { sessionStorage.setItem('fizzl_room_v1', room); } catch (_) {}
  }
  document.getElementById('lobby-room').textContent = room;

  function setQrLiveStatus(text, kind = '') {
    const el = document.getElementById('qr-live-status');
    if (!el) return;
    el.textContent = text;
    el.className = 'qr-live-status' + (kind ? ' ' + kind : '');
  }

  let phase = 'lobby'; // lobby | playing | victory
  let paused = false;
  let boardIdx = 0;
  let elapsed = 0;
  let totalCaps = 0;
  let falls = 0;
  let clock = 0;
  let lastT = performance.now();
  let toastTimer = null;

  const CLEARED_KEY = 'fizzl_cleared_v1';
  let cleared = new Set();
  try {
    const saved = JSON.parse(localStorage.getItem(CLEARED_KEY) || '[]');
    if (Array.isArray(saved)) cleared = new Set(saved);
  } catch (_) {}

  function isUnlocked(idx) {
    return idx === 0 || cleared.has(idx - 1);
  }

  function markCleared(idx) {
    cleared.add(idx);
    try { localStorage.setItem(CLEARED_KEY, JSON.stringify([...cleared])); } catch (_) {}
  }

  function showBoardToast(idx) {
    const toast = document.getElementById('board-toast');
    if (!toast) return;
    toast.textContent = `BOARD ${idx + 1}/${BOARDS.length} • ${BOARDS[idx].name}`;
    toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.add('hidden'), 1800);
  }

  function renderLevelsGrid() {
    const grid = document.getElementById('levels-grid');
    if (!grid) return;
    grid.innerHTML = '';
    BOARDS.forEach((b, i) => {
      const unlocked = isUnlocked(i);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'level-tile';
      btn.disabled = !unlocked;
      if (!unlocked) btn.classList.add('locked');
      if (i === boardIdx && phase === 'playing') btn.classList.add('current');
      if (cleared.has(i)) btn.classList.add('cleared');
      const statusMark = cleared.has(i) ? ' ✓' : !unlocked ? ' 🔒' : '';
      const meta = unlocked ? `${b.caps.length} caps • ${b.holes.length} holes` : `Clear Board ${i} first`;
      btn.innerHTML =
        `<span class="lt-num">${i + 1}${statusMark}</span>` +
        `<strong class="lt-name">${b.name}</strong>` +
        `<span class="lt-meta">${meta}</span>`;
      if (unlocked) {
        btn.addEventListener('click', () => {
          document.getElementById('levels-modal').classList.add('hidden');
          startGame(i);
        });
      }
      grid.appendChild(btn);
    });
  }

  // Tilt state [-1..1] + zero calibration for gyro
  let rawGyro = { g: 0, b: 0 };
  let zeroGyro = { g: 0, b: 0 };
  let hasGyroReading = false;
  let gyroZeroSet = false;
  let gyroOn = false;
  let remoteOn = false;
  let lastRemoteAt = 0;
  let remoteTilt = { x: 0, y: 0 };
  let mouseTilt = { x: 0, y: 0 };
  let lastMouseAt = 0;
  let keys = new Set();
  let padConnected = false;
  let padJumpPrev = false;
  let padStartPrev = false;

  let tiltX = 0;
  let tiltY = 0;
  let inputLabel = 'MOUSE';

  // Ball state
  let ball = { x: 0.13, y: 0.15, vx: 0, vy: 0, z: 0, vz: 0, falling: 0, holeTarget: null };
  let caps = [];
  let bumpers = [];
  let particles = [];

  function broadcastState() {
    bridge.send('STATE', {
      phase,
      paused,
      boardIdx,
      boardName: BOARDS[boardIdx].name,
      totalBoards: BOARDS.length,
      capsGot: caps.filter((c) => c.got).length,
      capsTotal: caps.length,
      cleared: [...cleared]
    });
  }

  function setPaused(next) {
    if (phase !== 'playing') return;
    paused = Boolean(next);
    document.getElementById('pause-modal').classList.toggle('hidden', !paused);
    const btn = document.getElementById('btn-pause');
    if (btn) {
      btn.textContent = paused ? 'RESUME' : 'PAUSE';
      btn.classList.toggle('active', paused);
    }
    if (paused) {
      tiltX = 0;
      tiltY = 0;
    }
    broadcastState();
  }

  function toggleStartPause() {
    if (phase === 'lobby' || phase === 'victory') {
      startGame(boardIdx);
    } else {
      setPaused(!paused);
    }
  }

  function goLobby() {
    paused = false;
    phase = 'lobby';
    document.getElementById('pause-modal').classList.add('hidden');
    document.getElementById('victory').classList.add('hidden');
    document.getElementById('levels-modal').classList.add('hidden');
    document.getElementById('hud').classList.add('hidden');
    document.getElementById('play-footer').classList.add('hidden');
    document.getElementById('lobby').classList.remove('hidden');
    broadcastState();
  }

  const bridge = createBridge(room, (type, data) => {
    if (type === 'HELLO') {
      remoteOn = true;
      lastRemoteAt = performance.now();
      setQrLiveStatus('Phone / Remote Connected ✓', 'ok');
      bridge.send('CONNECTED', {});
      broadcastState();
    } else if (type === 'TILT') {
      remoteOn = true;
      lastRemoteAt = performance.now();
      remoteTilt.x = Math.max(-1, Math.min(1, Number(data.x) || 0));
      remoteTilt.y = Math.max(-1, Math.min(1, Number(data.y) || 0));
    } else if (type === 'HOP') {
      remoteOn = true;
      lastRemoteAt = performance.now();
      doHop();
    } else if (type === 'START_PAUSE') {
      remoteOn = true;
      lastRemoteAt = performance.now();
      toggleStartPause();
    } else if (type === 'PAUSE') {
      remoteOn = true;
      lastRemoteAt = performance.now();
      if (phase === 'playing') setPaused(true);
    } else if (type === 'RESUME') {
      remoteOn = true;
      lastRemoteAt = performance.now();
      if (phase === 'playing') setPaused(false);
    } else if (type === 'RESTART') {
      remoteOn = true;
      lastRemoteAt = performance.now();
      if (phase === 'playing') {
        setPaused(false);
        loadBoard(boardIdx, true);
      } else {
        startGame(boardIdx);
      }
    } else if (type === 'SELECT_LEVEL') {
      remoteOn = true;
      lastRemoteAt = performance.now();
      const idx = Math.max(0, Math.min(BOARDS.length - 1, Math.floor(Number(data.idx) || 0)));
      if (isUnlocked(idx)) startGame(idx);
      else broadcastState();
    } else if (type === 'GET_STATE') {
      remoteOn = true;
      lastRemoteAt = performance.now();
      broadcastState();
    }
  }, {
    role: 'host',
    onPeerOpen() {
      remoteOn = true;
      lastRemoteAt = performance.now();
      setQrLiveStatus('Phone / Remote Connected ✓', 'ok');
      broadcastState();
    },
    onStatus(state, detail) {
      if (state === 'linked') setQrLiveStatus('Phone / Remote Connected ✓', 'ok');
      else if (state === 'ready') setQrLiveStatus('Ready — Scan QR on your phone!', '');
      else if (state === 'local-only') setQrLiveStatus('Offline: 2nd-tab mode only', '');
      else if (state === 'error' && detail === 'id-taken') setQrLiveStatus('Room busy — reload tab to refresh', 'err');
      else if (state === 'error') setQrLiveStatus('Network issue — retrying link…', 'err');
      else setQrLiveStatus('Initializing live link…', '');
    }
  });

  function loadBoard(idx, announce = true) {
    boardIdx = idx;
    const b = BOARDS[idx];
    ball = { x: b.start.x, y: b.start.y, vx: 0, vy: 0, z: 0, vz: 0, falling: 0, holeTarget: null };
    caps = b.caps.map((c) => ({ ...c, got: false }));
    bumpers = b.bumpers.map((bp) => ({ ...bp, pulse: 0 }));
    particles = [];
    updateHUD();
    if (announce && phase === 'playing') showBoardToast(idx);
    broadcastState();
  }

  function startGame(startIdx = 0) {
    if (!isUnlocked(startIdx)) return;
    SoundFX.ensure();
    const freshRun = phase !== 'playing' || startIdx === 0;
    phase = 'playing';
    paused = false;
    if (freshRun) {
      elapsed = 0;
      totalCaps = 0;
      falls = 0;
    }
    const pauseBtn = document.getElementById('btn-pause');
    if (pauseBtn) {
      pauseBtn.textContent = 'PAUSE';
      pauseBtn.classList.remove('active');
    }
    document.getElementById('lobby').classList.add('hidden');
    document.getElementById('victory').classList.add('hidden');
    document.getElementById('levels-modal').classList.add('hidden');
    document.getElementById('pause-modal').classList.add('hidden');
    document.getElementById('hud').classList.remove('hidden');
    document.getElementById('play-footer').classList.remove('hidden');
    loadBoard(startIdx, true);
  }

  function doHop() {
    if (phase !== 'playing' || paused || ball.z > 0.01 || ball.falling > 0) return;
    ball.vz = CONFIG.HOP_VZ;
    SoundFX.hop();
    spawnFizz(ball.x, ball.y, '#ffd12a', 10);
  }

  function spawnFizz(x, y, color, count) {
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const s = 0.05 + Math.random() * 0.22;
      particles.push({ x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s, color, life: 0.45 + Math.random() * 0.25, r: 3 + Math.random() * 4 });
    }
  }

  function updateHUD() {
    document.getElementById('hud-level').textContent = `${boardIdx + 1}/${BOARDS.length}`;
    const got = caps.filter((c) => c.got).length;
    document.getElementById('hud-caps').textContent = `${got}/${caps.length}`;
    document.getElementById('hud-time').textContent = elapsed.toFixed(1).padStart(4, '0');
    document.getElementById('hud-input-mode').textContent = inputLabel;
    document.getElementById('hud-bubble').style.transform = `translate(${-50 + tiltX * 70}%, ${-50 + tiltY * 70}%)`;
  }

  function pollInputs() {
    let tx = 0;
    let ty = 0;
    let mode = 'MOUSE';

    // 1. Hardware Gamepad API (highest precision when plugged in!)
    if (navigator.getGamepads) {
      const gp = [...navigator.getGamepads()].find((g) => g && g.connected);
      if (gp) {
        padConnected = true;
        document.getElementById('badge-pad').classList.add('active');
        const gx = Math.abs(gp.axes[0] || 0) > 0.12 ? gp.axes[0] : 0;
        const gy = Math.abs(gp.axes[1] || 0) > 0.12 ? gp.axes[1] : 0;
        const btnA = Boolean(gp.buttons[0] && gp.buttons[0].pressed);
        const btnStart = Boolean(gp.buttons[9] && gp.buttons[9].pressed);
        if (btnA && !padJumpPrev) doHop();
        if (btnStart && !padStartPrev) toggleStartPause();
        padJumpPrev = btnA;
        padStartPrev = btnStart;
        if (gx !== 0 || gy !== 0) {
          tx = gx; ty = gy; mode = 'GAMEPAD';
        }
      }
    }

    // 2. Real Hardware Gyroscope on this device
    if (mode === 'MOUSE' && gyroOn && hasGyroReading) {
      tx = Math.max(-1, Math.min(1, (rawGyro.g - zeroGyro.g) / CONFIG.MAX_TILT_DEG));
      ty = Math.max(-1, Math.min(1, (rawGyro.b - zeroGyro.b) / CONFIG.MAX_TILT_DEG));
      mode = 'GYRO';
    }

    // 3. Optional 2nd-Tab Spirit-Level Gyro Remote (owns tilt even near level!)
    const remoteFresh = remoteOn && (performance.now() - lastRemoteAt) < 12000;
    if (mode === 'MOUSE' && remoteFresh && lastRemoteAt >= lastMouseAt) {
      tx = remoteTilt.x;
      ty = remoteTilt.y;
      mode = 'REMOTE';
    }

    // 4. Keyboard arrows / WASD
    let kx = 0, ky = 0;
    if (keys.has('arrowleft') || keys.has('a')) kx -= 1;
    if (keys.has('arrowright') || keys.has('d')) kx += 1;
    if (keys.has('arrowup') || keys.has('w')) ky -= 1;
    if (keys.has('arrowdown') || keys.has('s')) ky += 1;
    if (kx !== 0 || ky !== 0) { tx = kx; ty = ky; mode = 'KEYS'; }

    // 5. Mouse tilt fallback on laptop
    if (mode === 'MOUSE') {
      tx = mouseTilt.x;
      ty = mouseTilt.y;
    }

    // Smooth visual tilt interpolation
    tiltX += (tx - tiltX) * 0.22;
    tiltY += (ty - tiltY) * 0.22;
    inputLabel = mode;
  }

  function stepPhysics(dt) {
    const b = BOARDS[boardIdx];

    // Hole fall animation -> clean respawn
    if (ball.falling > 0) {
      ball.falling += dt * 2.2;
      if (ball.holeTarget) {
        ball.x += (ball.holeTarget.x - ball.x) * 0.2;
        ball.y += (ball.holeTarget.y - ball.y) * 0.2;
      }
      if (ball.falling >= 1) {
        ball.x = b.start.x; ball.y = b.start.y;
        ball.vx = 0; ball.vy = 0; ball.z = 0; ball.vz = 0;
        ball.falling = 0; ball.holeTarget = null;
      }
      return;
    }

    // Hop height Z
    if (ball.z > 0 || ball.vz > 0) {
      ball.vz -= CONFIG.HOP_GRAVITY * dt;
      ball.z += ball.vz * dt;
      if (ball.z <= 0) { ball.z = 0; ball.vz = 0; SoundFX.knock(0.05); }
    }

    const sdt = dt / CONFIG.SUBSTEPS;
    const R = CONFIG.BALL_R;

    for (let s = 0; s < CONFIG.SUBSTEPS; s++) {
      ball.vx += tiltX * CONFIG.GRAVITY_TILT * sdt;
      ball.vy += tiltY * CONFIG.GRAVITY_TILT * sdt;
      ball.vx *= Math.pow(CONFIG.DAMPING, sdt * 60);
      ball.vy *= Math.pow(CONFIG.DAMPING, sdt * 60);
      ball.x += ball.vx * sdt;
      ball.y += ball.vy * sdt;

      // Outer wooden frame edges
      if (ball.x < R) { ball.x = R; if (ball.vx < -0.15) SoundFX.knock(Math.abs(ball.vx) * 0.2); ball.vx = -ball.vx * CONFIG.BOUNCE; }
      if (ball.x > 1 - R) { ball.x = 1 - R; if (ball.vx > 0.15) SoundFX.knock(Math.abs(ball.vx) * 0.2); ball.vx = -ball.vx * CONFIG.BOUNCE; }
      if (ball.y < R) { ball.y = R; if (ball.vy < -0.15) SoundFX.knock(Math.abs(ball.vy) * 0.2); ball.vy = -ball.vy * CONFIG.BOUNCE; }
      if (ball.y > 1 - R) { ball.y = 1 - R; if (ball.vy > 0.15) SoundFX.knock(Math.abs(ball.vy) * 0.2); ball.vy = -ball.vy * CONFIG.BOUNCE; }

      // Interior wooden walls
      for (const w of b.walls) {
        const nx = Math.max(w.x, Math.min(ball.x, w.x + w.w));
        const ny = Math.max(w.y, Math.min(ball.y, w.y + w.h));
        const dx = ball.x - nx;
        const dy = ball.y - ny;
        const dist = Math.hypot(dx, dy);
        if (dist < R && dist > 0.0001) {
          const ux = dx / dist;
          const uy = dy / dist;
          ball.x = nx + ux * R;
          ball.y = ny + uy * R;
          const vn = ball.vx * ux + ball.vy * uy;
          if (vn < 0) {
            if (Math.abs(vn) > 0.16) { SoundFX.knock(Math.abs(vn) * 0.18); triggerGamepadRumble(45, 0.2); }
            ball.vx -= (1 + CONFIG.BOUNCE) * vn * ux;
            ball.vy -= (1 + CONFIG.BOUNCE) * vn * uy;
          }
        }
      }

      // Bouncy citrus bumpers
      for (const bp of bumpers) {
        const dx = ball.x - bp.x;
        const dy = ball.y - bp.y;
        const dist = Math.hypot(dx, dy);
        const minD = R + bp.r;
        if (dist < minD && dist > 0.0001) {
          const ux = dx / dist;
          const uy = dy / dist;
          ball.x = bp.x + ux * minD;
          ball.y = bp.y + uy * minD;
          ball.vx = ux * 0.72;
          ball.vy = uy * 0.72;
          bp.pulse = 1;
          SoundFX.bump();
          triggerGamepadRumble(90, 0.55);
          spawnFizz(bp.x + ux * bp.r, bp.y + uy * bp.r, bp.color, 12);
        }
      }
    }

    for (const bp of bumpers) if (bp.pulse > 0) bp.pulse = Math.max(0, bp.pulse - dt * 5);

    // Collect Golden Fizzl Caps
    for (const c of caps) {
      if (!c.got && Math.hypot(ball.x - c.x, ball.y - c.y) < R + 0.036) {
        c.got = true;
        totalCaps++;
        SoundFX.cap();
        spawnFizz(c.x, c.y, '#ffd12a', 16);
        broadcastState();
      }
    }

    // Hazard Holes (hop over them when z > 0.08!)
    if (ball.z < 0.08) {
      for (const h of b.holes) {
        const d = Math.hypot(ball.x - h.x, ball.y - h.y);
        if (d < h.r * 1.15) {
          // Gentle rim lip gravity pull
          ball.vx += (h.x - ball.x) * 3.8 * dt;
          ball.vy += (h.y - ball.y) * 3.8 * dt;
        }
        if (d < h.r * 0.66) {
          ball.falling = 0.01;
          ball.holeTarget = h;
          falls++;
          SoundFX.fall();
          triggerGamepadRumble(160, 0.75);
          return;
        }
      }
    }

    // Goal Pocket!
    if (Math.hypot(ball.x - b.goal.x, ball.y - b.goal.y) < b.goal.r * 0.85) {
      SoundFX.win();
      spawnFizz(b.goal.x, b.goal.y, '#14965b', 28);
      markCleared(boardIdx);
      if (boardIdx + 1 < BOARDS.length) {
        loadBoard(boardIdx + 1, true);
      } else {
        phase = 'victory';
        paused = false;
        document.getElementById('win-time').textContent = elapsed.toFixed(1) + 's';
        document.getElementById('win-caps').textContent = `${totalCaps}/${TOTAL_CAPS}`;
        document.getElementById('win-falls').textContent = falls;
        document.getElementById('victory').classList.remove('hidden');
        broadcastState();
      }
    }
  }

  function resize() {
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
  }
  window.addEventListener('resize', resize);
  resize();

  function draw() {
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    const b = BOARDS[boardIdx];
    const padSize = Math.min(w * 0.88, h * 0.72);
    const ox = (w - padSize) / 2 + tiltX * 14;
    const oy = (h - padSize) / 2 + 10 + tiltY * 12;
    const frame = 20;

    // 1. Dynamic shifting drop shadow under tilted wooden tray
    ctx.save();
    ctx.fillStyle = 'rgba(29, 23, 20, 0.28)';
    ctx.beginPath();
    ctx.roundRect(ox - frame + 14 - tiltX * 18, oy - frame + 20 - tiltY * 18, padSize + frame * 2, padSize + frame * 2, 28);
    ctx.fill();

    // 2. Outer thick honey-walnut frame bezel
    const frameGrad = ctx.createLinearGradient(ox - frame, oy - frame, ox + padSize + frame, oy + padSize + frame);
    frameGrad.addColorStop(0, '#9c5a27');
    frameGrad.addColorStop(1, '#5e3112');
    ctx.fillStyle = frameGrad;
    ctx.strokeStyle = '#1d1714';
    ctx.lineWidth = 4.5;
    ctx.beginPath();
    ctx.roundRect(ox - frame, oy - frame, padSize + frame * 2, padSize + frame * 2, 26);
    ctx.fill();
    ctx.stroke();

    // Brass corner screws
    [
      [ox - 8, oy - 8], [ox + padSize + 8, oy - 8],
      [ox - 8, oy + padSize + 8], [ox + padSize + 8, oy + padSize + 8]
    ].forEach(([sx, sy]) => {
      ctx.fillStyle = '#ffd12a';
      ctx.strokeStyle = '#1d1714';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(sx, sy, 6, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    });

    // 3. Recessed maple play surface with subtle wood grain lines
    const wood = ctx.createLinearGradient(ox, oy, ox + padSize, oy + padSize);
    wood.addColorStop(0, '#f3d19c');
    wood.addColorStop(0.5, '#e6b877');
    wood.addColorStop(1, '#d39c59');
    ctx.fillStyle = wood;
    ctx.beginPath();
    ctx.roundRect(ox, oy, padSize, padSize, 14);
    ctx.fill();
    ctx.strokeStyle = '#5e3112';
    ctx.lineWidth = 3;
    ctx.stroke();

    ctx.save();
    ctx.beginPath(); ctx.roundRect(ox, oy, padSize, padSize, 14); ctx.clip();
    ctx.strokeStyle = 'rgba(130, 74, 24, 0.12)';
    ctx.lineWidth = 2;
    for (let y = 0; y < padSize; y += 18) {
      ctx.beginPath();
      ctx.moveTo(ox, oy + y);
      ctx.bezierCurveTo(ox + padSize * 0.35, oy + y + 5, ox + padSize * 0.65, oy + y - 5, ox + padSize, oy + y);
      ctx.stroke();
    }

    // 4. Recessed Hazard Holes (inner depth shadow!)
    for (const hole of b.holes) {
      const hx = ox + hole.x * padSize;
      const hy = oy + hole.y * padSize;
      const hr = hole.r * padSize;
      const hg = ctx.createRadialGradient(hx + tiltX * 4, hy + tiltY * 4, hr * 0.15, hx, hy, hr);
      hg.addColorStop(0, '#0c0806');
      hg.addColorStop(0.75, '#2b1b13');
      hg.addColorStop(1, '#a86431');
      ctx.fillStyle = hg;
      ctx.beginPath(); ctx.arc(hx, hy, hr, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = '#1d1714'; ctx.lineWidth = 2.5; ctx.stroke();
    }

    // 5. Checkered Emerald Goal Pocket
    const gx = ox + b.goal.x * padSize;
    const gy = oy + b.goal.y * padSize;
    const gr = b.goal.r * padSize;
    const goalGlow = ctx.createRadialGradient(gx, gy, gr * 0.2, gx, gy, gr * 1.45);
    goalGlow.addColorStop(0, 'rgba(20, 150, 91, 0.55)');
    goalGlow.addColorStop(1, 'rgba(20, 150, 91, 0)');
    ctx.fillStyle = goalGlow;
    ctx.beginPath(); ctx.arc(gx, gy, gr * 1.45, 0, Math.PI * 2); ctx.fill();

    ctx.fillStyle = '#14965b';
    ctx.strokeStyle = '#1d1714';
    ctx.lineWidth = 3.5;
    ctx.beginPath(); ctx.arc(gx, gy, gr, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#fffdf7';
    ctx.font = `900 ${Math.round(gr * 0.55)}px system-ui`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('GO', gx, gy + 1);

    // 6. Raised Wooden Interior Walls with 3D drop shadows
    for (const wall of b.walls) {
      const wx = ox + wall.x * padSize;
      const wy = oy + wall.y * padSize;
      const ww = wall.w * padSize;
      const wh = wall.h * padSize;
      ctx.fillStyle = 'rgba(29, 23, 20, 0.28)';
      ctx.beginPath(); ctx.roundRect(wx + 5, wy + 7, ww, wh, 8); ctx.fill();
      ctx.fillStyle = '#8b4d22';
      ctx.strokeStyle = '#1d1714';
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.roundRect(wx, wy, ww, wh, 8); ctx.fill(); ctx.stroke();
      ctx.fillStyle = 'rgba(255, 224, 178, 0.35)';
      ctx.fillRect(wx + 4, wy + 3, Math.max(0, ww - 8), 5);
    }

    // 7. Bouncy Citrus Bumpers
    for (const bp of bumpers) {
      const bx = ox + bp.x * padSize;
      const by = oy + bp.y * padSize;
      const br = bp.r * padSize * (1 + bp.pulse * 0.25);
      ctx.fillStyle = bp.color;
      ctx.strokeStyle = '#1d1714';
      ctx.lineWidth = 3.5;
      ctx.beginPath(); ctx.arc(bx, by, br, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#fffdf7';
      ctx.beginPath(); ctx.arc(bx, by, br * 0.44, 0, Math.PI * 2); ctx.fill();
    }

    // 8. Spinning Golden Fizzl Bottle Caps
    for (const c of caps) {
      if (c.got) continue;
      const cx = ox + c.x * padSize;
      const cy = oy + c.y * padSize;
      const cr = 0.032 * padSize * (0.94 + Math.sin(clock * 6 + c.x * 8) * 0.08);
      ctx.fillStyle = '#ffd12a';
      ctx.strokeStyle = '#1d1714';
      ctx.lineWidth = 2.8;
      ctx.beginPath(); ctx.arc(cx, cy, cr, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#e6285a';
      ctx.beginPath(); ctx.arc(cx, cy, cr * 0.42, 0, Math.PI * 2); ctx.fill();
    }

    // 9. Glossy 3D Berry-Chrome Marble with Contact Shadow & Hop Scale!
    const fallScale = Math.max(0.15, 1 - ball.falling * 0.85);
    const hopScale = 1 + ball.z * 0.85;
    const mx = ox + ball.x * padSize;
    const my = oy + ball.y * padSize;
    const mr = CONFIG.BALL_R * padSize * fallScale * hopScale;

    // Ground contact shadow (offsets when hopping!)
    ctx.fillStyle = `rgba(29, 23, 20, ${(0.34 - ball.z * 0.25).toFixed(2)})`;
    ctx.beginPath();
    ctx.ellipse(mx + 4 + ball.z * 26, my + 6 + ball.z * 26, mr * 0.92, mr * 0.72, 0, 0, Math.PI * 2);
    ctx.fill();

    // Multi-stop glossy cherry/steel sphere
    const mg = ctx.createRadialGradient(mx - mr * 0.32, my - mr * 0.32, mr * 0.1, mx, my, mr);
    mg.addColorStop(0, '#fffdf7');
    mg.addColorStop(0.28, '#ff7aa2');
    mg.addColorStop(0.68, '#e6285a');
    mg.addColorStop(1, '#5e0b23');
    ctx.fillStyle = mg;
    ctx.strokeStyle = '#1d1714';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(mx, my - ball.z * 32, mr, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // 10. Fizz Burst Particles
    for (const pt of particles) {
      ctx.globalAlpha = Math.max(0, pt.life * 2);
      ctx.fillStyle = pt.color;
      ctx.strokeStyle = '#1d1714';
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(ox + pt.x * padSize, oy + pt.y * padSize, pt.r, 0, Math.PI * 2);
      ctx.fill(); ctx.stroke();
    }
    ctx.globalAlpha = 1;

    ctx.restore();
    ctx.restore();
  }

  function loop(now) {
    const dt = Math.min((now - lastT) / 1000, 0.05);
    lastT = now;
    clock += dt;

    pollInputs();
    if (phase === 'playing' && !paused) {
      elapsed += dt;
      stepPhysics(dt);
      updateHUD();
    } else if (phase === 'playing') {
      updateHUD();
    }
    for (const pt of particles) { pt.x += pt.vx * dt; pt.y += pt.vy * dt; pt.life -= dt; }
    particles = particles.filter((p) => p.life > 0);

    draw();
    requestAnimationFrame(loop);
  }

  // Input listeners
  canvas.addEventListener('pointermove', (e) => {
    const r = canvas.getBoundingClientRect();
    mouseTilt.x = Math.max(-1, Math.min(1, ((e.clientX - r.left) / r.width) * 2 - 1));
    mouseTilt.y = Math.max(-1, Math.min(1, ((e.clientY - r.top) / r.height) * 2 - 1));
    lastMouseAt = performance.now();
  });
  canvas.addEventListener('pointerdown', () => { if (phase === 'playing' && !paused) doHop(); });
  window.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    keys.add(k);
    if (k === ' ' && phase === 'playing' && !paused) { e.preventDefault(); doHop(); }
    if ((k === 'p' || k === 'escape') && phase === 'playing') {
      e.preventDefault();
      if (!document.getElementById('levels-modal').classList.contains('hidden')) {
        document.getElementById('levels-modal').classList.add('hidden');
      } else if (!document.getElementById('qr-modal').classList.contains('hidden')) {
        document.getElementById('qr-modal').classList.add('hidden');
      } else {
        setPaused(!paused);
      }
    }
  });
  window.addEventListener('keyup', (e) => keys.delete(e.key.toLowerCase()));
  window.addEventListener('gamepadconnected', () => {
    padConnected = true;
    document.getElementById('badge-pad').classList.add('active');
  });

  const gyroMessage = (reason) => {
    if (reason === 'insecure') return 'Gyro needs HTTPS';
    if (reason === 'denied') return 'Gyro blocked';
    if (reason === 'unsupported') return 'No Gyro API';
    return 'No gyro sensor';
  };

  const activateGyro = async () => {
    const lobbyBtn = document.getElementById('btn-lobby-gyro');
    const hudBtn = document.getElementById('btn-gyro');
    lobbyBtn.textContent = 'Checking Gyro…';
    const res = await enableDeviceGyro((g, b) => {
      rawGyro = { g, b };
      hasGyroReading = true;
      if (!gyroZeroSet) {
        zeroGyro = { g, b };
        gyroZeroSet = true;
      }
    });
    if (res.ok) {
      gyroOn = true;
      if (hasGyroReading) { zeroGyro = { ...rawGyro }; gyroZeroSet = true; }
      hudBtn.classList.add('active');
      hudBtn.textContent = 'GYRO ON';
      document.getElementById('badge-gyro').classList.add('active');
      lobbyBtn.textContent = 'Phone Gyro Enabled ✓';
    } else {
      gyroOn = false;
      hudBtn.classList.remove('active');
      hudBtn.textContent = 'GYRO';
      lobbyBtn.textContent = gyroMessage(res.reason) + ' (Retry)';
    }
  };

  const getRemoteUrl = () => {
    const url = new URL(window.location.href);
    url.search = '';
    url.hash = '#remote=' + room;
    return url.toString();
  };

  const openRemoteTab = () => {
    bridge.addChild(window.open(getRemoteUrl(), '_blank'));
  };

  const showQrModal = () => {
    const remoteUrl = getRemoteUrl();
    document.getElementById('qr-room-code').textContent = room;
    document.getElementById('qr-url-text').textContent = remoteUrl;
    const isFile = window.location.protocol === 'file:';
    const isLocal = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
    const noteEl = document.getElementById('qr-note');
    if (isFile) {
      noteEl.textContent = 'Note: Local file:// links cannot be scanned by phones. Open your hosted HTTPS link (Vercel) to connect your phone live via WebRTC — or use "Open in 2nd Tab (Live)".';
    } else if (isLocal) {
      noteEl.textContent = 'Note: localhost only opens on this computer. Use your live Vercel HTTPS link to scan on your phone and control this board live over WebRTC!';
    } else {
      noteEl.textContent = 'Scan with your phone camera to connect live over WebRTC (PeerJS)! Keep this game tab open — tap ENABLE GYRO on your phone and tilt to play.';
    }
    if (bridge.hasP2P()) setQrLiveStatus('Phone / Remote Connected ✓', 'ok');
    renderQR(document.getElementById('qr-canvas'), remoteUrl);
    document.getElementById('qr-modal').classList.remove('hidden');
  };

  const showLevelsModal = () => {
    renderLevelsGrid();
    document.getElementById('levels-modal').classList.remove('hidden');
  };

  document.getElementById('btn-start').addEventListener('click', () => startGame(0));
  document.getElementById('btn-replay').addEventListener('click', () => startGame(0));
  document.getElementById('btn-pause').addEventListener('click', () => setPaused(!paused));
  document.getElementById('btn-pause-resume').addEventListener('click', () => setPaused(false));
  document.getElementById('btn-pause-restart').addEventListener('click', () => {
    setPaused(false);
    loadBoard(boardIdx, true);
  });
  document.getElementById('btn-pause-levels').addEventListener('click', () => {
    setPaused(false);
    showLevelsModal();
  });
  document.getElementById('btn-pause-lobby').addEventListener('click', goLobby);
  document.getElementById('btn-levels').addEventListener('click', showLevelsModal);
  document.getElementById('btn-lobby-levels').addEventListener('click', showLevelsModal);
  document.getElementById('btn-levels-close').addEventListener('click', () => {
    document.getElementById('levels-modal').classList.add('hidden');
  });
  document.getElementById('btn-gyro').addEventListener('click', activateGyro);
  document.getElementById('btn-lobby-gyro').addEventListener('click', activateGyro);
  document.getElementById('btn-open-remote').addEventListener('click', showQrModal);
  document.getElementById('btn-lobby-remote').addEventListener('click', showQrModal);
  document.getElementById('btn-qr-open-tab').addEventListener('click', () => {
    document.getElementById('qr-modal').classList.add('hidden');
    openRemoteTab();
  });
  document.getElementById('btn-qr-copy').addEventListener('click', (e) => {
    if (navigator.clipboard) navigator.clipboard.writeText(getRemoteUrl()).catch(() => {});
    e.target.textContent = 'Copied ✓';
    setTimeout(() => { e.target.textContent = 'Copy Link'; }, 1200);
  });
  document.getElementById('btn-qr-close').addEventListener('click', () => {
    document.getElementById('qr-modal').classList.add('hidden');
  });
  document.getElementById('btn-recal').addEventListener('click', () => {
    if (hasGyroReading) { zeroGyro = { ...rawGyro }; gyroZeroSet = true; }
    else { gyroZeroSet = false; }
  });
  document.getElementById('btn-mute').addEventListener('click', (e) => {
    SoundFX.muted = !SoundFX.muted;
    e.target.textContent = SoundFX.muted ? '🔇' : '🔊';
  });

  requestAnimationFrame(loop);
}

/* ----------------------------------------------------------------------------
   7. runRemote() — Optional 2nd-Tab Spirit-Level Gyro & Gamepad Controller
   ---------------------------------------------------------------------------- */
function runRemote(room) {
  document.getElementById('host-view').classList.remove('active');
  document.getElementById('remote-view').classList.add('active');
  const pad = document.getElementById('rem-pad');
  const bubble = document.getElementById('rem-bubble');
  const angleTxt = document.getElementById('rem-angle');
  const statusEl = document.getElementById('rem-status');
  const toggleBtn = document.getElementById('btn-rem-toggle');
  const levelLabel = document.getElementById('rem-level-label');
  const prevBtn = document.getElementById('btn-rem-prev');
  const nextBtn = document.getElementById('btn-rem-next');
  const pickBtn = document.getElementById('btn-rem-levels');
  const restartBtn = document.getElementById('btn-rem-restart');
  const remModal = document.getElementById('rem-levels-modal');
  const remGrid = document.getElementById('rem-levels-grid');
  const remHint = document.getElementById('rem-gyro-hint');

  let raw = { g: 0, b: 0 };
  let zero = { g: 0, b: 0 };
  let hasReading = false;
  let zeroSet = false;
  let gyroOn = false;
  let linked = false;
  let lastSendAt = 0;

  let hostState = {
    phase: 'lobby',
    paused: false,
    boardIdx: 0,
    boardName: BOARDS[0].name,
    totalBoards: BOARDS.length,
    capsGot: 0,
    capsTotal: BOARDS[0].caps.length,
    cleared: []
  };

  function syncRemoteUI() {
    if (!linked) {
      statusEl.textContent = 'LINKING…';
      statusEl.className = 'rem-status';
    } else if (hostState.phase === 'playing' && hostState.paused) {
      statusEl.textContent = `PAUSED • ${room}`;
      statusEl.className = 'rem-status paused';
    } else if (hostState.phase === 'playing') {
      statusEl.textContent = `LIVE • ${hostState.capsGot}/${hostState.capsTotal} CAPS`;
      statusEl.className = 'rem-status';
    } else if (hostState.phase === 'victory') {
      statusEl.textContent = `CLEARED • ${room}`;
      statusEl.className = 'rem-status';
    } else {
      statusEl.textContent = `LINKED: ${room}`;
      statusEl.className = 'rem-status';
    }

    if (hostState.phase === 'playing' && !hostState.paused) {
      toggleBtn.textContent = 'PAUSE';
      toggleBtn.classList.add('is-pause');
    } else if (hostState.phase === 'playing' && hostState.paused) {
      toggleBtn.textContent = 'RESUME';
      toggleBtn.classList.remove('is-pause');
    } else if (hostState.phase === 'victory') {
      toggleBtn.textContent = 'PLAY AGAIN';
      toggleBtn.classList.remove('is-pause');
    } else {
      toggleBtn.textContent = 'START GAME';
      toggleBtn.classList.remove('is-pause');
    }

    const idx = Math.max(0, Math.min(BOARDS.length - 1, hostState.boardIdx));
    const clearedSet = new Set(hostState.cleared || []);
    const nextUnlocked = idx + 1 < BOARDS.length && (idx + 1 === 0 || clearedSet.has(idx));
    levelLabel.textContent = `${idx + 1}/${BOARDS.length} • ${BOARDS[idx].name}`;
    prevBtn.disabled = idx <= 0;
    nextBtn.disabled = !nextUnlocked;
  }

  function isRemoteUnlocked(idx) {
    return idx === 0 || new Set(hostState.cleared || []).has(idx - 1);
  }

  function renderRemoteLevels() {
    const clearedSet = new Set(hostState.cleared || []);
    remGrid.innerHTML = '';
    BOARDS.forEach((b, i) => {
      const unlocked = i === 0 || clearedSet.has(i - 1);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'level-tile';
      btn.disabled = !unlocked;
      if (!unlocked) btn.classList.add('locked');
      if (i === hostState.boardIdx) btn.classList.add('current');
      if (clearedSet.has(i)) btn.classList.add('cleared');
      const mark = clearedSet.has(i) ? ' ✓' : !unlocked ? ' 🔒' : '';
      btn.innerHTML =
        `<span class="lt-num">${i + 1}${mark}</span>` +
        `<strong class="lt-name">${b.name}</strong>`;
      if (unlocked) {
        btn.addEventListener('click', () => {
          remModal.classList.add('hidden');
          selectBoard(i);
        });
      }
      remGrid.appendChild(btn);
    });
  }

  function selectBoard(idx) {
    const clamped = Math.max(0, Math.min(BOARDS.length - 1, idx));
    if (!isRemoteUnlocked(clamped)) return;
    hostState.boardIdx = clamped;
    hostState.boardName = BOARDS[clamped].name;
    hostState.phase = 'playing';
    hostState.paused = false;
    syncRemoteUI();
    bridge.send('SELECT_LEVEL', { idx: clamped });
  }

  const bridge = createBridge(room, (type, data) => {
    if (type === 'CONNECTED') {
      linked = true;
      if (remHint && remHint.dataset.connMsg) { remHint.textContent = ''; delete remHint.dataset.connMsg; }
      syncRemoteUI();
    } else if (type === 'STATE') {
      linked = true;
      if (remHint && remHint.dataset.connMsg) { remHint.textContent = ''; delete remHint.dataset.connMsg; }
      hostState = { ...hostState, ...data };
      syncRemoteUI();
    }
  }, {
    role: 'remote',
    onStatus(state, detail) {
      if (state === 'linked') {
        linked = true;
        if (remHint && remHint.dataset.connMsg) { remHint.textContent = ''; delete remHint.dataset.connMsg; }
        syncRemoteUI();
      } else if (state === 'connecting' && !linked) {
        statusEl.textContent = detail === 'dialing' ? 'CONNECTING P2P…' : 'LINKING…';
        statusEl.className = 'rem-status';
      } else if (state === 'error' && !linked) {
        statusEl.textContent = 'RETRYING…';
        statusEl.className = 'rem-status paused';
        if (remHint) {
          remHint.dataset.connMsg = '1';
          if (detail === 'host-missing') remHint.textContent = 'Waiting for game tab — keep the laptop board open and re-scan if refreshed.';
          else if (detail === 'network') remHint.textContent = 'Network/Wi-Fi issue reaching PeerJS relay — retrying automatically…';
          else remHint.textContent = 'Connecting to board (' + detail + ') — retrying…';
        }
      } else if (state === 'local-only' && !linked && remHint) {
        remHint.dataset.connMsg = '1';
        remHint.textContent = 'PeerJS CDN unavailable — same-browser 2nd-tab mode only.';
      }
    }
  });

  bridge.send('HELLO');
  const helloTimer = setInterval(() => {
    if (!linked) {
      bridge.send('HELLO');
    } else {
      clearInterval(helloTimer);
    }
  }, 1500);
  syncRemoteUI();

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !linked) {
      bridge.retry();
      bridge.send('HELLO');
    }
  });

  function setTilt(nx, ny, forceSend = false) {
    const cx = Math.max(-1, Math.min(1, nx));
    const cy = Math.max(-1, Math.min(1, ny));
    bubble.style.left = `${50 + cx * 34}%`;
    bubble.style.top = `${50 + cy * 34}%`;
    angleTxt.textContent = `X: ${Math.round(cx * CONFIG.MAX_TILT_DEG)}° • Y: ${Math.round(cy * CONFIG.MAX_TILT_DEG)}°`;
    const now = performance.now();
    if (forceSend || now - lastSendAt >= 33) {
      lastSendAt = now;
      bridge.send('TILT', { x: cx, y: cy });
    }
  }

  let ptr = null;
  const fromPtr = (e) => {
    const r = pad.getBoundingClientRect();
    setTilt(((e.clientX - r.left) / r.width) * 2 - 1, ((e.clientY - r.top) / r.height) * 2 - 1);
  };
  const releasePtr = (e) => {
    if (e && ptr !== null && e.pointerId !== ptr) return;
    ptr = null;
    setTilt(0, 0, true);
  };
  pad.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    ptr = e.pointerId;
    try { pad.setPointerCapture(e.pointerId); } catch (_) {}
    fromPtr(e);
  });
  pad.addEventListener('pointermove', (e) => { if (e.pointerId === ptr) fromPtr(e); });
  pad.addEventListener('pointerup', releasePtr);
  pad.addEventListener('pointercancel', releasePtr);
  pad.addEventListener('lostpointercapture', releasePtr);

  toggleBtn.addEventListener('click', () => {
    bridge.send('START_PAUSE');
    if (hostState.phase === 'playing') hostState.paused = !hostState.paused;
    else { hostState.phase = 'playing'; hostState.paused = false; }
    syncRemoteUI();
  });

  restartBtn.addEventListener('click', () => {
    bridge.send('RESTART');
  });

  prevBtn.addEventListener('click', () => selectBoard(hostState.boardIdx - 1));
  nextBtn.addEventListener('click', () => selectBoard(hostState.boardIdx + 1));
  pickBtn.addEventListener('click', () => {
    renderRemoteLevels();
    remModal.classList.remove('hidden');
  });
  document.getElementById('btn-rem-levels-close').addEventListener('click', () => {
    remModal.classList.add('hidden');
  });

  document.getElementById('btn-rem-gyro').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.textContent = 'CHECKING…';
    if (remHint) remHint.textContent = '';
    const res = await enableDeviceGyro((g, b) => {
      raw = { g, b };
      hasReading = true;
      if (!zeroSet) { zero = { g, b }; zeroSet = true; }
      if (gyroOn && ptr === null) {
        setTilt((g - zero.g) / CONFIG.MAX_TILT_DEG, (b - zero.b) / CONFIG.MAX_TILT_DEG);
      }
    });
    if (res.ok) {
      gyroOn = true;
      if (hasReading) { zero = { ...raw }; zeroSet = true; }
      btn.textContent = 'GYRO LIVE ✓';
      btn.classList.add('active');
      if (remHint) remHint.textContent = 'Tilt your device to steer — tap Recalibrate anytime.';
    } else {
      gyroOn = false;
      btn.classList.remove('active');
      btn.textContent = 'ENABLE GYRO';
      if (remHint) {
        if (res.reason === 'insecure') remHint.textContent = 'Gyro requires HTTPS — drag the spirit-level pad instead.';
        else if (res.reason === 'denied') remHint.textContent = 'Motion permission denied — allow it in browser settings or drag the pad.';
        else if (res.reason === 'unsupported') remHint.textContent = 'This browser has no Gyro API — drag the spirit-level pad.';
        else remHint.textContent = 'No motion sensor detected — drag the spirit-level pad on desktop.';
      }
    }
  });

  document.getElementById('btn-rem-hop').addEventListener('pointerdown', (e) => { e.preventDefault(); bridge.send('HOP'); });
  document.getElementById('btn-rem-zero').addEventListener('click', () => {
    if (hasReading) {
      zero = { ...raw };
      zeroSet = true;
      setTilt(0, 0, true);
      if (remHint) remHint.textContent = 'Level zero recalibrated!';
    } else if (remHint) {
      remHint.textContent = 'Enable Gyro first or drag the spirit-level pad.';
    }
  });
  document.getElementById('btn-rem-solo').addEventListener('click', () => {
    window.location.hash = '';
    window.location.reload();
  });
}
