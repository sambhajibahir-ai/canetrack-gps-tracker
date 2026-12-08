'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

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

/**
 * Compute great-circle distance between two lat/lng points in meters.
 */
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

function generatePairingCode() {
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

function defaultState() {
  return {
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
    this.redisKey = process.env.CANETRACK_REDIS_KEY || 'canetrack:state:v1';
    this.state = defaultState();
    this._saveTimer = null;
    this._dirty = false;
    this._loadedLocal = false;
    this._loadLocal();
  }

  _applyParsedState(parsed) {
    if (!parsed || typeof parsed !== 'object') return;
    this.state = {
      vehicles: parsed.vehicles || {},
      history: parsed.history || {},
      geofences: Array.isArray(parsed.geofences) ? parsed.geofences : defaultState().geofences,
      trips: Array.isArray(parsed.trips) ? parsed.trips : [],
      alerts: Array.isArray(parsed.alerts) ? parsed.alerts : [],
      simulatorRunning: Boolean(parsed.simulatorRunning),
      simulatorTick: Number(parsed.simulatorTick) || 0,
      simulatorLastStepMs: Number(parsed.simulatorLastStepMs) || 0,
      simulatorActors: Array.isArray(parsed.simulatorActors) ? parsed.simulatorActors : null,
    };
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

  /**
   * Syncs state from Upstash/Vercel KV Redis before handling a serverless request,
   * or reloads /tmp state if needed.
   */
  async syncBeforeRequest() {
    if (!this.redis) return;
    try {
      const res = await fetch(`${this.redis.url}/get/${encodeURIComponent(this.redisKey)}`, {
        headers: { Authorization: `Bearer ${this.redis.token}` },
      });
      if (!res.ok) return;
      const data = await res.json();
      if (typeof data.result === 'string' && data.result.length > 0) {
        this._applyParsedState(JSON.parse(data.result));
      }
    } catch (err) {
      console.error('Redis load warning:', err.message);
    }
  }

  _scheduleSave() {
    this._dirty = true;
    if (this.serverless) {
      // Serverless invocations call saveIfDirty() before responding.
      return;
    }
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
    if (this.redis) {
      try {
        await fetch(`${this.redis.url}/set/${encodeURIComponent(this.redisKey)}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.redis.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(JSON.stringify(this.state)),
        });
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

  listVehicles() {
    const now = Date.now();
    return Object.values(this.state.vehicles).map((v) => {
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

  getVehicle(id) {
    return this.state.vehicles[id] || null;
  }

  createOrUpdateVehicle(payload, existingId = null) {
    const id = existingId || (payload.id ? String(payload.id).trim() : generateId('veh'));
    const existing = this.state.vehicles[id];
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
      pairingCode: existing?.pairingCode || generatePairingCode(),
      loadStatus,
      isSimulated: Boolean(payload.isSimulated ?? existing?.isSimulated ?? false),
      createdAt: existing?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastLocation: existing?.lastLocation || null,
      geofenceIds: existing?.geofenceIds || [],
      totalDistanceMeters: existing?.totalDistanceMeters || 0,
    };

    this.state.vehicles[id] = vehicle;
    if (!this.state.history[id]) {
      this.state.history[id] = [];
    }
    this._scheduleSave();
    return vehicle;
  }

  deleteVehicle(id) {
    if (!this.state.vehicles[id]) return false;
    delete this.state.vehicles[id];
    delete this.state.history[id];
    this._scheduleSave();
    return true;
  }

  /**
   * Auto-registers a vehicle when an Android driver app sends a ping with a new vehicleId,
   * or updates driver metadata if provided.
   */
  ensureVehicleForPing(ping) {
    const vehicleId = String(ping.vehicleId || '').trim();
    if (!vehicleId) {
      throw new Error('vehicleId is required');
    }
    let vehicle = this.state.vehicles[vehicleId];
    if (!vehicle) {
      vehicle = this.createOrUpdateVehicle({
        id: vehicleId,
        name: ping.vehicleName || vehicleId,
        type: ping.vehicleType || 'cutter',
        driverName: ping.driverName || 'Driver',
        driverPhone: ping.driverPhone || '',
        plateNumber: ping.plateNumber || '',
        loadStatus: ping.loadStatus || 'idle',
        isSimulated: Boolean(ping.isSimulated),
      });
    } else {
      let dirty = false;
      if (ping.driverName && ping.driverName !== vehicle.driverName) {
        vehicle.driverName = String(ping.driverName).trim();
        dirty = true;
      }
      if (ping.vehicleType && VEHICLE_TYPES.has(ping.vehicleType) && ping.vehicleType !== vehicle.type) {
        vehicle.type = ping.vehicleType;
        dirty = true;
      }
      if (ping.loadStatus && LOAD_STATUSES.has(ping.loadStatus) && ping.loadStatus !== vehicle.loadStatus) {
        vehicle.loadStatus = ping.loadStatus;
        dirty = true;
      }
      if (dirty) {
        vehicle.updatedAt = new Date().toISOString();
      }
    }
    return vehicle;
  }

  ingestPoint(rawPoint) {
    const lat = Number(rawPoint.lat);
    const lng = Number(rawPoint.lng);
    if (!isValidCoord(lat, lng)) {
      throw new Error('Invalid lat/lng coordinates');
    }

    const vehicle = this.ensureVehicleForPing(rawPoint);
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

    const hist = this.state.history[vehicle.id] || [];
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
    this.state.history[vehicle.id] = hist;

    const currentLastMs = vehicle.lastLocation ? Date.parse(vehicle.lastLocation.timestamp) : 0;
    const newAlerts = [];
    if (Date.parse(point.timestamp) >= currentLastMs) {
      vehicle.lastLocation = point;
      vehicle.loadStatus = point.loadStatus;
      vehicle.updatedAt = new Date().toISOString();

      const insideIds = [];
      const prevInside = new Set(vehicle.geofenceIds || []);
      for (const gf of this.state.geofences) {
        const d = haversineMeters(point.lat, point.lng, gf.lat, gf.lng);
        if (d <= gf.radiusMeters) {
          insideIds.push(gf.id);
          if (!prevInside.has(gf.id)) {
            newAlerts.push(
              this._addAlert({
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
            this._addAlert({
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
          this._addAlert({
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
          this._addAlert({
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

  ingestBatch(points) {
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
      results.push(this.ingestPoint(p));
    }
    return results;
  }

  getHistory(vehicleId, limit = 300, sinceIso = null) {
    const list = this.state.history[vehicleId] || [];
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

  listGeofences() {
    return this.state.geofences;
  }

  createGeofence(payload) {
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
    this.state.geofences.push(gf);
    this._scheduleSave();
    return gf;
  }

  deleteGeofence(id) {
    const idx = this.state.geofences.findIndex((g) => g.id === id);
    if (idx === -1) return false;
    this.state.geofences.splice(idx, 1);
    this._scheduleSave();
    return true;
  }

  listTrips() {
    return this.state.trips;
  }

  createTrip(payload) {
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
    this.state.trips.unshift(trip);
    if (this.state.trips.length > MAX_TRIPS) {
      this.state.trips.length = MAX_TRIPS;
    }
    this._scheduleSave();
    return trip;
  }

  listAlerts(limit = 50) {
    return this.state.alerts.slice(0, limit);
  }

  _addAlert(alert) {
    const full = {
      id: generateId('alt'),
      ...alert,
    };
    const recentDup = this.state.alerts.find(
      (a) =>
        a.kind === full.kind &&
        a.vehicleId === full.vehicleId &&
        Math.abs(Date.parse(full.timestamp) - Date.parse(a.timestamp)) < 60000
    );
    if (recentDup) return null;
    this.state.alerts.unshift(full);
    if (this.state.alerts.length > MAX_ALERTS) {
      this.state.alerts.length = MAX_ALERTS;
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
