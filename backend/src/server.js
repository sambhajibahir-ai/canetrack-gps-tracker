'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { TrackingStore } = require('./store');
const { FleetSimulator } = require('./simulator');
const {
  normalizeClientId,
  signToken,
  verifyToken,
  constantTimeMatch,
} = require('./auth');

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'ATB-123456789';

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

function extractBearerToken(req, url) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  const queryToken = url.searchParams.get('token');
  return queryToken ? queryToken.trim() : null;
}

function createApp(options = {}) {
  const isServerless = Boolean(options.serverless || process.env.VERCEL);
  const defaultDataFile = isServerless
    ? path.join('/tmp', 'canetrack-db.json')
    : path.join(__dirname, '..', 'data', 'db.json');
  const dataFile = options.dataFile || defaultDataFile;
  const webDir = options.webDir || path.join(__dirname, '..', '..', 'web-app');

  const store = new TrackingStore(dataFile, { serverless: isServerless });
  const sseClients = new Map(); // res -> clientId

  function broadcast(clientId, eventName, payload) {
    if (sseClients.size === 0) return;
    const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const [clientRes, cid] of sseClients.entries()) {
      if (cid !== clientId) continue;
      try {
        clientRes.write(msg);
      } catch {
        sseClients.delete(clientRes);
      }
    }
  }

  function handlePointIngested(clientId, { vehicle, point, newAlerts, skippedByOwnerStop }) {
    if (skippedByOwnerStop || !point) return;
    broadcast(clientId, 'location', {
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
        broadcast(clientId, 'alert', alert);
      }
    }
  }

  const simulator = new FleetSimulator(store, handlePointIngested, {
    serverless: isServerless,
  });

  if (!isServerless) {
    for (const ws of Object.values(store.state.workspaces)) {
      if (ws.simulatorRunning) {
        simulator.start(ws.clientId);
      }
    }
  }

  let heartbeatInterval = null;
  if (!isServerless) {
    heartbeatInterval = setInterval(() => {
      for (const clientRes of sseClients.keys()) {
        try {
          clientRes.write(': ping\n\n');
        } catch {
          sseClients.delete(clientRes);
        }
      }
    }, 20000);
    heartbeatInterval.unref();
  }

  function requireOwner(req, url) {
    const token = extractBearerToken(req, url);
    const claims = verifyToken(token, store.getAuthSecret());
    if (!claims || claims.role !== 'owner' || !claims.clientId) {
      throw Object.assign(new Error('Owner authentication required'), { statusCode: 401 });
    }
    store.requireWorkspace(claims.clientId);
    return claims;
  }

  function requireAdmin(req, url) {
    const token = extractBearerToken(req, url);
    const claims = verifyToken(token, store.getAuthSecret());
    if (!claims || claims.role !== 'admin') {
      throw Object.assign(new Error('Admin authentication required'), { statusCode: 401 });
    }
    return claims;
  }

  function authenticateTelemetry(req, url, body) {
    const token = extractBearerToken(req, url);
    if (token) {
      const claims = verifyToken(token, store.getAuthSecret());
      if (claims && (claims.role === 'owner' || claims.role === 'driver') && claims.clientId) {
        store.requireWorkspace(claims.clientId);
        if (claims.role === 'driver') {
          const targetVehId = String(
            body?.vehicleId ||
              (Array.isArray(body?.points) ? body.points[0]?.vehicleId : '') ||
              claims.vehicleId ||
              ''
          ).trim();
          const veh = targetVehId ? store.getVehicle(claims.clientId, targetVehId) : null;
          if (veh) {
            if (
              claims.sessionVersion !== undefined &&
              (veh.driverSessionVersion || 1) !== claims.sessionVersion
            ) {
              throw Object.assign(new Error('Disconnected by Owner'), { statusCode: 401 });
            }
          }
        }
        return claims;
      }
    }

    const clientIdRaw = body?.clientId;
    const otp = body?.otp;
    if (clientIdRaw && otp) {
      const clientId = normalizeClientId(clientIdRaw);
      const vehicleId =
        body.vehicleId || (Array.isArray(body.points) ? body.points[0]?.vehicleId : '') || '';
      if (store.verifyDriverOtp(clientId, vehicleId, otp)) {
        return { role: 'driver', clientId, vehicleId };
      }
    }

    throw Object.assign(new Error('Invalid or missing Client Code / Driver OTP'), { statusCode: 401 });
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
        if (pathname === '/admin' || pathname === '/admin/') {
          serveStaticFile(res, webDir, 'admin.html');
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
          workspacesCount: Object.keys(store.state.workspaces).length,
          serverTime: new Date().toISOString(),
        });
        return;
      }

      // ---- Super Admin Endpoints ----
      if (req.method === 'POST' && pathname === '/api/admin/login') {
        const body = await readJsonBody(req);
        if (!constantTimeMatch(String(body.password || ''), ADMIN_PASSWORD)) {
          sendJson(res, 401, { error: 'Invalid Admin password' });
          return;
        }
        const token = signToken(
          { role: 'admin', user: 'atb-admin' },
          store.getAuthSecret(),
          12 * 3600
        );
        sendJson(res, 200, { token, role: 'admin' });
        return;
      }

      if (pathname.startsWith('/api/admin/')) {
        requireAdmin(req, url);

        if (req.method === 'GET' && pathname === '/api/admin/overview') {
          sendJson(res, 200, {
            clients: store.listClients(),
            serverless: isServerless,
            persistence: store.redis
              ? 'redis'
              : isServerless
                ? 'ephemeral_tmp'
                : 'local_file',
            serverTime: new Date().toISOString(),
          });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/clients') {
          const body = await readJsonBody(req);
          const client = store.registerClient({
            clientId: body.clientId,
            clientName: body.clientName,
            password: body.password,
            contactPhone: body.contactPhone,
            notes: body.notes,
            active: body.active !== undefined ? Boolean(body.active) : true,
          });
          await store.saveIfDirty();
          sendJson(res, 201, { client });
          return;
        }

        const adminVehDisconnectMatch = pathname.match(
          /^\/api\/admin\/clients\/([^/]+)\/vehicles\/([^/]+)\/disconnect-driver$/
        );
        if (req.method === 'POST' && adminVehDisconnectMatch) {
          const cid = normalizeClientId(decodeURIComponent(adminVehDisconnectMatch[1]));
          const vid = decodeURIComponent(adminVehDisconnectMatch[2]);
          const { vehicle, alert } = store.disconnectDriverPhone(cid, vid);
          await store.saveIfDirty();
          broadcast(cid, 'vehicles', { vehicles: store.listVehicles(cid) });
          if (alert) broadcast(cid, 'alert', alert);
          sendJson(res, 200, { vehicle });
          return;
        }

        const adminVehGpsMatch = pathname.match(
          /^\/api\/admin\/clients\/([^/]+)\/vehicles\/([^/]+)\/gps-control$/
        );
        if (req.method === 'POST' && adminVehGpsMatch) {
          const cid = normalizeClientId(decodeURIComponent(adminVehGpsMatch[1]));
          const vid = decodeURIComponent(adminVehGpsMatch[2]);
          const body = await readJsonBody(req);
          const enabled =
            typeof body.gpsEnabled === 'boolean'
              ? body.gpsEnabled
              : String(body.command || '').toLowerCase() !== 'stop';
          const { vehicle, alert } = store.setVehicleGpsEnabled(cid, vid, enabled);
          await store.saveIfDirty();
          broadcast(cid, 'vehicles', { vehicles: store.listVehicles(cid) });
          if (alert) broadcast(cid, 'alert', alert);
          sendJson(res, 200, { vehicle });
          return;
        }

        const adminVehItemMatch = pathname.match(
          /^\/api\/admin\/clients\/([^/]+)\/vehicles\/([^/]+)$/
        );
        if (req.method === 'DELETE' && adminVehItemMatch) {
          const cid = normalizeClientId(decodeURIComponent(adminVehItemMatch[1]));
          const vid = decodeURIComponent(adminVehItemMatch[2]);
          const ok = store.deleteVehicle(cid, vid);
          if (!ok) {
            sendJson(res, 404, { error: 'Vehicle not found' });
            return;
          }
          await store.saveIfDirty();
          broadcast(cid, 'vehicles', { vehicles: store.listVehicles(cid) });
          sendJson(res, 200, { deleted: true });
          return;
        }

        const adminVehListMatch = pathname.match(/^\/api\/admin\/clients\/([^/]+)\/vehicles$/);
        if (adminVehListMatch) {
          const cid = normalizeClientId(decodeURIComponent(adminVehListMatch[1]));
          store.requireWorkspace(cid, { allowSuspended: true });
          if (req.method === 'GET') {
            const ws = store.requireWorkspace(cid, { allowSuspended: true });
            const vehicles = Object.values(ws.vehicles || {});
            sendJson(res, 200, { clientId: cid, vehicles });
            return;
          }
          if (req.method === 'POST') {
            const body = await readJsonBody(req);
            const vehicle = store.createOrUpdateVehicle(cid, body);
            await store.saveIfDirty();
            broadcast(cid, 'vehicles', { vehicles: store.listVehicles(cid) });
            sendJson(res, 201, { vehicle });
            return;
          }
        }

        const adminOwnerOtpMatch = pathname.match(/^\/api\/admin\/clients\/([^/]+)\/owner-otp$/);
        if (req.method === 'POST' && adminOwnerOtpMatch) {
          const cid = normalizeClientId(decodeURIComponent(adminOwnerOtpMatch[1]));
          const result = store.generateOwnerOtp(cid, { allowSuspended: true });
          await store.saveIfDirty();
          sendJson(res, 200, result);
          return;
        }

        const adminDriverOtpMatch = pathname.match(/^\/api\/admin\/clients\/([^/]+)\/driver-otp$/);
        if (req.method === 'POST' && adminDriverOtpMatch) {
          const cid = normalizeClientId(decodeURIComponent(adminDriverOtpMatch[1]));
          const body = await readJsonBody(req);
          const result = store.generateDriverOtp(cid, body.vehicleId || 'ANY', {
            allowSuspended: true,
          });
          await store.saveIfDirty();
          sendJson(res, 200, result);
          return;
        }

        const adminCredsMatch = pathname.match(/^\/api\/admin\/clients\/([^/]+)\/credentials$/);
        if (req.method === 'GET' && adminCredsMatch) {
          const cid = normalizeClientId(decodeURIComponent(adminCredsMatch[1]));
          const credentials = store.getClientCredentials(cid);
          sendJson(res, 200, { credentials });
          return;
        }

        const adminExportMatch = pathname.match(/^\/api\/admin\/clients\/([^/]+)\/export$/);
        if (req.method === 'GET' && adminExportMatch) {
          const cid = normalizeClientId(decodeURIComponent(adminExportMatch[1]));
          const exportData = store.exportClientData(cid);
          sendJson(res, 200, exportData);
          return;
        }

        const adminImpersonateMatch = pathname.match(
          /^\/api\/admin\/clients\/([^/]+)\/impersonate$/
        );
        if (req.method === 'POST' && adminImpersonateMatch) {
          const cid = normalizeClientId(decodeURIComponent(adminImpersonateMatch[1]));
          const ws = store.requireWorkspace(cid, { allowSuspended: true });
          const token = signToken(
            { role: 'owner', clientId: ws.clientId, clientName: ws.clientName },
            store.getAuthSecret()
          );
          sendJson(res, 200, {
            token,
            client: { clientId: ws.clientId, clientName: ws.clientName },
          });
          return;
        }

        const adminClientMatch = pathname.match(/^\/api\/admin\/clients\/([^/]+)$/);
        if (adminClientMatch) {
          const cid = normalizeClientId(decodeURIComponent(adminClientMatch[1]));
          if (req.method === 'PATCH') {
            const body = await readJsonBody(req);
            const client = store.updateClient(cid, body);
            if (client.active === false) {
              simulator.stop(cid);
            }
            await store.saveIfDirty();
            sendJson(res, 200, { client });
            return;
          }
          if (req.method === 'DELETE') {
            simulator.stop(cid);
            const ok = store.deleteClient(cid);
            if (!ok) {
              sendJson(res, 404, { error: 'Client not found' });
              return;
            }
            await store.saveIfDirty();
            sendJson(res, 200, { deleted: true });
            return;
          }
        }

        sendJson(res, 404, { error: 'Admin endpoint not found' });
        return;
      }

      // ---- Auth Endpoints ----
      if (req.method === 'POST' && pathname === '/api/auth/register-client') {
        const body = await readJsonBody(req);
        const client = store.registerClient({
          clientId: body.clientId,
          clientName: body.clientName,
          password: body.password,
          contactPhone: body.contactPhone,
          active: false,
        });
        await store.saveIfDirty();
        sendJson(res, 201, {
          pendingApproval: true,
          client,
          message: `Client "${client.clientId}" registered in Suspended mode. Ask ATB Admin to activate it before logging in.`,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody(req);
        const client = store.authenticateOwner({
          clientId: body.clientId,
          password: body.password,
          otp: body.otp,
        });
        await store.saveIfDirty();
        const token = signToken(
          { role: 'owner', clientId: client.clientId, clientName: client.clientName },
          store.getAuthSecret()
        );
        sendJson(res, 200, { token, client });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/driver-login') {
        const body = await readJsonBody(req);
        const clientId = normalizeClientId(body.clientId);
        const vehicleId = String(body.vehicleId || '').trim();
        const otp = String(body.otp || '').trim();
        if (!vehicleId) {
          sendJson(res, 400, { error: 'vehicleId is required' });
          return;
        }
        if (!store.verifyDriverOtp(clientId, vehicleId, otp)) {
          sendJson(res, 401, { error: 'Invalid Client Code or Driver OTP' });
          return;
        }
        const vehicle = store.getVehicle(clientId, vehicleId);
        if (!vehicle) {
          sendJson(res, 404, {
            error: `Vehicle "${vehicleId}" is not registered by the Owner`,
          });
          return;
        }
        const { vehicle: connectedVeh, alert } = store.markDriverConnected(clientId, vehicle.id);
        await store.saveIfDirty();
        broadcast(clientId, 'vehicles', { vehicles: store.listVehicles(clientId) });
        if (alert) broadcast(clientId, 'alert', alert);
        const token = signToken(
          {
            role: 'driver',
            clientId,
            vehicleId: connectedVeh.id,
            sessionVersion: connectedVeh.driverSessionVersion || 1,
          },
          store.getAuthSecret(),
          30 * 24 * 3600
        );
        sendJson(res, 200, {
          token,
          clientId,
          vehicleId: connectedVeh.id,
          vehicleName: connectedVeh.name,
          vehicleType: connectedVeh.type,
          driverConnected: true,
          gpsEnabled: connectedVeh.gpsEnabled !== false,
          command: connectedVeh.gpsEnabled === false ? 'stop' : 'start',
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/auth/me') {
        const claims = requireOwner(req, url);
        const ws = store.requireWorkspace(claims.clientId);
        sendJson(res, 200, {
          clientId: ws.clientId,
          clientName: ws.clientName,
          role: claims.role,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/owner-otp') {
        const claims = requireOwner(req, url);
        const result = store.generateOwnerOtp(claims.clientId);
        await store.saveIfDirty();
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/driver-otp') {
        const claims = requireOwner(req, url);
        const body = await readJsonBody(req);
        const result = store.generateDriverOtp(claims.clientId, body.vehicleId || 'ANY');
        await store.saveIfDirty();
        broadcast(claims.clientId, 'vehicles', {
          vehicles: store.listVehicles(claims.clientId),
        });
        sendJson(res, 200, result);
        return;
      }

      // ---- Driver Remote Command Check & Telemetry Ingestion ----
      if (req.method === 'GET' && pathname === '/api/driver/command') {
        const qVehicleId = url.searchParams.get('vehicleId') || '';
        const qClientId = url.searchParams.get('clientId') || '';
        const qOtp = url.searchParams.get('otp') || '';
        const claims = authenticateTelemetry(req, url, {
          clientId: qClientId,
          otp: qOtp,
          vehicleId: qVehicleId,
        });
        const targetVehId = String(qVehicleId || claims.vehicleId || '').trim();
        const vehicle = store.getVehicle(claims.clientId, targetVehId);
        if (!vehicle) {
          sendJson(res, 404, {
            exists: false,
            gpsEnabled: false,
            command: 'removed',
            error: 'Vehicle removed or not registered by Owner',
          });
          return;
        }
        if (vehicle.driverConnected === false) {
          sendJson(res, 401, {
            exists: true,
            driverConnected: false,
            gpsEnabled: false,
            command: 'disconnected',
            error: 'Disconnected by Owner',
          });
          return;
        }
        sendJson(res, 200, {
          exists: true,
          driverConnected: true,
          clientId: claims.clientId,
          vehicleId: vehicle.id,
          vehicleName: vehicle.name,
          vehicleType: vehicle.type,
          gpsEnabled: vehicle.gpsEnabled !== false,
          command: vehicle.gpsEnabled === false ? 'stop' : 'start',
          updatedAt: vehicle.gpsCommandUpdatedAt || vehicle.updatedAt,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/vehicles/register-device') {
        const body = await readJsonBody(req);
        const claims = authenticateTelemetry(req, url, body);
        if (!body.vehicleId) {
          sendJson(res, 400, { error: 'vehicleId is required' });
          return;
        }
        const vehicle = store.getVehicle(claims.clientId, String(body.vehicleId).trim());
        if (!vehicle) {
          sendJson(res, 404, {
            error: 'Only the Owner can add vehicles. Ask the Owner to register this Vehicle ID first.',
          });
          return;
        }
        sendJson(res, 200, {
          vehicle,
          gpsEnabled: vehicle.gpsEnabled !== false,
          command: vehicle.gpsEnabled === false ? 'stop' : 'start',
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/tracking/ping') {
        const body = await readJsonBody(req);
        const claims = authenticateTelemetry(req, url, body);
        const result = store.ingestPoint(claims.clientId, body);
        await store.saveIfDirty();
        handlePointIngested(claims.clientId, result);
        sendJson(res, 200, {
          ok: true,
          accepted: !result.skippedByOwnerStop,
          skipped: Boolean(result.skippedByOwnerStop),
          gpsEnabled: result.vehicle.gpsEnabled !== false,
          command: result.vehicle.gpsEnabled === false ? 'stop' : 'start',
          clientId: claims.clientId,
          vehicleId: result.vehicle.id,
          timestamp: result.point ? result.point.timestamp : null,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/tracking/batch') {
        const body = await readJsonBody(req);
        const claims = authenticateTelemetry(req, url, body);
        const points = Array.isArray(body) ? body : body.points;
        const results = store.ingestBatch(claims.clientId, points);
        await store.saveIfDirty();
        const acceptedResults = results.filter((r) => !r.skippedByOwnerStop && r.point);
        if (acceptedResults.length > 0) {
          handlePointIngested(
            claims.clientId,
            acceptedResults[acceptedResults.length - 1]
          );
        }
        const lastVeh = results.length > 0 ? results[results.length - 1].vehicle : null;
        const gpsEnabled = lastVeh ? lastVeh.gpsEnabled !== false : true;
        sendJson(res, 200, {
          ok: true,
          clientId: claims.clientId,
          ingested: acceptedResults.length,
          skipped: results.length - acceptedResults.length,
          gpsEnabled,
          command: gpsEnabled ? 'start' : 'stop',
        });
        return;
      }

      // ---- Owner-Scoped Fleet Endpoints ----
      const owner = requireOwner(req, url);
      const clientId = owner.clientId;

      if (req.method === 'GET' && pathname === '/api/snapshot') {
        if (isServerless && simulator.isRunning(clientId)) {
          simulator.stepIfDue(clientId, 2000);
          await store.saveIfDirty();
        }
        const ws = store.requireWorkspace(clientId);
        sendJson(res, 200, {
          clientId: ws.clientId,
          clientName: ws.clientName,
          vehicles: store.listVehicles(clientId),
          geofences: store.listGeofences(clientId),
          alerts: store.listAlerts(clientId, 30),
          simulatorRunning: simulator.isRunning(clientId),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/tracking/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: isServerless ? 'close' : 'keep-alive',
          'Access-Control-Allow-Origin': '*',
        });
        if (isServerless && simulator.isRunning(clientId)) {
          simulator.stepIfDue(clientId, 2000);
          await store.saveIfDirty();
        }
        const ws = store.requireWorkspace(clientId);
        res.write(
          `retry: 2500\nevent: snapshot\ndata: ${JSON.stringify({
            clientId: ws.clientId,
            clientName: ws.clientName,
            vehicles: store.listVehicles(clientId),
            geofences: store.listGeofences(clientId),
            alerts: store.listAlerts(clientId, 30),
            simulatorRunning: simulator.isRunning(clientId),
          })}\n\n`
        );
        if (isServerless) {
          res.end();
          return;
        }
        sseClients.set(res, clientId);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/vehicles') {
        sendJson(res, 200, { vehicles: store.listVehicles(clientId) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/vehicles') {
        const body = await readJsonBody(req);
        const vehicle = store.createOrUpdateVehicle(clientId, body);
        await store.saveIfDirty();
        broadcast(clientId, 'vehicles', { vehicles: store.listVehicles(clientId) });
        sendJson(res, 201, { vehicle });
        return;
      }

      const vehicleHistoryMatch = pathname.match(/^\/api\/vehicles\/([^/]+)\/history$/);
      if (req.method === 'GET' && vehicleHistoryMatch) {
        const id = decodeURIComponent(vehicleHistoryMatch[1]);
        const limit = url.searchParams.get('limit') || '300';
        const since = url.searchParams.get('since');
        sendJson(res, 200, {
          vehicleId: id,
          points: store.getHistory(clientId, id, limit, since),
        });
        return;
      }

      const vehicleDisconnectMatch = pathname.match(/^\/api\/vehicles\/([^/]+)\/disconnect-driver$/);
      if (req.method === 'POST' && vehicleDisconnectMatch) {
        const id = decodeURIComponent(vehicleDisconnectMatch[1]);
        const { vehicle, alert } = store.disconnectDriverPhone(clientId, id);
        await store.saveIfDirty();
        broadcast(clientId, 'vehicles', { vehicles: store.listVehicles(clientId) });
        if (alert) broadcast(clientId, 'alert', alert);
        sendJson(res, 200, { vehicle });
        return;
      }

      const vehicleGpsControlMatch = pathname.match(/^\/api\/vehicles\/([^/]+)\/gps-control$/);
      if (req.method === 'POST' && vehicleGpsControlMatch) {
        const id = decodeURIComponent(vehicleGpsControlMatch[1]);
        const body = await readJsonBody(req);
        const enabled =
          typeof body.gpsEnabled === 'boolean'
            ? body.gpsEnabled
            : String(body.command || '').toLowerCase() !== 'stop';
        const { vehicle, alert } = store.setVehicleGpsEnabled(clientId, id, enabled);
        await store.saveIfDirty();
        broadcast(clientId, 'vehicles', { vehicles: store.listVehicles(clientId) });
        if (alert) broadcast(clientId, 'alert', alert);
        sendJson(res, 200, {
          vehicle,
          gpsEnabled: vehicle.gpsEnabled,
          command: vehicle.gpsEnabled ? 'start' : 'stop',
        });
        return;
      }

      const vehicleMatch = pathname.match(/^\/api\/vehicles\/([^/]+)$/);
      if (vehicleMatch) {
        const id = decodeURIComponent(vehicleMatch[1]);
        if (req.method === 'PATCH') {
          if (!store.getVehicle(clientId, id)) {
            sendJson(res, 404, { error: 'Vehicle not found' });
            return;
          }
          const body = await readJsonBody(req);
          const vehicle = store.createOrUpdateVehicle(clientId, body, id);
          await store.saveIfDirty();
          broadcast(clientId, 'vehicles', { vehicles: store.listVehicles(clientId) });
          sendJson(res, 200, { vehicle });
          return;
        }
        if (req.method === 'DELETE') {
          const ok = store.deleteVehicle(clientId, id);
          if (!ok) {
            sendJson(res, 404, { error: 'Vehicle not found' });
            return;
          }
          await store.saveIfDirty();
          broadcast(clientId, 'vehicles', { vehicles: store.listVehicles(clientId) });
          sendJson(res, 200, { deleted: true });
          return;
        }
      }

      if (req.method === 'GET' && pathname === '/api/geofences') {
        sendJson(res, 200, { geofences: store.listGeofences(clientId) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/geofences') {
        const body = await readJsonBody(req);
        const geofence = store.createGeofence(clientId, body);
        await store.saveIfDirty();
        broadcast(clientId, 'geofences', { geofences: store.listGeofences(clientId) });
        sendJson(res, 201, { geofence });
        return;
      }

      const gfMatch = pathname.match(/^\/api\/geofences\/([^/]+)$/);
      if (req.method === 'DELETE' && gfMatch) {
        const ok = store.deleteGeofence(clientId, decodeURIComponent(gfMatch[1]));
        if (!ok) {
          sendJson(res, 404, { error: 'Geofence not found' });
          return;
        }
        await store.saveIfDirty();
        broadcast(clientId, 'geofences', { geofences: store.listGeofences(clientId) });
        sendJson(res, 200, { deleted: true });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/trips') {
        sendJson(res, 200, { trips: store.listTrips(clientId) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/trips') {
        const body = await readJsonBody(req);
        const trip = store.createTrip(clientId, body);
        await store.saveIfDirty();
        broadcast(clientId, 'trip', trip);
        sendJson(res, 201, { trip });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/alerts') {
        const limit = Number(url.searchParams.get('limit')) || 50;
        sendJson(res, 200, { alerts: store.listAlerts(clientId, limit) });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/simulator/status') {
        sendJson(res, 200, { running: simulator.isRunning(clientId) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/simulator/start') {
        simulator.start(clientId);
        await store.saveIfDirty();
        broadcast(clientId, 'simulator', { running: true });
        sendJson(res, 200, { running: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/simulator/stop') {
        simulator.stop(clientId);
        await store.saveIfDirty();
        broadcast(clientId, 'simulator', { running: false });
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
    simulator.stopAll();
    if (heartbeatInterval) {
      clearInterval(heartbeatInterval);
      heartbeatInterval = null;
    }
    for (const clientRes of sseClients.keys()) {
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
