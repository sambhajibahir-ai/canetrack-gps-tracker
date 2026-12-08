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

    // 7b. Admin can reveal encrypted credentials & export full client data even when suspended
    const credsRes = await fetch(`${baseUrl}/api/admin/clients/SHINDE-CANE/credentials`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(credsRes.status, 200);
    const { credentials } = await credsRes.json();
    assert.equal(credentials.password, 'new-password-99');
    assert.equal(credentials.passwordRecoverable, true);
    assert.equal(credentials.vehicleCredentials.length, 1);
    assert.equal(credentials.vehicleCredentials[0].vehicleId, 'CUTTER-09');

    const demoCredsRes = await fetch(`${baseUrl}/api/admin/clients/DEMO/credentials`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(demoCredsRes.status, 200);
    const { credentials: demoCreds } = await demoCredsRes.json();
    assert.equal(demoCreds.password, 'demo123');

    const exportRes = await fetch(`${baseUrl}/api/admin/clients/SHINDE-CANE/export`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(exportRes.status, 200);
    const exported = await exportRes.json();
    assert.equal(exported.client.clientId, 'SHINDE-CANE');
    assert.equal(exported.vehicles.length, 1);
    assert.equal(exported.vehicles[0].id, 'CUTTER-09');
    assert.equal(exported.client.passwordHash, undefined);
    assert.equal(exported.client.encryptedPassword, undefined);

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

test('persists clients, vehicles, and tokens across serverless cold instances via Upstash Redis REST', async () => {
  const http = require('node:http');
  const kvStore = new Map();
  const redisSrv = http.createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer test-token') {
      res.writeHead(401);
      res.end('Unauthorized');
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/get/')) {
      const key = decodeURIComponent(req.url.slice('/get/'.length));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: kvStore.has(key) ? kvStore.get(key) : null }));
      return;
    }
    if (req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const [cmd, key, val] = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (cmd === 'SET') {
          kvStore.set(key, val);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: 'OK' }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => redisSrv.listen(0, '127.0.0.1', resolve));
  const redisUrl = `http://127.0.0.1:${redisSrv.address().port}`;

  const prevUrl = process.env.UPSTASH_REDIS_REST_URL;
  const prevTok = process.env.UPSTASH_REDIS_REST_TOKEN;
  const prevSec = process.env.AUTH_SECRET;
  process.env.UPSTASH_REDIS_REST_URL = redisUrl;
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  process.env.AUTH_SECRET = 'test-auth-secret-123';

  const tmpDir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-redis-1-'));
  const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-redis-2-'));
  const app1 = createApp({ serverless: true, dataFile: path.join(tmpDir1, 'db.json') });
  const app2 = createApp({ serverless: true, dataFile: path.join(tmpDir2, 'db.json') });
  const srv1 = http.createServer(app1.handleRequest);
  const srv2 = http.createServer(app2.handleRequest);
  await new Promise((resolve) => srv1.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => srv2.listen(0, '127.0.0.1', resolve));
  const url1 = `http://127.0.0.1:${srv1.address().port}`;
  const url2 = `http://127.0.0.1:${srv2.address().port}`;

  try {
    // Instance 1: Admin creates client & vehicle
    const adminLogin = await fetch(`${url1}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'ATB-123456789' }),
    });
    const { token: adminToken } = await adminLogin.json();

    const createRes = await fetch(`${url1}/api/admin/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ clientId: 'PERSIST-FARM', clientName: 'Persist Farm', password: 'pass' }),
    });
    assert.equal(createRes.status, 201);

    await fetch(`${url1}/api/admin/clients/PERSIST-FARM/vehicles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ id: 'CUTTER-77', name: 'Harvester 77', type: 'cutter' }),
    });

    // Instance 2 (cold/separate /tmp): sees persistence=redis, PERSIST-FARM, and CUTTER-77!
    const health2 = await (await fetch(`${url2}/api/health`)).json();
    assert.equal(health2.persistence, 'redis');

    const ownerLogin2 = await fetch(`${url2}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'PERSIST-FARM', password: 'pass' }),
    });
    assert.equal(ownerLogin2.status, 200);
    const { token: ownerToken2 } = await ownerLogin2.json();

    const vehs2 = await (
      await fetch(`${url2}/api/vehicles`, { headers: { Authorization: `Bearer ${ownerToken2}` } })
    ).json();
    assert.equal(vehs2.vehicles.length, 1);
    assert.equal(vehs2.vehicles[0].id, 'CUTTER-77');
  } finally {
    if (prevUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = prevUrl;
    if (prevTok === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = prevTok;
    if (prevSec === undefined) delete process.env.AUTH_SECRET;
    else process.env.AUTH_SECRET = prevSec;
    await app1.close();
    await app2.close();
    await new Promise((r) => srv1.close(r));
    await new Promise((r) => srv2.close(r));
    await new Promise((r) => redisSrv.close(r));
    fs.rmSync(tmpDir1, { recursive: true, force: true });
    fs.rmSync(tmpDir2, { recursive: true, force: true });
  }
});
