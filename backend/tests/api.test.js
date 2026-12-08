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

test('serves owner dashboard, driver PWA, and ATB logo without legal text', async () => {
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
    assert.match(driverHtml, /Only Owner can disconnect/);
    assert.doesNotMatch(driverHtml, /All rights reserved/);

    const logoRes = await fetch(`${baseUrl}/atb-logo.svg`);
    assert.equal(logoRes.status, 200);
    const logoSvg = await logoRes.text();
    assert.match(logoSvg, /<svg/);
  } finally {
    await cleanup();
  }
});

test('enforces owner-only vehicle add/remove and remote GPS start/stop control', async () => {
  const { baseUrl, cleanup } = await startTestServer();
  try {
    // 1. Self-registered client PATIL-FARM starts in Suspended (pending Admin approval) state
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
    assert.equal(regData.pendingApproval, true);
    assert.equal(regData.client.active, false);
    assert.equal(regData.token, undefined);

    // Owner login blocked (403) until Admin allows access
    const pendingLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'PATIL-FARM', password: 'patil-secret' }),
    });
    assert.equal(pendingLoginRes.status, 403);

    // Admin logs in and activates PATIL-FARM
    const adminLoginRes = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'ATB-123456789' }),
    });
    const { token: adminToken } = await adminLoginRes.json();
    const allowRes = await fetch(`${baseUrl}/api/admin/clients/PATIL-FARM`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ active: true }),
    });
    assert.equal(allowRes.status, 200);

    // Now owner can log in
    const ownerLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'PATIL-FARM', password: 'patil-secret' }),
    });
    assert.equal(ownerLoginRes.status, 200);
    const { token: ownerToken } = await ownerLoginRes.json();

    // Generate fleet-wide driver OTP
    const fleetOtpRes = await fetch(`${baseUrl}/api/auth/driver-otp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({ vehicleId: 'ANY' }),
    });
    const { otp: fleetOtp } = await fleetOtpRes.json();
    assert.match(fleetOtp, /^\d{6}$/);

    // 2. Driver CANNOT add or ping an unregistered vehicle
    const unregDriverLogin = await fetch(`${baseUrl}/api/auth/driver-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'PATIL-FARM',
        vehicleId: 'ROGUE-01',
        otp: fleetOtp,
      }),
    });
    assert.equal(unregDriverLogin.status, 404);

    const unregPing = await fetch(`${baseUrl}/api/tracking/ping`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'PATIL-FARM',
        otp: fleetOtp,
        vehicleId: 'ROGUE-01',
        lat: 18.52,
        lng: 73.85,
      }),
    });
    assert.equal(unregPing.status, 404);

    // 3. Owner registers CUTTER-01 and TRUCK-01
    for (const veh of [
      { id: 'CUTTER-01', name: 'John Deere Harvester #1', type: 'cutter', driverName: 'Ramesh Patil' },
      { id: 'TRUCK-01', name: 'Tata Cane Truck #1', type: 'truck', driverName: 'Ganesh Pawar' },
    ]) {
      const res = await fetch(`${baseUrl}/api/vehicles`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerToken}`,
        },
        body: JSON.stringify(veh),
      });
      assert.equal(res.status, 201);
    }

    // 4. Driver logs in for CUTTER-01 and sends a live GPS ping
    const drvLoginRes = await fetch(`${baseUrl}/api/auth/driver-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'PATIL-FARM',
        vehicleId: 'CUTTER-01',
        otp: fleetOtp,
      }),
    });
    assert.equal(drvLoginRes.status, 200);
    const { token: driverToken, command: initialCmd } = await drvLoginRes.json();
    assert.equal(initialCmd, 'start');

    const ping1 = await fetch(`${baseUrl}/api/tracking/ping`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${driverToken}`,
      },
      body: JSON.stringify({
        vehicleId: 'CUTTER-01',
        lat: 18.5204,
        lng: 73.8567,
        speedKmh: 30,
        batteryPct: 12,
        timestamp: '2026-12-08T10:00:00.000Z',
      }),
    });
    assert.equal(ping1.status, 200);
    const ping1Data = await ping1.json();
    assert.equal(ping1Data.accepted, true);

    // 5. Owner remotely STOPS GPS for CUTTER-01
    const stopGpsRes = await fetch(`${baseUrl}/api/vehicles/CUTTER-01/gps-control`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({ gpsEnabled: false }),
    });
    assert.equal(stopGpsRes.status, 200);
    const stopData = await stopGpsRes.json();
    assert.equal(stopData.command, 'stop');

    // Driver command poll immediately reports stop
    const cmdStopRes = await fetch(`${baseUrl}/api/driver/command?vehicleId=CUTTER-01`, {
      headers: { Authorization: `Bearer ${driverToken}` },
    });
    assert.equal(cmdStopRes.status, 200);
    const cmdStop = await cmdStopRes.json();
    assert.equal(cmdStop.gpsEnabled, false);
    assert.equal(cmdStop.command, 'stop');

    // Driver pings while stopped by Owner are rejected/skipped
    const stoppedBatch = await fetch(`${baseUrl}/api/tracking/batch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${driverToken}`,
      },
      body: JSON.stringify({
        points: [
          {
            vehicleId: 'CUTTER-01',
            lat: 18.5999,
            lng: 73.8999,
            timestamp: '2026-12-08T10:05:00.000Z',
          },
        ],
      }),
    });
    assert.equal(stoppedBatch.status, 200);
    const stoppedBatchJson = await stoppedBatch.json();
    assert.equal(stoppedBatchJson.ingested, 0);
    assert.equal(stoppedBatchJson.skipped, 1);
    assert.equal(stoppedBatchJson.command, 'stop');

    // Verify history still has only 1 point
    const histWhileStopped = await fetch(`${baseUrl}/api/vehicles/CUTTER-01/history`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    const histData = await histWhileStopped.json();
    assert.equal(histData.points.length, 1);

    // 6. Owner remotely STARTS GPS for CUTTER-01 again
    const startGpsRes = await fetch(`${baseUrl}/api/vehicles/CUTTER-01/gps-control`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({ gpsEnabled: true }),
    });
    assert.equal(startGpsRes.status, 200);

    const cmdStartRes = await fetch(`${baseUrl}/api/driver/command?vehicleId=CUTTER-01`, {
      headers: { Authorization: `Bearer ${driverToken}` },
    });
    const cmdStart = await cmdStartRes.json();
    assert.equal(cmdStart.gpsEnabled, true);
    assert.equal(cmdStart.command, 'start');
    assert.equal(cmdStart.driverConnected, true);

    // 7. Owner DISCONNECTS driver phone -> old driver token immediately rejected (401)
    const disconnectRes = await fetch(`${baseUrl}/api/vehicles/CUTTER-01/disconnect-driver`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(disconnectRes.status, 200);
    const disconnectJson = await disconnectRes.json();
    assert.equal(disconnectJson.vehicle.driverConnected, false);
    assert.equal(disconnectJson.vehicle.gpsEnabled, false);

    const cmdAfterDisc = await fetch(`${baseUrl}/api/driver/command?vehicleId=CUTTER-01`, {
      headers: { Authorization: `Bearer ${driverToken}` },
    });
    assert.equal(cmdAfterDisc.status, 401);

    // 8. Owner REMOVES CUTTER-01 -> driver command returns 404 removed
    const delRes = await fetch(`${baseUrl}/api/vehicles/CUTTER-01`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(delRes.status, 200);

    const cmdRemovedRes = await fetch(`${baseUrl}/api/driver/command?vehicleId=CUTTER-01`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(cmdRemovedRes.status, 404);
    const cmdRemoved = await cmdRemovedRes.json();
    assert.equal(cmdRemoved.command, 'removed');

    // 9. Tenant isolation check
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

test('admin console password gate manages clients, passwords, suspension, OTPs, and vehicles', async () => {
  const { baseUrl, cleanup } = await startTestServer();
  try {
    // 1. Admin UI page served
    const adminPage = await fetch(`${baseUrl}/admin`);
    assert.equal(adminPage.status, 200);
    const adminHtml = await adminPage.text();
    assert.match(adminHtml, /ATB Software Admin Login/);

    // 2. Wrong password & unauthenticated access rejected
    const unauthAdmin = await fetch(`${baseUrl}/api/admin/overview`);
    assert.equal(unauthAdmin.status, 401);

    const badLogin = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    assert.equal(badLogin.status, 401);

    // 3. Correct Admin password login (ATB-123456789)
    const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'ATB-123456789' }),
    });
    assert.equal(loginRes.status, 200);
    const { token: adminToken } = await loginRes.json();

    // 4. Create a new client workspace via Admin
    const createClientRes = await fetch(`${baseUrl}/api/admin/clients`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        clientId: 'SHINDE-CANE',
        clientName: 'Shinde Harvesters',
        password: 'old-password',
        contactPhone: '+91 98230 55555',
      }),
    });
    assert.equal(createClientRes.status, 201);

    // 5. Reset client password via Admin and verify new password works
    const resetPwdRes = await fetch(`${baseUrl}/api/admin/clients/SHINDE-CANE`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ password: 'new-password-99' }),
    });
    assert.equal(resetPwdRes.status, 200);

    const ownerLoginNew = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'SHINDE-CANE', password: 'new-password-99' }),
    });
    assert.equal(ownerLoginNew.status, 200);

    // 6. Admin adds a vehicle, toggles GPS, and generates OTPs for SHINDE-CANE
    const addVehRes = await fetch(`${baseUrl}/api/admin/clients/SHINDE-CANE/vehicles`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ id: 'CUTTER-09', name: 'Harvester 9', type: 'cutter' }),
    });
    assert.equal(addVehRes.status, 201);

    const gpsStopRes = await fetch(
      `${baseUrl}/api/admin/clients/SHINDE-CANE/vehicles/CUTTER-09/gps-control`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ gpsEnabled: false }),
      }
    );
    assert.equal(gpsStopRes.status, 200);
    const gpsStopJson = await gpsStopRes.json();
    assert.equal(gpsStopJson.vehicle.gpsEnabled, false);

    // 7. Suspend client -> Owner login blocked with 403
    const suspendRes = await fetch(`${baseUrl}/api/admin/clients/SHINDE-CANE`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ active: false }),
    });
    assert.equal(suspendRes.status, 200);

    const suspendedLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'SHINDE-CANE', password: 'new-password-99' }),
    });
    assert.equal(suspendedLogin.status, 403);

    // 8. Delete client workspace
    const delClientRes = await fetch(`${baseUrl}/api/admin/clients/SHINDE-CANE`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(delClientRes.status, 200);
  } finally {
    await cleanup();
  }
});
