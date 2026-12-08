'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/server');

async function startTestServer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'canetrack-test-'));
  const dataFile = path.join(tmpDir, 'db.json');
  const app = createApp({ dataFile });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    cleanup: async () => {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test('serves owner web dashboard and driver mobile PWA', async () => {
  const { baseUrl, cleanup } = await startTestServer();
  try {
    const ownerRes = await fetch(`${baseUrl}/`);
    assert.equal(ownerRes.status, 200);
    const ownerHtml = await ownerRes.text();
    assert.match(ownerHtml, /CaneTrack GPS/);
    assert.match(ownerHtml, /ATB Software/);

    const driverRes = await fetch(`${baseUrl}/driver`);
    assert.equal(driverRes.status, 200);
    const driverHtml = await driverRes.text();
    assert.match(driverHtml, /CaneTrack Driver/);
    assert.match(driverHtml, /ATB Software/);

    const logoRes = await fetch(`${baseUrl}/atb-logo.svg`);
    assert.equal(logoRes.status, 200);
    const logoSvg = await logoRes.text();
    assert.match(logoSvg, /<svg/);
  } finally {
    await cleanup();
  }
});

test('registers vehicles, ingests single & batch offline GPS points, and triggers alerts', async () => {
  const { baseUrl, cleanup } = await startTestServer();
  try {
    // 1. Register a sugarcane cutter machine
    const createRes = await fetch(`${baseUrl}/api/vehicles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'CUTTER-01',
        name: 'John Deere Harvester #1',
        type: 'cutter',
        driverName: 'Ramesh Patil',
        plateNumber: 'MH-12-HV-101',
      }),
    });
    assert.equal(createRes.status, 201);

    // 2. Send single live ping inside default Sugar Mill geofence (18.5204, 73.8567)
    // with overspeed for cutter (> 25 km/h) and low battery (<= 15%)
    const pingRes = await fetch(`${baseUrl}/api/tracking/ping`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        vehicleId: 'CUTTER-01',
        loadStatus: 'cutting',
        lat: 18.5204,
        lng: 73.8567,
        speedKmh: 32,
        batteryPct: 12,
        timestamp: '2026-12-08T10:00:00.000Z',
      }),
    });
    assert.equal(pingRes.status, 200);

    // 3. Send out-of-order offline batch + duplicate timestamp for TRUCK-01
    const batchRes = await fetch(`${baseUrl}/api/tracking/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        points: [
          {
            vehicleId: 'TRUCK-01',
            vehicleType: 'truck',
            driverName: 'Ganesh Pawar',
            loadStatus: 'loaded_to_mill',
            lat: 18.54,
            lng: 73.83,
            speedKmh: 45,
            timestamp: '2026-12-08T10:02:00.000Z',
          },
          {
            vehicleId: 'TRUCK-01',
            vehicleType: 'truck',
            driverName: 'Ganesh Pawar',
            loadStatus: 'loading',
            lat: 18.564,
            lng: 73.808,
            speedKmh: 15,
            timestamp: '2026-12-08T10:00:00.000Z',
          },
          {
            // Duplicate timestamp should be deduplicated
            vehicleId: 'TRUCK-01',
            vehicleType: 'truck',
            lat: 18.54,
            lng: 73.83,
            speedKmh: 45,
            timestamp: '2026-12-08T10:02:00.000Z',
          },
        ],
      }),
    });
    assert.equal(batchRes.status, 200);
    const batchData = await batchRes.json();
    assert.equal(batchData.ingested, 3);

    // 4. Verify history is chronologically ordered and deduplicated
    const histRes = await fetch(`${baseUrl}/api/vehicles/TRUCK-01/history`);
    const histData = await histRes.json();
    assert.equal(histData.points.length, 2);
    assert.equal(histData.points[0].timestamp, '2026-12-08T10:00:00.000Z');
    assert.equal(histData.points[1].timestamp, '2026-12-08T10:02:00.000Z');

    // 5. Verify alerts (geofence_enter + overspeed + low_battery)
    const alertsRes = await fetch(`${baseUrl}/api/alerts`);
    const alertsData = await alertsRes.json();
    const kinds = new Set(alertsData.alerts.map((a) => a.kind));
    assert.ok(kinds.has('geofence_enter'));
    assert.ok(kinds.has('overspeed'));
    assert.ok(kinds.has('low_battery'));

    // 6. Verify distance accumulated on TRUCK-01
    const vehRes = await fetch(`${baseUrl}/api/vehicles`);
    const vehData = await vehRes.json();
    const truck = vehData.vehicles.find((v) => v.id === 'TRUCK-01');
    assert.ok(truck);
    assert.ok(truck.totalDistanceMeters > 1000);
    assert.equal(truck.loadStatus, 'loaded_to_mill');

    // 7. Delete CUTTER-01
    const delRes = await fetch(`${baseUrl}/api/vehicles/CUTTER-01`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
  } finally {
    await cleanup();
  }
});

test('demo fleet simulator starts, emits vehicles, and stops cleanly', async () => {
  const { baseUrl, cleanup } = await startTestServer();
  try {
    const startRes = await fetch(`${baseUrl}/api/simulator/start`, { method: 'POST' });
    assert.equal(startRes.status, 200);
    const startJson = await startRes.json();
    assert.equal(startJson.running, true);

    const vehRes = await fetch(`${baseUrl}/api/vehicles`);
    const vehData = await vehRes.json();
    assert.ok(vehData.vehicles.length >= 6);

    const stopRes = await fetch(`${baseUrl}/api/simulator/stop`, { method: 'POST' });
    const stopJson = await stopRes.json();
    assert.equal(stopJson.running, false);
  } finally {
    await cleanup();
  }
});

test('vercel serverless handler serves health, simulator, and snapshot endpoints', async () => {
  const http = require('node:http');
  const vercelHandler = require('../../api/index');
  const srv = http.createServer(vercelHandler);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  try {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.serverless, true);

    const simStart = await fetch(`${baseUrl}/api/simulator/start`, { method: 'POST' });
    assert.equal(simStart.status, 200);

    const snapRes = await fetch(`${baseUrl}/api/snapshot`);
    assert.equal(snapRes.status, 200);
    const snap = await snapRes.json();
    assert.equal(snap.simulatorRunning, true);
    assert.ok(snap.vehicles.length >= 6);

    await fetch(`${baseUrl}/api/simulator/stop`, { method: 'POST' });
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});
