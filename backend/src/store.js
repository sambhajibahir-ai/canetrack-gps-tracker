'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  normalizeClientId,
  hashPassword,
  verifyPassword,
  generateNumericOtp,
  constantTimeMatch,
  encryptSecret,
  decryptSecret,
} = require('./auth');

const VEHICLE_TYPES = new Set(['cutter', 'tractor', 'truck', 'support']);
const LOAD_STATUSES = new Set([
  'idle',
  'cutting',
  'loading',
  'loaded_to_mill',
  'unloading',
  'returning_empty',
]);

const MAX_HISTORY_PER_VEHICLE = 2000;
const MAX_ALERTS = 200;
const MAX_TRIPS = 500;
const OVERSPEED_KMH = {
  cutter: 25,
  tractor: 35,
  truck: 65,
  support: 80,
};

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function isValidCoord(lat, lng) {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

function generateId(prefix) {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

function createWorkspace(clientId, clientName, passwordHash, extra = {}) {
  return {
    clientId,
    clientName: String(clientName || clientId).trim(),
    passwordHash,
    encryptedPassword: extra.encryptedPassword || null,
    active: extra.active !== undefined ? Boolean(extra.active) : false,
    contactPhone: String(extra.contactPhone || '').trim(),
    notes: String(extra.notes || '').trim(),
    createdAt: new Date().toISOString(),
    ownerOtps: [],
    driverOtps: [],
    vehicles: {},
    history: {},
    geofences: [
      {
        id: 'gf_mill_default',
        name: 'Sahakari Sugar Mill (Weighbridge)',
        kind: 'mill',
        lat: 18.5204,
        lng: 73.8567,
        radiusMeters: 350,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'gf_field_north',
        name: 'North Sugarcane Plot A-12',
        kind: 'field',
        lat: 18.564,
        lng: 73.808,
        radiusMeters: 500,
        createdAt: new Date().toISOString(),
      },
    ],
    trips: [],
    alerts: [],
    simulatorRunning: false,
    simulatorTick: 0,
    simulatorLastStepMs: 0,
    simulatorActors: null,
  };
}

function defaultState() {
  const authSecret = process.env.AUTH_SECRET || crypto.randomBytes(32).toString('hex');
  const demo = createWorkspace('DEMO', 'Demo Fleet', hashPassword('demo123'), {
    active: true,
    encryptedPassword: encryptSecret('demo123', authSecret),
  });
  demo.driverOtps.push({
    code: '123456',
    vehicleId: 'ANY',
    expiresAt: Date.now() + 365 * 24 * 3600 * 1000,
  });
  return {
    authSecret,
    workspaces: {
      DEMO: demo,
    },
  };
}

function getRedisConfig() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
  if (url && token) {
    return { url: url.replace(/\/+$/, ''), token };
  }
  return null;
}

class TrackingStore {
  constructor(dataFile, options = {}) {
    this.dataFile = dataFile;
    this.dataDir = path.dirname(dataFile);
    this.serverless = Boolean(options.serverless || process.env.VERCEL);
    this.redis = getRedisConfig();
    this.redisKey = process.env.CANETRACK_REDIS_KEY || 'canetrack:state:v2';
    this.state = defaultState();
    this._saveTimer = null;
    this._dirty = false;
    this._loadedLocal = false;
    this._loadLocal();
  }

  getAuthSecret() {
    if (process.env.AUTH_SECRET) return process.env.AUTH_SECRET;
    if (!this.state.authSecret) {
      this.state.authSecret = crypto.randomBytes(32).toString('hex');
      this._scheduleSave();
    }
    return this.state.authSecret;
  }

  _applyParsedState(parsed) {
    if (!parsed || typeof parsed !== 'object') return;
    if (parsed.workspaces && typeof parsed.workspaces === 'object') {
      this.state = {
        authSecret: parsed.authSecret || this.state.authSecret || crypto.randomBytes(32).toString('hex'),
        workspaces: parsed.workspaces,
      };
    }
    if (!this.state.workspaces.DEMO) {
      this.state.workspaces.DEMO = defaultState().workspaces.DEMO;
    }
  }

  _loadLocal() {
    if (this._loadedLocal) return;
    this._loadedLocal = true;
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      if (!fs.existsSync(this.dataFile)) {
        this._writeSync();
        return;
      }
      const raw = fs.readFileSync(this.dataFile, 'utf8');
      this._applyParsedState(JSON.parse(raw));
    } catch (err) {
      console.error('Failed to load database file, starting fresh:', err.message);
      this.state = defaultState();
    }
  }

  async syncBeforeRequest() {
    if (!this.redis) {
      this.redis = getRedisConfig();
    }
    if (!this.redis) return;
    try {
      const res = await fetch(`${this.redis.url}/get/${encodeURIComponent(this.redisKey)}`, {
        headers: { Authorization: `Bearer ${this.redis.token}` },
      });
      if (!res.ok) return;
      const data = await res.json();
      if (typeof data.result === 'string' && data.result.length > 0) {
        let parsed = JSON.parse(data.result);
        if (typeof parsed === 'string') {
          parsed = JSON.parse(parsed);
        }
        this._applyParsedState(parsed);
      }
    } catch (err) {
      console.error('Redis load warning:', err.message);
    }
  }

  _scheduleSave() {
    this._dirty = true;
    if (this.serverless) return;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._dirty = false;
      this._writeSync();
    }, 350);
  }

  _writeSync() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const tmpFile = `${this.dataFile}.tmp`;
      fs.writeFileSync(tmpFile, JSON.stringify(this.state, null, 2), 'utf8');
      fs.renameSync(tmpFile, this.dataFile);
    } catch (err) {
      console.error('File write warning:', err.message);
    }
  }

  async saveIfDirty() {
    if (!this._dirty) return;
    this._dirty = false;
    this._writeSync();
    if (!this.redis) {
      this.redis = getRedisConfig();
    }
    if (this.redis) {
      try {
        const res = await fetch(`${this.redis.url}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.redis.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(['SET', this.redisKey, JSON.stringify(this.state)]),
        });
        if (!res.ok) {
          console.error('Redis save HTTP warning:', res.status);
        }
      } catch (err) {
        console.error('Redis save warning:', err.message);
      }
    }
  }

  flush() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this._dirty = false;
    this._writeSync();
  }

  // ---- Client Auth & OTP Management ----

  getWorkspace(clientId) {
    const id = normalizeClientId(clientId || 'DEMO');
    return this.state.workspaces[id] || null;
  }

  requireWorkspace(clientId, options = {}) {
    const ws = this.getWorkspace(clientId);
    if (!ws) {
      throw Object.assign(new Error('Unknown Client Code'), { statusCode: 404 });
    }
    if (!options.allowSuspended && ws.active === false) {
      throw Object.assign(new Error('Client workspace is suspended by Admin'), {
        statusCode: 403,
      });
    }
    return ws;
  }

  listClients() {
    const now = Date.now();
    return Object.values(this.state.workspaces).map((ws) => {
      const vehicles = Object.values(ws.vehicles || {});
      const onlineCount = vehicles.filter((v) => {
        const ts = v.lastLocation ? Date.parse(v.lastLocation.timestamp) : 0;
        return ts && now - ts <= 60000;
      }).length;
      return {
        clientId: ws.clientId,
        clientName: ws.clientName,
        active: ws.active !== false,
        contactPhone: ws.contactPhone || '',
        notes: ws.notes || '',
        createdAt: ws.createdAt,
        vehiclesCount: vehicles.length,
        onlineCount,
        geofencesCount: (ws.geofences || []).length,
        alertsCount: (ws.alerts || []).length,
        simulatorRunning: Boolean(ws.simulatorRunning),
      };
    });
  }

  registerClient({ clientId, clientName, password, contactPhone, notes, active }) {
    const id = normalizeClientId(clientId);
    if (this.state.workspaces[id]) {
      throw Object.assign(new Error(`Client Code "${id}" is already registered`), { statusCode: 409 });
    }
    const passwordHash = hashPassword(password);
    const encryptedPassword = encryptSecret(password, this.getAuthSecret());
    const ws = createWorkspace(id, clientName || id, passwordHash, {
      encryptedPassword,
      contactPhone,
      notes,
      active,
    });
    this.state.workspaces[id] = ws;
    this._scheduleSave();
    return {
      clientId: ws.clientId,
      clientName: ws.clientName,
      active: ws.active,
      contactPhone: ws.contactPhone,
      notes: ws.notes,
    };
  }

  updateClient(clientId, payload) {
    const ws = this.requireWorkspace(clientId, { allowSuspended: true });
    if (payload.clientName !== undefined && String(payload.clientName).trim()) {
      ws.clientName = String(payload.clientName).trim();
    }
    if (payload.password !== undefined && String(payload.password).length > 0) {
      ws.passwordHash = hashPassword(payload.password);
      ws.encryptedPassword = encryptSecret(payload.password, this.getAuthSecret());
    }
    if (payload.active !== undefined) {
      ws.active = Boolean(payload.active);
    }
    if (payload.contactPhone !== undefined) {
      ws.contactPhone = String(payload.contactPhone).trim();
    }
    if (payload.notes !== undefined) {
      ws.notes = String(payload.notes).trim();
    }
    this._scheduleSave();
    return {
      clientId: ws.clientId,
      clientName: ws.clientName,
      active: ws.active !== false,
      contactPhone: ws.contactPhone || '',
      notes: ws.notes || '',
    };
  }

  deleteClient(clientId) {
    const id = normalizeClientId(clientId);
    if (id === 'DEMO') {
      throw Object.assign(new Error('DEMO workspace cannot be deleted'), { statusCode: 400 });
    }
    if (!this.state.workspaces[id]) {
      return false;
    }
    delete this.state.workspaces[id];
    this._scheduleSave();
    return true;
  }

  getClientCredentials(clientId) {
    const ws = this.requireWorkspace(clientId, { allowSuspended: true });
    let password = decryptSecret(ws.encryptedPassword, this.getAuthSecret());
    if (!password && ws.clientId === 'DEMO' && verifyPassword('demo123', ws.passwordHash)) {
      password = 'demo123';
    }
    const now = Date.now();
    const ownerOtps = (ws.ownerOtps || [])
      .filter((o) => o.expiresAt > now)
      .map((o) => ({
        code: o.code,
        expiresAt: new Date(o.expiresAt).toISOString(),
      }));
    const driverOtps = (ws.driverOtps || [])
      .filter((o) => o.expiresAt > now)
      .map((o) => ({
        code: o.code,
        vehicleId: o.vehicleId,
        expiresAt: new Date(o.expiresAt).toISOString(),
      }));
    const vehicleCredentials = Object.values(ws.vehicles || {}).map((v) => ({
      vehicleId: v.id,
      vehicleName: v.name,
      type: v.type,
      pairingCode: v.pairingCode || '',
      driverConnected: Boolean(v.driverConnected),
      gpsEnabled: v.gpsEnabled !== false,
    }));

    return {
      clientId: ws.clientId,
      clientName: ws.clientName,
      active: ws.active !== false,
      contactPhone: ws.contactPhone || '',
      password: password || null,
      passwordRecoverable: Boolean(password),
      ownerOtps,
      driverOtps,
      vehicleCredentials,
    };
  }

  exportClientData(clientId) {
    const ws = this.requireWorkspace(clientId, { allowSuspended: true });
    return {
      exportedAt: new Date().toISOString(),
      client: {
        clientId: ws.clientId,
        clientName: ws.clientName,
        active: ws.active !== false,
        contactPhone: ws.contactPhone || '',
        notes: ws.notes || '',
        createdAt: ws.createdAt,
      },
      vehicles: this.listVehicles(ws.clientId, { allowSuspended: true }),
      history: ws.history || {},
      geofences: ws.geofences || [],
      trips: ws.trips || [],
      alerts: ws.alerts || [],
    };
  }

  authenticateOwner({ clientId, password, otp }) {
    const id = normalizeClientId(clientId);
    const ws = this.state.workspaces[id];
    if (!ws) {
      throw Object.assign(new Error('Invalid Client Code or credentials'), { statusCode: 401 });
    }
    let authenticated = false;
    if (password && verifyPassword(password, ws.passwordHash)) {
      authenticated = true;
    } else if (otp) {
      const now = Date.now();
      ws.ownerOtps = (ws.ownerOtps || []).filter((item) => item.expiresAt > now);
      const matchIdx = ws.ownerOtps.findIndex((item) => constantTimeMatch(otp, item.code));
      if (matchIdx !== -1) {
        ws.ownerOtps.splice(matchIdx, 1);
        this._scheduleSave();
        authenticated = true;
      }
    }
    if (!authenticated) {
      throw Object.assign(new Error('Invalid Client Code, password, or OTP'), { statusCode: 401 });
    }
    if (ws.active === false) {
      throw Object.assign(
        new Error('Account is suspended / pending Admin approval. Ask ATB Admin to allow access.'),
        { statusCode: 403 }
      );
    }
    return { clientId: ws.clientId, clientName: ws.clientName };
  }

  generateOwnerOtp(clientId, options = {}) {
    const ws = this.requireWorkspace(clientId, options);
    const now = Date.now();
    ws.ownerOtps = (ws.ownerOtps || []).filter((item) => item.expiresAt > now);
    const code = generateNumericOtp();
    const expiresAt = now + 15 * 60 * 1000;
    ws.ownerOtps.push({ code, expiresAt });
    this._scheduleSave();
    return {
      otp: code,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  generateDriverOtp(clientId, vehicleId = 'ANY', options = {}) {
    const ws = this.requireWorkspace(clientId, options);
    const targetVeh = String(vehicleId || 'ANY').trim() || 'ANY';
    const now = Date.now();
    ws.driverOtps = (ws.driverOtps || []).filter((item) => item.expiresAt > now);
    const code = generateNumericOtp();
    const expiresAt = now + 24 * 60 * 60 * 1000;
    ws.driverOtps.push({ code, vehicleId: targetVeh, expiresAt });

    if (targetVeh !== 'ANY' && ws.vehicles[targetVeh]) {
      ws.vehicles[targetVeh].pairingCode = code;
      ws.vehicles[targetVeh].updatedAt = new Date().toISOString();
    }
    this._scheduleSave();
    return {
      otp: code,
      vehicleId: targetVeh,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  verifyDriverOtp(clientId, vehicleId, otp) {
    const ws = this.requireWorkspace(clientId);
    const vid = String(vehicleId || '').trim();
    const cleanOtp = String(otp || '').trim();
    if (!cleanOtp) return false;

    if (vid && ws.vehicles[vid] && constantTimeMatch(cleanOtp, ws.vehicles[vid].pairingCode)) {
      return true;
    }

    const now = Date.now();
    ws.driverOtps = (ws.driverOtps || []).filter((item) => item.expiresAt > now);
    return ws.driverOtps.some(
      (item) =>
        (item.vehicleId === 'ANY' || item.vehicleId === vid) &&
        constantTimeMatch(cleanOtp, item.code)
    );
  }

  // ---- Fleet Operations (Scoped to clientId) ----

  listVehicles(clientId, options = {}) {
    const ws = this.requireWorkspace(clientId, options);
    const now = Date.now();
    return Object.values(ws.vehicles).map((v) => {
      const lastSeenMs = v.lastLocation ? Date.parse(v.lastLocation.timestamp) : 0;
      const ageSec = lastSeenMs ? Math.max(0, Math.round((now - lastSeenMs) / 1000)) : null;
      let connectionStatus = 'never_seen';
      if (ageSec !== null) {
        if (ageSec <= 60) connectionStatus = 'online';
        else if (ageSec <= 300) connectionStatus = 'stale';
        else connectionStatus = 'offline';
      }
      return {
        ...v,
        connectionStatus,
        lastSeenSecondsAgo: ageSec,
      };
    });
  }

  getVehicle(clientId, id) {
    const ws = this.requireWorkspace(clientId);
    return ws.vehicles[id] || null;
  }

  createOrUpdateVehicle(clientId, payload, existingId = null) {
    const ws = this.requireWorkspace(clientId);
    const id = existingId || (payload.id ? String(payload.id).trim() : generateId('veh'));
    const existing = ws.vehicles[id];
    const type = VEHICLE_TYPES.has(payload.type)
      ? payload.type
      : existing?.type || 'cutter';
    const loadStatus = LOAD_STATUSES.has(payload.loadStatus)
      ? payload.loadStatus
      : existing?.loadStatus || 'idle';

    const vehicle = {
      id,
      name: String(payload.name || existing?.name || id).trim(),
      plateNumber: String(payload.plateNumber ?? existing?.plateNumber ?? '').trim(),
      type,
      driverName: String(payload.driverName ?? existing?.driverName ?? '').trim(),
      driverPhone: String(payload.driverPhone ?? existing?.driverPhone ?? '').trim(),
      pairingCode: existing?.pairingCode || generateNumericOtp(),
      loadStatus,
      gpsEnabled:
        payload.gpsEnabled !== undefined
          ? Boolean(payload.gpsEnabled)
          : (existing?.gpsEnabled ?? true),
      gpsCommandUpdatedAt: existing?.gpsCommandUpdatedAt || new Date().toISOString(),
      driverConnected: Boolean(payload.driverConnected ?? existing?.driverConnected ?? false),
      driverConnectedAt: existing?.driverConnectedAt || null,
      driverSessionVersion: existing?.driverSessionVersion || 1,
      isSimulated: Boolean(payload.isSimulated ?? existing?.isSimulated ?? false),
      createdAt: existing?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastLocation: existing?.lastLocation || null,
      geofenceIds: existing?.geofenceIds || [],
      totalDistanceMeters: existing?.totalDistanceMeters || 0,
    };

    ws.vehicles[id] = vehicle;
    if (!ws.history[id]) {
      ws.history[id] = [];
    }
    this._scheduleSave();
    return vehicle;
  }

  deleteVehicle(clientId, id) {
    const ws = this.requireWorkspace(clientId);
    if (!ws.vehicles[id]) return false;
    delete ws.vehicles[id];
    delete ws.history[id];
    this._scheduleSave();
    return true;
  }

  setVehicleGpsEnabled(clientId, id, enabled) {
    const ws = this.requireWorkspace(clientId);
    const vehicle = ws.vehicles[id];
    if (!vehicle) {
      throw Object.assign(new Error('Vehicle not found'), { statusCode: 404 });
    }
    const next = Boolean(enabled);
    vehicle.gpsEnabled = next;
    vehicle.gpsCommandUpdatedAt = new Date().toISOString();
    vehicle.updatedAt = new Date().toISOString();
    const alert = this._addAlert(ws, {
      level: next ? 'info' : 'warning',
      kind: next ? 'gps_started' : 'gps_stopped',
      vehicleId: vehicle.id,
      vehicleName: vehicle.name,
      message: next
        ? `Owner started GPS tracking for ${vehicle.name}`
        : `Owner stopped GPS tracking for ${vehicle.name}`,
      timestamp: vehicle.updatedAt,
    });
    this._scheduleSave();
    return { vehicle, alert };
  }

  markDriverConnected(clientId, id) {
    const ws = this.requireWorkspace(clientId);
    const vehicle = ws.vehicles[id];
    if (!vehicle) {
      throw Object.assign(new Error('Vehicle not found'), { statusCode: 404 });
    }
    const wasConnected = Boolean(vehicle.driverConnected);
    vehicle.driverConnected = true;
    vehicle.driverConnectedAt = new Date().toISOString();
    vehicle.updatedAt = vehicle.driverConnectedAt;
    let alert = null;
    if (!wasConnected) {
      alert = this._addAlert(ws, {
        level: 'info',
        kind: 'driver_connected',
        vehicleId: vehicle.id,
        vehicleName: vehicle.name,
        message: `Driver phone connected to ${vehicle.name}`,
        timestamp: vehicle.updatedAt,
      });
    }
    this._scheduleSave();
    return { vehicle, alert };
  }

  disconnectDriverPhone(clientId, id) {
    const ws = this.requireWorkspace(clientId);
    const vehicle = ws.vehicles[id];
    if (!vehicle) {
      throw Object.assign(new Error('Vehicle not found'), { statusCode: 404 });
    }
    vehicle.driverConnected = false;
    vehicle.gpsEnabled = false;
    vehicle.driverSessionVersion = (vehicle.driverSessionVersion || 1) + 1;
    vehicle.pairingCode = generateNumericOtp();
    vehicle.gpsCommandUpdatedAt = new Date().toISOString();
    vehicle.updatedAt = vehicle.gpsCommandUpdatedAt;
    const alert = this._addAlert(ws, {
      level: 'warning',
      kind: 'driver_disconnected',
      vehicleId: vehicle.id,
      vehicleName: vehicle.name,
      message: `Owner disconnected driver phone for ${vehicle.name}`,
      timestamp: vehicle.updatedAt,
    });
    this._scheduleSave();
    return { vehicle, alert };
  }

  ensureVehicleForPing(clientId, ping) {
    const ws = this.requireWorkspace(clientId);
    const vehicleId = String(ping.vehicleId || '').trim();
    if (!vehicleId) {
      throw new Error('vehicleId is required');
    }
    let vehicle = ws.vehicles[vehicleId];
    if (!vehicle) {
      if (!ping.isSimulated) {
        throw Object.assign(
          new Error(`Vehicle "${vehicleId}" is not registered by the Owner`),
          { statusCode: 404 }
        );
      }
      vehicle = this.createOrUpdateVehicle(clientId, {
        id: vehicleId,
        name: ping.vehicleName || vehicleId,
        type: ping.vehicleType || 'cutter',
        driverName: ping.driverName || 'Driver',
        driverPhone: ping.driverPhone || '',
        plateNumber: ping.plateNumber || '',
        loadStatus: ping.loadStatus || 'idle',
        isSimulated: true,
      });
    } else if (ping.loadStatus && LOAD_STATUSES.has(ping.loadStatus) && ping.loadStatus !== vehicle.loadStatus) {
      vehicle.loadStatus = ping.loadStatus;
      vehicle.updatedAt = new Date().toISOString();
    }
    return vehicle;
  }

  ingestPoint(clientId, rawPoint) {
    const ws = this.requireWorkspace(clientId);
    const lat = Number(rawPoint.lat);
    const lng = Number(rawPoint.lng);
    if (!isValidCoord(lat, lng)) {
      throw new Error('Invalid lat/lng coordinates');
    }

    const vehicle = this.ensureVehicleForPing(clientId, rawPoint);
    if (vehicle.gpsEnabled === false) {
      return { vehicle, point: null, newAlerts: [], skippedByOwnerStop: true };
    }
    const tsMs = rawPoint.timestamp ? Date.parse(rawPoint.timestamp) : Date.now();
    const timestamp = Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : new Date().toISOString();

    const speedKmh = Number.isFinite(Number(rawPoint.speedKmh))
      ? Math.max(0, Number(rawPoint.speedKmh))
      : 0;
    const heading = Number.isFinite(Number(rawPoint.heading)) ? Number(rawPoint.heading) : 0;
    const accuracyMeters = Number.isFinite(Number(rawPoint.accuracyMeters))
      ? Math.max(0, Number(rawPoint.accuracyMeters))
      : null;
    const batteryPct = Number.isFinite(Number(rawPoint.batteryPct))
      ? Math.min(100, Math.max(0, Math.round(Number(rawPoint.batteryPct))))
      : null;

    const point = {
      lat,
      lng,
      speedKmh: Math.round(speedKmh * 10) / 10,
      heading: Math.round(heading),
      accuracyMeters: accuracyMeters !== null ? Math.round(accuracyMeters) : null,
      batteryPct,
      loadStatus: LOAD_STATUSES.has(rawPoint.loadStatus) ? rawPoint.loadStatus : vehicle.loadStatus,
      timestamp,
    };

    const hist = ws.history[vehicle.id] || [];
    const lastHist = hist[hist.length - 1];
    if (lastHist && lastHist.timestamp === point.timestamp) {
      return { vehicle, point, newAlerts: [] };
    }

    if (lastHist) {
      const dist = haversineMeters(lastHist.lat, lastHist.lng, point.lat, point.lng);
      const dtSec = (Date.parse(point.timestamp) - Date.parse(lastHist.timestamp)) / 1000;
      if (dtSec >= 0 && (dtSec === 0 ? dist < 100 : dist / dtSec < 55)) {
        vehicle.totalDistanceMeters = Math.round((vehicle.totalDistanceMeters || 0) + dist);
      }
    }

    hist.push(point);
    if (hist.length > MAX_HISTORY_PER_VEHICLE) {
      hist.splice(0, hist.length - MAX_HISTORY_PER_VEHICLE);
    }
    ws.history[vehicle.id] = hist;

    const currentLastMs = vehicle.lastLocation ? Date.parse(vehicle.lastLocation.timestamp) : 0;
    const newAlerts = [];
    if (Date.parse(point.timestamp) >= currentLastMs) {
      vehicle.lastLocation = point;
      vehicle.loadStatus = point.loadStatus;
      vehicle.updatedAt = new Date().toISOString();

      const insideIds = [];
      const prevInside = new Set(vehicle.geofenceIds || []);
      for (const gf of ws.geofences) {
        const d = haversineMeters(point.lat, point.lng, gf.lat, gf.lng);
        if (d <= gf.radiusMeters) {
          insideIds.push(gf.id);
          if (!prevInside.has(gf.id)) {
            newAlerts.push(
              this._addAlert(ws, {
                level: 'info',
                kind: 'geofence_enter',
                vehicleId: vehicle.id,
                vehicleName: vehicle.name,
                message: `${vehicle.name} entered ${gf.name}`,
                timestamp: point.timestamp,
              })
            );
          }
        } else if (prevInside.has(gf.id)) {
          newAlerts.push(
            this._addAlert(ws, {
              level: 'info',
              kind: 'geofence_exit',
              vehicleId: vehicle.id,
              vehicleName: vehicle.name,
              message: `${vehicle.name} exited ${gf.name}`,
              timestamp: point.timestamp,
            })
          );
        }
      }
      vehicle.geofenceIds = insideIds;

      const speedLimit = OVERSPEED_KMH[vehicle.type] || 65;
      if (point.speedKmh > speedLimit) {
        newAlerts.push(
          this._addAlert(ws, {
            level: 'warning',
            kind: 'overspeed',
            vehicleId: vehicle.id,
            vehicleName: vehicle.name,
            message: `${vehicle.name} speed ${point.speedKmh} km/h (limit ${speedLimit} km/h)`,
            timestamp: point.timestamp,
          })
        );
      }

      if (point.batteryPct !== null && point.batteryPct <= 15) {
        newAlerts.push(
          this._addAlert(ws, {
            level: 'warning',
            kind: 'low_battery',
            vehicleId: vehicle.id,
            vehicleName: vehicle.name,
            message: `${vehicle.name} driver phone battery low (${point.batteryPct}%)`,
            timestamp: point.timestamp,
          })
        );
      }
    }

    this._scheduleSave();
    return { vehicle, point, newAlerts };
  }

  ingestBatch(clientId, points) {
    if (!Array.isArray(points)) {
      throw new Error('points array is required');
    }
    const sorted = [...points].sort((a, b) => {
      const ta = Date.parse(a.timestamp || 0) || 0;
      const tb = Date.parse(b.timestamp || 0) || 0;
      return ta - tb;
    });

    const results = [];
    for (const p of sorted) {
      results.push(this.ingestPoint(clientId, p));
    }
    return results;
  }

  getHistory(clientId, vehicleId, limit = 300, sinceIso = null) {
    const ws = this.requireWorkspace(clientId);
    const list = ws.history[vehicleId] || [];
    let filtered = list;
    if (sinceIso) {
      const sinceMs = Date.parse(sinceIso);
      if (Number.isFinite(sinceMs)) {
        filtered = list.filter((pt) => Date.parse(pt.timestamp) >= sinceMs);
      }
    }
    const n = Math.min(Math.max(1, Number(limit) || 300), MAX_HISTORY_PER_VEHICLE);
    return filtered.slice(-n);
  }

  listGeofences(clientId) {
    return this.requireWorkspace(clientId).geofences;
  }

  createGeofence(clientId, payload) {
    const ws = this.requireWorkspace(clientId);
    const lat = Number(payload.lat);
    const lng = Number(payload.lng);
    const radiusMeters = Math.max(50, Math.min(10000, Number(payload.radiusMeters) || 300));
    if (!isValidCoord(lat, lng)) {
      throw new Error('Invalid geofence coordinates');
    }
    const gf = {
      id: generateId('gf'),
      name: String(payload.name || 'Field Zone').trim(),
      kind: ['field', 'mill', 'depot'].includes(payload.kind) ? payload.kind : 'field',
      lat,
      lng,
      radiusMeters,
      createdAt: new Date().toISOString(),
    };
    ws.geofences.push(gf);
    this._scheduleSave();
    return gf;
  }

  deleteGeofence(clientId, id) {
    const ws = this.requireWorkspace(clientId);
    const idx = ws.geofences.findIndex((g) => g.id === id);
    if (idx === -1) return false;
    ws.geofences.splice(idx, 1);
    this._scheduleSave();
    return true;
  }

  listTrips(clientId) {
    return this.requireWorkspace(clientId).trips;
  }

  createTrip(clientId, payload) {
    const ws = this.requireWorkspace(clientId);
    const trip = {
      id: generateId('trip'),
      vehicleId: String(payload.vehicleId || ''),
      vehicleName: String(payload.vehicleName || payload.vehicleId || 'Truck'),
      driverName: String(payload.driverName || ''),
      originField: String(payload.originField || 'Sugarcane Plot'),
      destinationMill: String(payload.destinationMill || 'Sugar Mill'),
      estimatedTons: Number(payload.estimatedTons) || 0,
      status: String(payload.status || 'in_transit'),
      startedAt: payload.startedAt || new Date().toISOString(),
      completedAt: payload.completedAt || null,
    };
    ws.trips.unshift(trip);
    if (ws.trips.length > MAX_TRIPS) {
      ws.trips.length = MAX_TRIPS;
    }
    this._scheduleSave();
    return trip;
  }

  listAlerts(clientId, limit = 50) {
    return this.requireWorkspace(clientId).alerts.slice(0, limit);
  }

  _addAlert(ws, alert) {
    const full = {
      id: generateId('alt'),
      ...alert,
    };
    const recentDup = ws.alerts.find(
      (a) =>
        a.kind === full.kind &&
        a.vehicleId === full.vehicleId &&
        Math.abs(Date.parse(full.timestamp) - Date.parse(a.timestamp)) < 60000
    );
    if (recentDup) return null;
    ws.alerts.unshift(full);
    if (ws.alerts.length > MAX_ALERTS) {
      ws.alerts.length = MAX_ALERTS;
    }
    return full;
  }
}

module.exports = {
  TrackingStore,
  haversineMeters,
  isValidCoord,
  VEHICLE_TYPES,
  LOAD_STATUSES,
};
