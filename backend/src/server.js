'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { TrackingStore } = require('./store');
const { FleetSimulator } = require('./simulator');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return Promise.resolve(req.body);
  }
  if (typeof req.body === 'string') {
    try {
      return Promise.resolve(req.body ? JSON.parse(req.body) : {});
    } catch {
      return Promise.reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
    }
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

function serveStaticFile(res, webDir, relPath) {
  const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(webDir, safePath);
  if (!fullPath.startsWith(webDir)) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }
  fs.readFile(fullPath, (err, content) => {
    if (err) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(content);
  });
}

function createApp(options = {}) {
  const isServerless = Boolean(options.serverless || process.env.VERCEL);
  const defaultDataFile = isServerless
    ? path.join('/tmp', 'canetrack-db.json')
    : path.join(__dirname, '..', 'data', 'db.json');
  const dataFile = options.dataFile || defaultDataFile;
  const webDir = options.webDir || path.join(__dirname, '..', '..', 'web-app');

  const store = new TrackingStore(dataFile, { serverless: isServerless });
  const sseClients = new Set();

  function broadcast(eventName, payload) {
    if (sseClients.size === 0) return;
    const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const clientRes of sseClients) {
      try {
        clientRes.write(msg);
      } catch {
        sseClients.delete(clientRes);
      }
    }
  }

  function handlePointIngested({ vehicle, point, newAlerts }) {
    broadcast('location', {
      vehicleId: vehicle.id,
      vehicle: {
        ...vehicle,
        connectionStatus: 'online',
        lastSeenSecondsAgo: 0,
      },
      point,
    });
    for (const alert of newAlerts) {
      if (alert) {
        broadcast('alert', alert);
      }
    }
  }

  const simulator = new FleetSimulator(store, handlePointIngested, {
    serverless: isServerless,
  });

  // Restore local simulator loop if previously running in non-serverless mode
  if (!isServerless && store.state.simulatorRunning) {
    simulator.start();
  }

  let heartbeatInterval = null;
  if (!isServerless) {
    heartbeatInterval = setInterval(() => {
      for (const clientRes of sseClients) {
        try {
          clientRes.write(': ping\n\n');
        } catch {
          sseClients.delete(clientRes);
        }
      }
    }, 20000);
    heartbeatInterval.unref();
  }

  async function handleRequest(req, res) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      });
      res.end();
      return;
    }

    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    try {
      // Static web UI routes
      if (req.method === 'GET' && !pathname.startsWith('/api/')) {
        if (pathname === '/' || pathname === '/index.html') {
          serveStaticFile(res, webDir, 'index.html');
          return;
        }
        if (pathname === '/driver' || pathname === '/driver/') {
          serveStaticFile(res, webDir, 'driver.html');
          return;
        }
        serveStaticFile(res, webDir, pathname.replace(/^\/+/, ''));
        return;
      }

      if (isServerless) {
        await store.syncBeforeRequest();
      }

      // API Health
      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          status: 'ok',
          serverless: isServerless,
          persistence: store.redis
            ? 'redis'
            : isServerless
              ? 'ephemeral_tmp'
              : 'local_file',
          vehiclesCount: Object.keys(store.state.vehicles).length,
          simulatorRunning: simulator.running,
          serverTime: new Date().toISOString(),
        });
        return;
      }

      // Full snapshot (used by serverless polling and initial loads)
      if (req.method === 'GET' && pathname === '/api/snapshot') {
        if (isServerless && simulator.running) {
          simulator.stepIfDue(2000);
          await store.saveIfDirty();
        }
        sendJson(res, 200, {
          vehicles: store.listVehicles(),
          geofences: store.listGeofences(),
          alerts: store.listAlerts(30),
          simulatorRunning: simulator.running,
        });
        return;
      }

      // SSE Stream (long-lived locally; single snapshot + retry hint in serverless)
      if (req.method === 'GET' && pathname === '/api/tracking/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: isServerless ? 'close' : 'keep-alive',
          'Access-Control-Allow-Origin': '*',
        });
        if (isServerless && simulator.running) {
          simulator.stepIfDue(2000);
          await store.saveIfDirty();
        }
        res.write(
          `retry: 2500\nevent: snapshot\ndata: ${JSON.stringify({
            vehicles: store.listVehicles(),
            geofences: store.listGeofences(),
            alerts: store.listAlerts(30),
            simulatorRunning: simulator.running,
          })}\n\n`
        );
        if (isServerless) {
          res.end();
          return;
        }
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      // Vehicles
      if (req.method === 'GET' && pathname === '/api/vehicles') {
        sendJson(res, 200, { vehicles: store.listVehicles() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/vehicles') {
        const body = await readJsonBody(req);
        const vehicle = store.createOrUpdateVehicle(body);
        await store.saveIfDirty();
        broadcast('vehicles', { vehicles: store.listVehicles() });
        sendJson(res, 201, { vehicle });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/vehicles/register-device') {
        const body = await readJsonBody(req);
        if (!body.vehicleId) {
          sendJson(res, 400, { error: 'vehicleId is required' });
          return;
        }
        const vehicle = store.createOrUpdateVehicle(body, String(body.vehicleId).trim());
        await store.saveIfDirty();
        broadcast('vehicles', { vehicles: store.listVehicles() });
        sendJson(res, 200, { vehicle });
        return;
      }

      const vehicleHistoryMatch = pathname.match(/^\/api\/vehicles\/([^/]+)\/history$/);
      if (req.method === 'GET' && vehicleHistoryMatch) {
        const id = decodeURIComponent(vehicleHistoryMatch[1]);
        const limit = url.searchParams.get('limit') || '300';
        const since = url.searchParams.get('since');
        sendJson(res, 200, {
          vehicleId: id,
          points: store.getHistory(id, limit, since),
        });
        return;
      }

      const vehicleMatch = pathname.match(/^\/api\/vehicles\/([^/]+)$/);
      if (vehicleMatch) {
        const id = decodeURIComponent(vehicleMatch[1]);
        if (req.method === 'PATCH') {
          if (!store.getVehicle(id)) {
            sendJson(res, 404, { error: 'Vehicle not found' });
            return;
          }
          const body = await readJsonBody(req);
          const vehicle = store.createOrUpdateVehicle(body, id);
          await store.saveIfDirty();
          broadcast('vehicles', { vehicles: store.listVehicles() });
          sendJson(res, 200, { vehicle });
          return;
        }
        if (req.method === 'DELETE') {
          const ok = store.deleteVehicle(id);
          if (!ok) {
            sendJson(res, 404, { error: 'Vehicle not found' });
            return;
          }
          await store.saveIfDirty();
          broadcast('vehicles', { vehicles: store.listVehicles() });
          sendJson(res, 200, { deleted: true });
          return;
        }
      }

      // Telemetry Ingestion
      if (req.method === 'POST' && pathname === '/api/tracking/ping') {
        const body = await readJsonBody(req);
        const result = store.ingestPoint(body);
        await store.saveIfDirty();
        handlePointIngested(result);
        sendJson(res, 200, {
          ok: true,
          vehicleId: result.vehicle.id,
          timestamp: result.point.timestamp,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/tracking/batch') {
        const body = await readJsonBody(req);
        const points = Array.isArray(body) ? body : body.points;
        const results = store.ingestBatch(points);
        await store.saveIfDirty();
        if (results.length > 0) {
          handlePointIngested(results[results.length - 1]);
        }
        sendJson(res, 200, {
          ok: true,
          ingested: results.length,
        });
        return;
      }

      // Geofences
      if (req.method === 'GET' && pathname === '/api/geofences') {
        sendJson(res, 200, { geofences: store.listGeofences() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/geofences') {
        const body = await readJsonBody(req);
        const geofence = store.createGeofence(body);
        await store.saveIfDirty();
        broadcast('geofences', { geofences: store.listGeofences() });
        sendJson(res, 201, { geofence });
        return;
      }

      const gfMatch = pathname.match(/^\/api\/geofences\/([^/]+)$/);
      if (req.method === 'DELETE' && gfMatch) {
        const ok = store.deleteGeofence(decodeURIComponent(gfMatch[1]));
        if (!ok) {
          sendJson(res, 404, { error: 'Geofence not found' });
          return;
        }
        await store.saveIfDirty();
        broadcast('geofences', { geofences: store.listGeofences() });
        sendJson(res, 200, { deleted: true });
        return;
      }

      // Trips
      if (req.method === 'GET' && pathname === '/api/trips') {
        sendJson(res, 200, { trips: store.listTrips() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/trips') {
        const body = await readJsonBody(req);
        const trip = store.createTrip(body);
        await store.saveIfDirty();
        broadcast('trip', trip);
        sendJson(res, 201, { trip });
        return;
      }

      // Alerts
      if (req.method === 'GET' && pathname === '/api/alerts') {
        const limit = Number(url.searchParams.get('limit')) || 50;
        sendJson(res, 200, { alerts: store.listAlerts(limit) });
        return;
      }

      // Simulator Controls
      if (req.method === 'GET' && pathname === '/api/simulator/status') {
        sendJson(res, 200, { running: simulator.running });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/simulator/start') {
        simulator.start();
        await store.saveIfDirty();
        broadcast('simulator', { running: true });
        sendJson(res, 200, { running: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/simulator/stop') {
        simulator.stop();
        await store.saveIfDirty();
        broadcast('simulator', { running: false });
        sendJson(res, 200, { running: false });
        return;
      }

      sendJson(res, 404, { error: 'Endpoint not found' });
    } catch (err) {
      const code = err.statusCode || 400;
      sendJson(res, code, { error: err.message || 'Bad request' });
    }
  }

  const server = http.createServer(handleRequest);

  function close() {
    if (simulator.timer) {
      clearInterval(simulator.timer);
      simulator.timer = null;
    }
    if (heartbeatInterval) {
      clearInterval(heartbeatInterval);
      heartbeatInterval = null;
    }
    for (const clientRes of sseClients) {
      try {
        clientRes.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    store.flush();
    return new Promise((resolve) => server.close(resolve));
  }

  return { server, store, simulator, handleRequest, close };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '0.0.0.0';
  const app = createApp();

  app.server.listen(port, host, () => {
    console.log(`CaneTrack GPS Server running on http://${host}:${port}`);
    console.log(`  Owner Web Dashboard : http://localhost:${port}/`);
    console.log(`  Driver Mobile App   : http://localhost:${port}/driver`);
  });

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createApp };
