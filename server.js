const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

// Serve static frontend files
app.use(express.static(path.join(__dirname, 'public')));

// ─── Alert Log (in-memory ring buffer) ───────────────────────────────────────
const MAX_LOG = 200;
const alertLog = [];

function pushLog(entry) {
  alertLog.push(entry);
  if (alertLog.length > MAX_LOG) alertLog.shift();
}

// ─── Core AI Logic – Rule-Based Intent Classifier ───────────────────────────
// Keeps a small sliding window per socket to detect patterns over time.

const windows = new Map(); // socketId → { lateralHistory: [], speedHistory[] }

const WINDOW_SIZE = 6; // keep last 6 readings (~6-12 seconds of data)

function getWindow(id) {
  if (!windows.has(id)) {
    windows.set(id, { lateralHistory: [], speedHistory: [], distanceHistory: [] });
  }
  return windows.get(id);
}

function updateWindow(id, data) {
  const w = getWindow(id);
  w.lateralHistory.push(data.lateral_movement);
  w.speedHistory.push(data.speed);
  w.distanceHistory.push(data.distance_to_vehicle);
  if (w.lateralHistory.length > WINDOW_SIZE) w.lateralHistory.shift();
  if (w.speedHistory.length > WINDOW_SIZE) w.speedHistory.shift();
  if (w.distanceHistory.length > WINDOW_SIZE) w.distanceHistory.shift();
}

function classifyIntent(socketId, data) {
  const {
    speed,
    acceleration,
    lateral_movement,
    distance_to_vehicle,
    lane_position
  } = data;

  const w = getWindow(socketId);

  // ── Distance trend ────────────────────────────────────────────────────────
  let distanceDecreasing = false;
  let distanceDecreasingRapidly = false;
  if (w.distanceHistory.length >= 2) {
    const prev = w.distanceHistory[w.distanceHistory.length - 2];
    const curr = distance_to_vehicle;
    distanceDecreasing = curr < prev;
    distanceDecreasingRapidly = (prev - curr) > 5; // >5 m drop per tick
  }

  // ── Lateral instability (zig-zag) ─────────────────────────────────────────
  let lateralChanges = 0;
  for (let i = 1; i < w.lateralHistory.length; i++) {
    if (
      (w.lateralHistory[i] > 0 && w.lateralHistory[i - 1] < 0) ||
      (w.lateralHistory[i] < 0 && w.lateralHistory[i - 1] > 0)
    ) {
      lateralChanges++;
    }
  }
  const zigZag = lateralChanges >= 3;

  // ── Speed inconsistency ──────────────────────────────────────────────────
  let speedVariance = 0;
  if (w.speedHistory.length >= 3) {
    const mean = w.speedHistory.reduce((a, b) => a + b, 0) / w.speedHistory.length;
    speedVariance = w.speedHistory.reduce((a, b) => a + (b - mean) ** 2, 0) / w.speedHistory.length;
  }
  const inconsistentSpeed = speedVariance > 25; // std-dev > 5 km/h

  // ── Classification (priority order) ───────────────────────────────────────

  // 1. SUDDEN BRAKING
  if (acceleration < -3 && distanceDecreasing) {
    return {
      intent: 'sudden_braking',
      label: 'Sudden Braking Risk',
      alert: '🔴 Sudden Braking Risk – Slow Down',
      severity: 'high',
      confidence: Math.min(100, Math.round(Math.abs(acceleration) / 5 * 100))
    };
  }

  // 2. OVERTAKE INTENT
  if (acceleration > 2 && lateral_movement > 0.3 && distanceDecreasing) {
    return {
      intent: 'overtake',
      label: 'Overtake Likely',
      alert: '🔴 Overtake Likely – Maintain Distance',
      severity: 'high',
      confidence: Math.min(100, Math.round((acceleration / 4 + lateral_movement) / 2 * 100))
    };
  }

  // 3. UNSTABLE DRIVER
  if (zigZag || (inconsistentSpeed && Math.abs(lateral_movement) > 0.2)) {
    return {
      intent: 'unstable',
      label: 'Unstable Driving',
      alert: '🟡 Unstable Driver Ahead – Be Alert',
      severity: 'medium',
      confidence: Math.min(100, Math.round((lateralChanges / WINDOW_SIZE) * 100))
    };
  }

  // 4. SAFE
  return {
    intent: 'safe',
    label: 'Safe Driving',
    alert: '🟢 Safe Driving Conditions',
    severity: 'low',
    confidence: 95
  };
}

// ─── Socket.io Real-Time Communication ───────────────────────────────────────

io.on('connection', (socket) => {
  console.log(`✅ Client connected: ${socket.id}`);

  socket.on('driving_data', (data) => {
    const ts = Date.now();

    // Update sliding window
    updateWindow(socket.id, data);

    // Classify intent
    const result = classifyIntent(socket.id, data);

    const response = {
      timestamp: ts,
      input: data,
      prediction: result
    };

    // Log alert
    pushLog({ ...response, socketId: socket.id });

    // Send result back instantly
    socket.emit('prediction', response);
  });

  socket.on('disconnect', () => {
    console.log(`❌ Client disconnected: ${socket.id}`);
    windows.delete(socket.id);
  });
});

// ─── REST endpoint to fetch recent alert log ────────────────────────────────
app.get('/api/alerts', (_req, res) => {
  res.json(alertLog.slice(-50));
});

// ─── Start Server ────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`\n🚗 Ride Intent Predictor running at http://localhost:${PORT}\n`);
});
