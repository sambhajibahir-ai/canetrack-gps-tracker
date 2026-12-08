(() => {
  'use strict';

  const STORAGE_CFG = 'canetrack_driver_cfg_v2';
  const STORAGE_QUEUE = 'canetrack_offline_queue_v2';

  const clientIdEl = document.getElementById('clientId');
  const driverOtpEl = document.getElementById('driverOtp');
  const vehicleIdEl = document.getElementById('vehicleId');
  const vehicleTypeEl = document.getElementById('vehicleType');
  const vehicleNameEl = document.getElementById('vehicleName');
  const driverNameEl = document.getElementById('driverName');
  const plateNumberEl = document.getElementById('plateNumber');
  const statusBanner = document.getElementById('statusBanner');
  const statusTitle = document.getElementById('statusTitle');
  const statusSub = document.getElementById('statusSub');
  const queueBadge = document.getElementById('queueBadge');
  const btnToggleTrack = document.getElementById('btnToggleTrack');
  const btnManualPing = document.getElementById('btnManualPing');
  const loadGrid = document.getElementById('loadGrid');

  let watchId = null;
  let wakeLock = null;
  let currentLoadStatus = 'idle';
  let lastCoords = null;
  let flushing = false;
  let driverToken = null;

  function loadConfig() {
    try {
      const cfg = JSON.parse(localStorage.getItem(STORAGE_CFG) || '{}');
      clientIdEl.value = cfg.clientId || 'DEMO';
      driverOtpEl.value = cfg.driverOtp || '123456';
      vehicleIdEl.value = cfg.vehicleId || 'CUTTER-01';
      vehicleTypeEl.value = cfg.vehicleType || 'cutter';
      vehicleNameEl.value = cfg.vehicleName || 'Sugarcane Cutter #1';
      driverNameEl.value = cfg.driverName || 'Driver';
      plateNumberEl.value = cfg.plateNumber || '';
      currentLoadStatus = cfg.loadStatus || 'idle';
      driverToken = cfg.driverToken || null;
    } catch {
      clientIdEl.value = 'DEMO';
      driverOtpEl.value = '123456';
      vehicleIdEl.value = 'CUTTER-01';
    }
    syncLoadButtons();
  }

  function saveConfig() {
    localStorage.setItem(
      STORAGE_CFG,
      JSON.stringify({
        clientId: clientIdEl.value.trim().toUpperCase(),
        driverOtp: driverOtpEl.value.trim(),
        vehicleId: vehicleIdEl.value.trim(),
        vehicleType: vehicleTypeEl.value,
        vehicleName: vehicleNameEl.value.trim(),
        driverName: driverNameEl.value.trim(),
        plateNumber: plateNumberEl.value.trim(),
        loadStatus: currentLoadStatus,
        driverToken,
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

  async function ensureDriverAuth() {
    const clientId = clientIdEl.value.trim().toUpperCase() || 'DEMO';
    const vehicleId = vehicleIdEl.value.trim() || 'DRIVER-PHONE';
    const otp = driverOtpEl.value.trim();
    const res = await fetch('/api/auth/driver-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId, vehicleId, otp }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Invalid Client Code or Driver OTP');
    }
    driverToken = data.token;
    saveConfig();
    return driverToken;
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
      vehicleId: vehicleIdEl.value.trim() || 'DRIVER-PHONE',
      vehicleName: vehicleNameEl.value.trim() || vehicleIdEl.value.trim(),
      vehicleType: vehicleTypeEl.value,
      driverName: driverNameEl.value.trim() || 'Driver',
      plateNumber: plateNumberEl.value.trim(),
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
    if (flushing) return;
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
      if (res.status === 401) {
        driverToken = null;
        saveConfig();
        statusSub.textContent = 'Invalid Client Code or Driver OTP';
        return;
      }
      if (res.ok) {
        setQueue([]);
        document.getElementById('statSent').textContent = new Date().toLocaleTimeString();
        statusSub.textContent = 'Live GPS synced to Owner Dashboard';
      }
    } catch {
      statusSub.textContent = 'Offline — buffering GPS points on phone';
    } finally {
      flushing = false;
    }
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

  async function startTracking() {
    if (!navigator.geolocation) {
      alert('Geolocation is not supported in this browser.');
      return;
    }
    try {
      await ensureDriverAuth();
    } catch (err) {
      statusSub.textContent = err.message;
      alert(err.message);
      return;
    }

    await requestWakeLock();

    statusBanner.classList.add('active');
    statusTitle.textContent = 'Shift Active — Tracking GPS';
    statusSub.textContent = 'Waiting for GPS satellite fix...';
    btnToggleTrack.textContent = 'Stop Shift Tracking';
    btnToggleTrack.classList.add('stop');

    watchId = navigator.geolocation.watchPosition(
      async (pos) => {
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

  function stopTracking() {
    if (watchId !== null) {
      navigator.geolocation.clearWatch(watchId);
      watchId = null;
    }
    releaseWakeLock();
    statusBanner.classList.remove('active');
    statusTitle.textContent = 'Tracking Stopped';
    statusSub.textContent = 'Press Start Shift to share live GPS';
    btnToggleTrack.textContent = 'Start Shift Tracking';
    btnToggleTrack.classList.remove('stop');
  }

  btnToggleTrack.addEventListener('click', () => {
    if (watchId === null) startTracking();
    else stopTracking();
  });

  btnManualPing.addEventListener('click', async () => {
    try {
      await ensureDriverAuth();
    } catch (err) {
      statusSub.textContent = err.message;
      return;
    }
    if (!navigator.geolocation) return;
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
  });

  loadGrid.addEventListener('click', async (e) => {
    const btn = e.target.closest('.load-btn');
    if (!btn) return;
    currentLoadStatus = btn.dataset.status;
    syncLoadButtons();
    saveConfig();
    if (lastCoords) {
      const point = await buildPoint(lastCoords);
      await sendOrQueue(point);
    }
  });

  [clientIdEl, driverOtpEl, vehicleIdEl, vehicleTypeEl, vehicleNameEl, driverNameEl, plateNumberEl].forEach((el) => {
    el.addEventListener('change', () => {
      driverToken = null;
      saveConfig();
    });
  });

  window.addEventListener('online', flushQueue);
  setInterval(flushQueue, 15000);

  loadConfig();
  setQueue(getQueue());
})();
