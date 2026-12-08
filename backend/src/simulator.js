'use strict';

function defaultActors() {
  return [
    {
      vehicleId: 'CUTTER-01',
      vehicleName: 'John Deere Harvester #1',
      plateNumber: 'MH-12-HV-101',
      vehicleType: 'cutter',
      driverName: 'Ramesh Patil',
      driverPhone: '+91 98230 11001',
      mode: 'harvest',
      centerLat: 18.5645,
      centerLng: 73.8075,
      phase: 0,
      loadStatus: 'cutting',
      batteryPct: 86,
    },
    {
      vehicleId: 'CUTTER-02',
      vehicleName: 'New Holland Cutter #2',
      plateNumber: 'MH-12-HV-102',
      vehicleType: 'cutter',
      driverName: 'Suresh Jadhav',
      driverPhone: '+91 98230 11002',
      mode: 'harvest',
      centerLat: 18.5632,
      centerLng: 73.8092,
      phase: Math.PI / 2,
      loadStatus: 'cutting',
      batteryPct: 79,
    },
    {
      vehicleId: 'TRACTOR-01',
      vehicleName: 'Mahindra Tractor #1',
      plateNumber: 'MH-12-TR-401',
      vehicleType: 'tractor',
      driverName: 'Vikram Shinde',
      driverPhone: '+91 98230 22001',
      mode: 'shuttle',
      fromLat: 18.5645,
      fromLng: 73.8075,
      toLat: 18.559,
      toLng: 73.813,
      progress: 0.2,
      dir: 1,
      loadStatus: 'loading',
      batteryPct: 91,
    },
    {
      vehicleId: 'TRACTOR-02',
      vehicleName: 'Swaraj Tractor #2',
      plateNumber: 'MH-12-TR-402',
      vehicleType: 'tractor',
      driverName: 'Mahesh Kale',
      driverPhone: '+91 98230 22002',
      mode: 'shuttle',
      fromLat: 18.5632,
      fromLng: 73.8092,
      toLat: 18.559,
      toLng: 73.813,
      progress: 0.7,
      dir: -1,
      loadStatus: 'returning_empty',
      batteryPct: 68,
    },
    {
      vehicleId: 'TRUCK-01',
      vehicleName: 'Tata 1618 Cane Truck #1',
      plateNumber: 'MH-12-TK-8801',
      vehicleType: 'truck',
      driverName: 'Ganesh Pawar',
      driverPhone: '+91 98230 33001',
      mode: 'haul',
      fromLat: 18.559,
      fromLng: 73.813,
      toLat: 18.5204,
      toLng: 73.8567,
      progress: 0.35,
      dir: 1,
      loadStatus: 'loaded_to_mill',
      batteryPct: 74,
    },
    {
      vehicleId: 'TRUCK-02',
      vehicleName: 'Ashok Leyland Truck #2',
      plateNumber: 'MH-12-TK-8802',
      vehicleType: 'truck',
      driverName: 'Santosh More',
      driverPhone: '+91 98230 33002',
      mode: 'haul',
      fromLat: 18.559,
      fromLng: 73.813,
      toLat: 18.5204,
      toLng: 73.8567,
      progress: 0.85,
      dir: -1,
      loadStatus: 'returning_empty',
      batteryPct: 62,
    },
  ];
}

class FleetSimulator {
  constructor(store, onUpdate, options = {}) {
    this.store = store;
    this.onUpdate = onUpdate;
    this.serverless = Boolean(options.serverless || process.env.VERCEL);
    this.timers = new Map();
  }

  isRunning(clientId) {
    const ws = this.store.getWorkspace(clientId);
    return Boolean(ws?.simulatorRunning);
  }

  _getActors(ws) {
    if (!Array.isArray(ws.simulatorActors)) {
      ws.simulatorActors = defaultActors();
    }
    return ws.simulatorActors;
  }

  start(clientId) {
    const ws = this.store.requireWorkspace(clientId);
    ws.simulatorRunning = true;
    this.step(ws.clientId);
    if (!this.serverless && !this.timers.has(ws.clientId)) {
      const t = setInterval(() => {
        if (!this.isRunning(ws.clientId)) {
          this.stop(ws.clientId);
          return;
        }
        this.step(ws.clientId);
      }, 2500);
      this.timers.set(ws.clientId, t);
    }
  }

