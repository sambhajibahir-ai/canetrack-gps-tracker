(() => {
  'use strict';

  const STORAGE_CFG = 'canetrack_driver_cfg_v3';
  const STORAGE_QUEUE = 'canetrack_offline_queue_v3';

  const clientIdEl = document.getElementById('clientId');
  const driverOtpEl = document.getElementById('driverOtp');
  const vehicleIdEl = document.getElementById('vehicleId');
  const assignedVehicleInfo = document.getElementById('assignedVehicleInfo');
  const statusBanner = document.getElementById('statusBanner');
  const statusTitle = document.getElementById('statusTitle');
  const statusSub = document.getElementById('statusSub');
  const queueBadge = document.getElementById('queueBadge');
  const btnToggleTrack = document.getElementById('btnToggleTrack');
  const lockedBadge = document.getElementById('lockedBadge');
  const btnManualPing = document.getElementById('btnManualPing');
  const loadGrid = document.getElementById('loadGrid');

  let connected = false;
  let ownerGpsEnabled = false;
  let watchId = null;
  let commandTimer = null;
  let wakeLock = null;
  let currentLoadStatus = 'idle';
  let lastCoords = null;
  let flushing = false;
  let driverToken = null;

  function loadConfig() {
    let wasConnected = false;
    try {
      const cfg = JSON.parse(localStorage.getItem(STORAGE_CFG) || '{}');
      clientIdEl.value = cfg.clientId || 'DEMO';
      driverOtpEl.value = cfg.driverOtp || '123456';
      vehicleIdEl.value = cfg.vehicleId || 'CUTTER-01';
      currentLoadStatus = cfg.loadStatus || 'idle';
      driverToken = cfg.driverToken || null;
      wasConnected = Boolean(cfg.connected && cfg.driverToken);
    } catch {
      clientIdEl.value = 'DEMO';
      driverOtpEl.value = '123456';
      vehicleIdEl.value = 'CUTTER-01';
    }
    syncLoadButtons();
    return wasConnected;
  }

  function saveConfig() {
    localStorage.setItem(
      STORAGE_CFG,
      JSON.stringify({
        clientId: clientIdEl.value.trim().toUpperCase(),
        driverOtp: driverOtpEl.value.trim(),
        vehicleId: vehicleIdEl.value.trim(),
        loadStatus: currentLoadStatus,
        driverToken,
        connected,
      })
    );
  }

  function syncLoadButtons() {
    loadGrid.querySelectorAll('.load-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.status === currentLoadStatus);
    });
  }

  function getQueue() {
    try {
      const q = JSON.parse(localStorage.getItem(STORAGE_QUEUE) || '[]');
      return Array.isArray(q) ? q : [];
    } catch {
      return [];
    }
  }

  function setQueue(q) {
    const trimmed = q.slice(-500);
    localStorage.setItem(STORAGE_QUEUE, JSON.stringify(trimmed));
    queueBadge.textContent = `Queue: ${trimmed.length}`;
  }

  async function authenticateDriver() {
    const clientId = clientIdEl.value.trim().toUpperCase() || 'DEMO';
    const vehicleId = vehicleIdEl.value.trim();
    const otp = driverOtpEl.value.trim();
    if (!vehicleId) {
      throw new Error('Vehicle ID is required');
    }
    const res = await fetch('/api/auth/driver-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId, vehicleId, otp }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Authentication failed');
    }
    driverToken = data.token;
    return data;
  }

  async function getBatteryPct() {
    if (!navigator.getBattery) return null;
    try {
      const b = await navigator.getBattery();
      return Math.round(b.level * 100);
    } catch {
      return null;
    }
  }

  async function buildPoint(pos) {
    const batteryPct = await getBatteryPct();
    const speedMs = pos.coords.speed;
    const speedKmh =
      typeof speedMs === 'number' && Number.isFinite(speedMs) && speedMs >= 0
        ? Math.round(speedMs * 3.6 * 10) / 10
        : 0;

    return {
      vehicleId: vehicleIdEl.value.trim(),
      loadStatus: currentLoadStatus,
      lat: pos.coords.latitude,
      lng: pos.coords.longitude,
      speedKmh,
      heading: Number.isFinite(pos.coords.heading) ? pos.coords.heading : 0,
      accuracyMeters: Number.isFinite(pos.coords.accuracy)
        ? Math.round(pos.coords.accuracy)
        : null,
      batteryPct,
      timestamp: new Date(pos.timestamp || Date.now()).toISOString(),
    };
  }

  async function requestWakeLock() {
    if (!('wakeLock' in navigator)) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
    } catch {
      // ignore if disallowed
    }
  }

  function releaseWakeLock() {
    if (wakeLock) {
      wakeLock.release().catch(() => {});
      wakeLock = null;
    }
  }

  function stopGpsWatch() {
    if (watchId !== null) {
      navigator.geolocation.clearWatch(watchId);
      watchId = null;
    }
    releaseWakeLock();
  }

  async function startGpsWatch() {
    if (watchId !== null) return;
    if (!navigator.geolocation) {
      statusSub.textContent = 'Geolocation is not supported in this browser.';
      return;
    }
    await requestWakeLock();
    watchId = navigator.geolocation.watchPosition(
      async (pos) => {
        if (!connected || !ownerGpsEnabled) return;
        lastCoords = pos;
        const point = await buildPoint(pos);
        await sendOrQueue(point);
      },
      (err) => {
        statusSub.textContent = `GPS error: ${err.message}`;
      },
      {
        enableHighAccuracy: true,
        maximumAge: 3000,
        timeout: 15000,
      }
    );
  }

  async function applyOwnerCommand(cmd) {
    if (cmd.vehicleName) {
      assignedVehicleInfo.textContent = `Assigned Vehicle: ${cmd.vehicleName} (${cmd.vehicleType})`;
    }
    ownerGpsEnabled = Boolean(cmd.gpsEnabled);
    if (ownerGpsEnabled) {
      statusBanner.classList.add('active');
      statusTitle.textContent = 'GPS Active (Owner Started)';
      statusSub.textContent = 'Sending live GPS coordinates to Owner';
      await startGpsWatch();
    } else {
      statusBanner.classList.remove('active');
      statusTitle.textContent = 'GPS Stopped by Owner';
      statusSub.textContent = 'Standing by — waiting for Owner to start GPS';
      stopGpsWatch();
    }
  }

  async function pollOwnerCommand() {
    if (!connected) return;
    try {
      const clientId = clientIdEl.value.trim().toUpperCase() || 'DEMO';
      const vehicleId = vehicleIdEl.value.trim();
      const otp = driverOtpEl.value.trim();
      const headers = {};
      if (driverToken) {
        headers.Authorization = `Bearer ${driverToken}`;
      }
      const res = await fetch(
        `/api/driver/command?clientId=${encodeURIComponent(clientId)}&vehicleId=${encodeURIComponent(
          vehicleId
        )}&otp=${encodeURIComponent(otp)}`,
        { headers }
      );
      if (res.status === 404) {
        unlockFromOwner('Vehicle removed or not registered by Owner');
        return;
      }
      if (res.status === 401) {
        unlockFromOwner('Disconnected by Owner');
        return;
      }
      if (res.ok) {
        const cmd = await res.json();
        await applyOwnerCommand(cmd);
      }
    } catch {
      // keep locked state when offline
    }
  }

  async function sendOrQueue(point) {
    document.getElementById('statCoords').textContent = `${point.lat.toFixed(5)}, ${point.lng.toFixed(5)}`;
    document.getElementById('statSpeed').textContent = `${point.speedKmh} km/h`;
    document.getElementById('statAcc').textContent =
      point.accuracyMeters !== null ? `${point.accuracyMeters} m` : '-- m';

    const queue = getQueue();
    queue.push(point);
    setQueue(queue);
    await flushQueue();
  }

  async function flushQueue() {
    if (flushing || !connected || !ownerGpsEnabled) return;
    const queue = getQueue();
    if (queue.length === 0) return;
    flushing = true;
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (driverToken) {
        headers.Authorization = `Bearer ${driverToken}`;
      }
      const res = await fetch('/api/tracking/batch', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          clientId: clientIdEl.value.trim().toUpperCase() || 'DEMO',
          otp: driverOtpEl.value.trim(),
          points: queue,
        }),
      });
      if (res.status === 404) {
        setQueue([]);
        unlockFromOwner('Vehicle removed by Owner');
        return;
      }
      if (res.status === 401) {
        setQueue([]);
        unlockFromOwner('Disconnected by Owner');
        return;
      }
      if (res.ok) {
        const data = await res.json();
        setQueue([]);
        if (data.gpsEnabled === false) {
          await applyOwnerCommand({ gpsEnabled: false });
        } else {
          document.getElementById('statSent').textContent = new Date().toLocaleTimeString();
          statusSub.textContent = 'Live GPS synced to Owner Dashboard';
        }
      }
    } catch {
      statusSub.textContent = 'Offline — buffering GPS points on phone';
    } finally {
      flushing = false;
    }
  }

  function applyConnectedLockUi() {
    btnToggleTrack.style.display = 'none';
    lockedBadge.style.display = 'flex';
    [clientIdEl, driverOtpEl, vehicleIdEl].forEach((el) => {
      el.disabled = true;
    });
  }

  async function connectPhone() {
    try {
      const loginData = await authenticateDriver();
      connected = true;
      saveConfig();
      applyConnectedLockUi();
      await applyOwnerCommand(loginData);
      if (commandTimer) clearInterval(commandTimer);
      commandTimer = setInterval(pollOwnerCommand, 4000);
    } catch (err) {
      statusTitle.textContent = 'Connection Rejected';
      statusSub.textContent = err.message;
      alert(err.message);
    }
  }

  // Only invoked when the Owner disconnects or removes this vehicle from the server.
  function unlockFromOwner(reason) {
    connected = false;
    ownerGpsEnabled = false;
    driverToken = null;
    saveConfig();
    stopGpsWatch();
    if (commandTimer) {
      clearInterval(commandTimer);
      commandTimer = null;
    }
    [clientIdEl, driverOtpEl, vehicleIdEl].forEach((el) => {
      el.disabled = false;
    });
    btnToggleTrack.style.display = '';
    lockedBadge.style.display = 'none';
    statusBanner.classList.remove('active');
    statusTitle.textContent = 'Disconnected by Owner';
    statusSub.textContent = reason;
    assignedVehicleInfo.textContent = 'Vehicle details and GPS Start/Stop are controlled by the Owner.';
  }

  btnToggleTrack.addEventListener('click', () => {
    if (!connected) connectPhone();
  });

  btnManualPing.addEventListener('click', async () => {
    if (!connected) {
      await connectPhone();
      return;
    }
    await pollOwnerCommand();
    if (ownerGpsEnabled && navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        async (pos) => {
          lastCoords = pos;
          const point = await buildPoint(pos);
          await sendOrQueue(point);
        },
        (err) => {
          statusSub.textContent = `GPS error: ${err.message}`;
        },
        { enableHighAccuracy: true, timeout: 10000 }
      );
    }
  });

  loadGrid.addEventListener('click', async (e) => {
    const btn = e.target.closest('.load-btn');
    if (!btn) return;
    currentLoadStatus = btn.dataset.status;
    syncLoadButtons();
    saveConfig();
    if (connected && ownerGpsEnabled && lastCoords) {
      const point = await buildPoint(lastCoords);
      await sendOrQueue(point);
    }
  });

  [clientIdEl, driverOtpEl, vehicleIdEl].forEach((el) => {
    el.addEventListener('change', () => {
      if (!connected) {
        driverToken = null;
        saveConfig();
      }
    });
  });

  window.addEventListener('online', flushQueue);
  setInterval(flushQueue, 15000);

  const wasConnected = loadConfig();
  setQueue(getQueue());
  if (wasConnected) {
    connected = true;
    applyConnectedLockUi();
    pollOwnerCommand();
    commandTimer = setInterval(pollOwnerCommand, 4000);
  }
})();
