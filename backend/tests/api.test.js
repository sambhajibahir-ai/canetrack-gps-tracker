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

test('serves owner dashboard, driver PWA, and ATB logo without legal footer text', async () => {
  const { baseUrl, cleanup } = await startTestServer();
  try {
    const ownerRes = await fetch(`${baseUrl}/`);
    assert.equal(ownerRes.status, 200);
    const ownerHtml = await ownerRes.text();
    assert.match(ownerHtml, /CaneTrack GPS/);
    assert.match(ownerHtml, /ATB Software/);
    assert.doesNotMatch(ownerHtml, /All rights reserved/);

    const driverRes = await fetch(`${baseUrl}/driver`);
    assert.equal(driverRes.status, 200);
    const driverHtml = await driverRes.text();
    assert.match(driverHtml, /CaneTrack Driver/);
    assert.match(driverHtml, /ATB Software/);
    assert.doesNotMatch(driverHtml, /All rights reserved/);

    const logoRes = await fetch(`${baseUrl}/atb-logo.svg`);
    assert.equal(logoRes.status, 200);
    const logoSvg = await logoRes.text();
    assert.match(logoSvg, /<svg/);
  } finally {
    await cleanup();
  }
});

test('enforces client-specific password/OTP auth and isolates client fleets', async () => {
  const { baseUrl, cleanup } = await startTestServer();
  try {
    // 1. Unauthenticated requests rejected
    const unauthSnap = await fetch(`${baseUrl}/api/snapshot`);
    assert.equal(unauthSnap.status, 401);

    const unauthPing = await fetch(`${baseUrl}/api/tracking/ping`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ vehicleId: 'CUTTER-01', lat: 18.52, lng: 73.85 }),
    });
    assert.equal(unauthPing.status, 401);

    // 2. Register a new client workspace (PATIL-FARM)
    const regRes = await fetch(`${baseUrl}/api/auth/register-client`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'PATIL-FARM',
        clientName: 'Patil Sugarcane Fleet',
        password: 'patil-secret',
      }),
    });
    assert.equal(regRes.status, 201);
    const regData = await regRes.json();
    assert.equal(regData.client.clientId, 'PATIL-FARM');
    const ownerToken = regData.token;

    // 3. Generate a single-use 6-digit Owner Login OTP and sign in with it
    const ownerOtpRes = await fetch(`${baseUrl}/api/auth/owner-otp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(ownerOtpRes.status, 200);
    const { otp: ownerOtp } = await ownerOtpRes.json();
    assert.match(ownerOtp, /^\d{6}$/);

    const otpLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'PATIL-FARM', otp: ownerOtp }),
    });
    assert.equal(otpLoginRes.status, 200);

    // Owner OTP is single-use: second attempt fails
    const otpReuseRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'PATIL-FARM', otp: ownerOtp }),
    });
    assert.equal(otpReuseRes.status, 401);

    // 4. Register a vehicle in PATIL-FARM & generate Driver 6-digit OTP
    const createRes = await fetch(`${baseUrl}/api/vehicles`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({
        id: 'CUTTER-01',
        name: 'John Deere Harvester #1',
        type: 'cutter',
        driverName: 'Ramesh Patil',
        plateNumber: 'MH-12-HV-101',
      }),
    });
    assert.equal(createRes.status, 201);

    const drvOtpRes = await fetch(`${baseUrl}/api/auth/driver-otp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({ vehicleId: 'CUTTER-01' }),
    });
    assert.equal(drvOtpRes.status, 200);
    const { otp: driverOtp } = await drvOtpRes.json();
    assert.match(driverOtp, /^\d{6}$/);

    // 5. Driver logs in with Client Code + Vehicle ID + 6-digit OTP
    const drvLoginRes = await fetch(`${baseUrl}/api/auth/driver-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'PATIL-FARM',
        vehicleId: 'CUTTER-01',
        otp: driverOtp,
      }),
    });
    assert.equal(drvLoginRes.status, 200);
    const { token: driverToken } = await drvLoginRes.json();

    // 6. Send single ping with driver token (triggers geofence, overspeed, low battery)
    const pingRes = await fetch(`${baseUrl}/api/tracking/ping`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${driverToken}`,
      },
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

    // 7. CUTTER-01 OTP cannot be used for TRUCK-01; fleet-wide ANY OTP allows TRUCK-01
    const wrongVehRes = await fetch(`${baseUrl}/api/tracking/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'PATIL-FARM',
        otp: driverOtp,
        points: [{ vehicleId: 'TRUCK-01', lat: 18.54, lng: 73.83 }],
      }),
    });
    assert.equal(wrongVehRes.status, 401);

    const fleetOtpRes = await fetch(`${baseUrl}/api/auth/driver-otp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({ vehicleId: 'ANY' }),
    });
    const { otp: fleetOtp } = await fleetOtpRes.json();

    const batchRes = await fetch(`${baseUrl}/api/tracking/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'PATIL-FARM',
        otp: fleetOtp,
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
        ],
      }),
    });
    assert.equal(batchRes.status, 200);

    // 8. Verify alerts & history inside PATIL-FARM
    const alertsRes = await fetch(`${baseUrl}/api/alerts`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    const alertsData = await alertsRes.json();
    const kinds = new Set(alertsData.alerts.map((a) => a.kind));
    assert.ok(kinds.has('geofence_enter'));
    assert.ok(kinds.has('overspeed'));
    assert.ok(kinds.has('low_battery'));

    // 9. Verify DEMO client cannot see PATIL-FARM vehicles (tenant isolation)
    const demoLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'DEMO', password: 'demo123' }),
    });
    const { token: demoToken } = await demoLoginRes.json();
    const demoVehRes = await fetch(`${baseUrl}/api/vehicles`, {
      headers: { Authorization: `Bearer ${demoToken}` },
    });
    const demoVehData = await demoVehRes.json();
    assert.equal(demoVehData.vehicles.length, 0);
  } finally {
    await cleanup();
  }
});

test('demo fleet simulator and vercel serverless handler work with client auth', async () => {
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

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'DEMO', password: 'demo123' }),
    });
    assert.equal(loginRes.status, 200);
    const { token } = await loginRes.json();

    const simStart = await fetch(`${baseUrl}/api/simulator/start`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(simStart.status, 200);

    const snapRes = await fetch(`${baseUrl}/api/snapshot`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(snapRes.status, 200);
    const snap = await snapRes.json();
    assert.equal(snap.simulatorRunning, true);
    assert.ok(snap.vehicles.length >= 6);

    await fetch(`${baseUrl}/api/simulator/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});