  stop(clientId) {
    const ws = this.store.getWorkspace(clientId);
    if (ws) {
      ws.simulatorRunning = false;
      this.store._scheduleSave();
    }
    const timer = this.timers.get(clientId);
    if (timer) {
      clearInterval(timer);
      this.timers.delete(clientId);
    }
  }

  stopAll() {
    for (const timer of this.timers.values()) {
      clearInterval(timer);
    }
    this.timers.clear();
  }

  stepIfDue(clientId, minIntervalMs = 2000) {
    const ws = this.store.getWorkspace(clientId);
    if (!ws || !ws.simulatorRunning) return false;
    const now = Date.now();
    if (now - (ws.simulatorLastStepMs || 0) < minIntervalMs) {
      return false;
    }
    this.step(ws.clientId);
    return true;
  }

  step(clientId) {
    const ws = this.store.requireWorkspace(clientId);
    ws.simulatorTick = (ws.simulatorTick || 0) + 1;
    ws.simulatorLastStepMs = Date.now();
    const tickCount = ws.simulatorTick;
    const nowIso = new Date().toISOString();
    const actors = this._getActors(ws);

    for (const actor of actors) {
      let lat = 0;
      let lng = 0;
      let speedKmh = 0;
      let heading = 0;

      if (actor.mode === 'harvest') {
        actor.phase += 0.22;
        const rowOffset = Math.sin(actor.phase * 0.25) * 0.0011;
        lat = actor.centerLat + rowOffset;
        lng = actor.centerLng + Math.cos(actor.phase) * 0.0014;
        speedKmh = 6 + Math.abs(Math.sin(actor.phase)) * 4;
        heading = Math.sin(actor.phase) >= 0 ? 90 : 270;
        actor.loadStatus = 'cutting';
      } else if (actor.mode === 'shuttle') {
        actor.progress += actor.dir * 0.07;
        if (actor.progress >= 1) {
          actor.progress = 1;
          actor.dir = -1;
          actor.loadStatus = 'returning_empty';
        } else if (actor.progress <= 0) {
          actor.progress = 0;
          actor.dir = 1;
          actor.loadStatus = 'loading';
        }
        lat = actor.fromLat + (actor.toLat - actor.fromLat) * actor.progress;
        lng = actor.fromLng + (actor.toLng - actor.fromLng) * actor.progress;
        speedKmh = 18 + (tickCount % 5);
        heading = actor.dir > 0 ? 135 : 315;
      } else if (actor.mode === 'haul') {
        actor.progress += actor.dir * 0.04;
        if (actor.progress >= 1) {
          actor.progress = 1;
          actor.dir = -1;
          actor.loadStatus = 'unloading';
        } else if (actor.progress <= 0) {
          actor.progress = 0;
          actor.dir = 1;
          actor.loadStatus = 'loaded_to_mill';
        } else {
          actor.loadStatus = actor.dir > 0 ? 'loaded_to_mill' : 'returning_empty';
        }
        const curve = Math.sin(actor.progress * Math.PI) * 0.0028;
        lat = actor.fromLat + (actor.toLat - actor.fromLat) * actor.progress + curve;
        lng = actor.fromLng + (actor.toLng - actor.fromLng) * actor.progress - curve * 0.6;
        speedKmh = actor.progress === 0 || actor.progress === 1 ? 0 : 42 + (tickCount % 9);
        heading = actor.dir > 0 ? 132 : 312;
      }

      const result = this.store.ingestPoint(ws.clientId, {
        vehicleId: actor.vehicleId,
        vehicleName: actor.vehicleName,
        plateNumber: actor.plateNumber,
        vehicleType: actor.vehicleType,
        driverName: actor.driverName,
        driverPhone: actor.driverPhone,
        loadStatus: actor.loadStatus,
        isSimulated: true,
        lat,
        lng,
        speedKmh,
        heading,
        accuracyMeters: 5,
        batteryPct: actor.batteryPct,
        timestamp: nowIso,
      });

      if (this.onUpdate) {
        this.onUpdate(ws.clientId, result);
      }
    }

    this.store._scheduleSave();
  }
}

module.exports = { FleetSimulator };
