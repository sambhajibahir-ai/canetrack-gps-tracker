(() => {
  'use strict';

  const TYPE_META = {
    cutter: { label: 'Cutter Machine', color: '#10b981', emoji: '🚜' },
    tractor: { label: 'Tractor', color: '#38bdf8', emoji: '🛞' },
    truck: { label: 'Cane Truck', color: '#f59e0b', emoji: '🚛' },
    support: { label: 'Support', color: '#a78bfa', emoji: '🚙' },
  };

  const LOAD_LABELS = {
    idle: 'Idle',
    cutting: 'Cutting Cane',
    loading: 'Loading Cane',
    loaded_to_mill: 'Loaded → Mill',
    unloading: 'Unloading at Mill',
    returning_empty: 'Returning Empty',
  };

  const AUTH_STORAGE_KEY = 'canetrack_owner_auth_v1';

  const state = {
    token: null,
    clientId: null,
    clientName: null,
    vehicles: new Map(),
    geofences: [],
    alerts: [],
    filterType: 'all',
    searchQuery: '',
    selectedId: null,
    showTrail: true,
    fullMap: false,
    showSidebar: true,
    showAlerts: window.innerWidth > 900,
    showGeofences: true,
    simulatorRunning: false,
    serverless: false,
    useLeaflet: typeof window.L !== 'undefined',
  };

  // DOM refs
  const appShellEl = document.getElementById('appShell');
  const topbarEl = document.getElementById('topbar');
  const vehicleListEl = document.getElementById('vehicleList');
  const searchInput = document.getElementById('searchInput');
  const filterTabs = document.getElementById('filterTabs');
  const streamBadge = document.getElementById('streamBadge');
  const streamText = document.getElementById('streamText');
  const btnToggleSim = document.getElementById('btnToggleSim');
  const detailCard = document.getElementById('detailCard');
  const alertsPanelEl = document.getElementById('alertsPanel');
  const alertsListEl = document.getElementById('alertsList');
  const alertCountEl = document.getElementById('alertCount');
  const alertPillCountEl = document.getElementById('alertPillCount');
  const clientBadgeEl = document.getElementById('clientBadge');
  const authOverlayEl = document.getElementById('authOverlay');
  const btnFullMap = document.getElementById('btnFullMap');
  const btnTopFullMap = document.getElementById('btnTopFullMap');
  const btnToggleFleet = document.getElementById('btnToggleFleet');
  const btnToggleAlerts = document.getElementById('btnToggleAlerts');
  const btnToggleGeofences = document.getElementById('btnToggleGeofences');

  // Map setup
  let map = null;
  const markers = new Map();
  const geofenceLayers = new Map();
  let activeTrailLayer = null;
  let hasFittedInitialBounds = false;

  if (state.useLeaflet) {
    map = L.map('map', { zoomControl: true }).setView([18.545, 73.83], 13);
    const osm = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    });
    const sat = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      {
        maxZoom: 19,
        attribution: 'Tiles &copy; Esri',
      }
    );
    osm.addTo(map);
    L.control.layers({ 'Street Map': osm, Satellite: sat }).addTo(map);
  } else {
    document.getElementById('map').classList.add('hidden');
    document.getElementById('fallbackMap').classList.remove('hidden');
  }

  function formatTimeAgo(iso) {
    if (!iso) return 'Never';
    const diffSec = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
    if (diffSec < 10) return 'Just now';
    if (diffSec < 60) return `${diffSec}s ago`;
    const mins = Math.round(diffSec / 60);
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.round(mins / 60);
    return `${hrs}h ago`;
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function updateKPIs() {
    const all = Array.from(state.vehicles.values());
    document.getElementById('kpiTotal').textContent = all.length;
    document.getElementById('kpiOnline').textContent = all.filter(
      (v) => v.connectionStatus === 'online'
    ).length;
    document.getElementById('kpiCutters').textContent = all.filter(
      (v) => v.type === 'cutter'
    ).length;
    document.getElementById('kpiTractors').textContent = all.filter(
      (v) => v.type === 'tractor'
    ).length;
    document.getElementById('kpiTrucks').textContent = all.filter(
      (v) => v.type === 'truck'
    ).length;
  }

  function renderVehicleList() {
    const q = state.searchQuery.trim().toLowerCase();
    const list = Array.from(state.vehicles.values()).filter((v) => {
      if (state.filterType !== 'all' && v.type !== state.filterType) return false;
      if (!q) return true;
      return (
        v.name.toLowerCase().includes(q) ||
        v.id.toLowerCase().includes(q) ||
        (v.driverName || '').toLowerCase().includes(q) ||
        (v.plateNumber || '').toLowerCase().includes(q)
      );
    });

    if (list.length === 0) {
      vehicleListEl.innerHTML =
        '<div class="empty-state">No matching vehicles.<br/>Click <strong>+ Add Vehicle</strong> or <strong>Start Demo Fleet</strong>.</div>';
      return;
    }

    vehicleListEl.innerHTML = list
      .map((v) => {
        const meta = TYPE_META[v.type] || TYPE_META.cutter;
        const loc = v.lastLocation;
        const speed = loc ? `${loc.speedKmh} km/h` : '--';
        const bat = loc && loc.batteryPct !== null ? `${loc.batteryPct}%` : '--';
        const load = LOAD_LABELS[v.loadStatus] || v.loadStatus || 'Idle';
        const selectedClass = v.id === state.selectedId ? 'selected' : '';
        const statusClass = `status-${v.connectionStatus || 'offline'}`;
        const gpsOn = v.gpsEnabled !== false;
        const phoneConnected = Boolean(v.driverConnected);
        return `
          <div class="vehicle-card ${selectedClass}" data-id="${escapeHtml(v.id)}">
            <div class="card-top">
              <div>
                <h3 class="card-title">${meta.emoji} ${escapeHtml(v.name)}</h3>
                <div class="card-sub">${escapeHtml(v.driverName || 'Unassigned')} • ${escapeHtml(
          v.plateNumber || v.id
        )}</div>
              </div>
              <span class="type-badge type-${escapeHtml(v.type)}">${escapeHtml(meta.label)}</span>
            </div>
            <div class="card-metrics">
              <span class="status-pill ${statusClass}">
                <span class="status-dot"></span>
                ${escapeHtml(v.connectionStatus || 'never_seen')}
              </span>
              <span>⚡ ${escapeHtml(speed)}</span>
              <span>📦 ${escapeHtml(load)}</span>
              <span>🔋 ${escapeHtml(bat)}</span>
              <span>${phoneConnected ? '🔒 Phone Connected' : '📱 Unpaired'}</span>
              <span>🕒 ${formatTimeAgo(loc?.timestamp)}</span>
            </div>
            <div class="card-controls">
              <span class="gps-state ${gpsOn ? 'on' : 'off'}">
                ${gpsOn ? '● GPS ON' : '■ GPS Stopped'}
              </span>
              <div style="display:flex;gap:4px;flex-wrap:wrap;">
                <button
                  class="btn btn-small ${gpsOn ? 'btn-danger' : 'btn-primary'}"
                  data-action="toggle-gps"
                  data-id="${escapeHtml(v.id)}"
                  type="button"
                >${gpsOn ? 'Stop GPS' : 'Start GPS'}</button>
                ${
                  phoneConnected
                    ? `<button
                  class="btn btn-small btn-secondary"
                  data-action="disconnect-phone"
                  data-id="${escapeHtml(v.id)}"
                  type="button"
                >Disconnect</button>`
                    : ''
                }
                <button
                  class="btn btn-small btn-secondary"
                  data-action="remove-veh"
                  data-id="${escapeHtml(v.id)}"
                  type="button"
                >Remove</button>
              </div>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function renderMarkers() {
    if (!state.useLeaflet) {
      drawFallbackCanvas();
      return;
    }

    const activeIds = new Set();
    const bounds = [];

    for (const v of state.vehicles.values()) {
      if (!v.lastLocation) continue;
      activeIds.add(v.id);
      const { lat, lng, speedKmh } = v.lastLocation;
      bounds.push([lat, lng]);
      const meta = TYPE_META[v.type] || TYPE_META.cutter;
      const popupHtml = `
        <strong>${escapeHtml(v.name)}</strong><br/>
        Driver: ${escapeHtml(v.driverName || 'Driver')}<br/>
        Status: ${escapeHtml(LOAD_LABELS[v.loadStatus] || v.loadStatus)}<br/>
        Speed: ${speedKmh} km/h
      `;

      let marker = markers.get(v.id);
      if (!marker) {
        const icon = L.divIcon({
          className: '',
          html: `<div class="vehicle-pin" style="background:${meta.color}">${meta.emoji}</div>`,
          iconSize: [34, 34],
          iconAnchor: [17, 17],
        });
        marker = L.marker([lat, lng], { icon }).addTo(map);
        marker.on('click', () => selectVehicle(v.id));
        markers.set(v.id, marker);
      } else {
        marker.setLatLng([lat, lng]);
      }
      marker.bindTooltip(`${v.name} (${speedKmh} km/h)`, { direction: 'top', offset: [0, -14] });
      marker.bindPopup(popupHtml);
    }

    for (const [id, marker] of markers.entries()) {
      if (!activeIds.has(id)) {
        map.removeLayer(marker);
        markers.delete(id);
      }
    }

    if (!hasFittedInitialBounds && bounds.length > 0) {
      map.fitBounds(bounds, { padding: [50, 50], maxZoom: 15 });
      hasFittedInitialBounds = true;
    }
  }

  function renderGeofences() {
    if (!state.useLeaflet) {
      drawFallbackCanvas();
      return;
    }
    for (const layer of geofenceLayers.values()) {
      map.removeLayer(layer);
    }
    geofenceLayers.clear();

    if (!state.showGeofences) {
      return;
    }

    for (const gf of state.geofences) {
      const color = gf.kind === 'mill' ? '#f59e0b' : gf.kind === 'depot' ? '#38bdf8' : '#a855f7';
      const circle = L.circle([gf.lat, gf.lng], {
        radius: gf.radiusMeters,
        color,
        fillColor: color,
        fillOpacity: 0.12,
        weight: 2,
      })
        .bindTooltip(`${gf.name} (${gf.radiusMeters}m)`)
        .addTo(map);
      geofenceLayers.set(gf.id, circle);
    }
  }

  function drawFallbackCanvas() {
    const canvas = document.getElementById('fallbackMap');
    if (!canvas || canvas.classList.contains('hidden')) return;
    const rect = canvas.parentElement.getBoundingClientRect();
    canvas.width = rect.width || 800;
    canvas.height = rect.height || 500;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#09131c';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Grid
    ctx.strokeStyle = '#172536';
    ctx.lineWidth = 1;
    for (let x = 0; x < canvas.width; x += 50) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, canvas.height);
      ctx.stroke();
    }
    for (let y = 0; y < canvas.height; y += 50) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(canvas.width, y);
      ctx.stroke();
    }

    const pts = [];
    for (const v of state.vehicles.values()) {
      if (v.lastLocation) pts.push(v.lastLocation);
    }
    for (const gf of state.geofences) {
      pts.push(gf);
    }
    if (pts.length === 0) return;

    const lats = pts.map((p) => p.lat);
    const lngs = pts.map((p) => p.lng);
    const minLat = Math.min(...lats) - 0.01;
    const maxLat = Math.max(...lats) + 0.01;
    const minLng = Math.min(...lngs) - 0.01;
    const maxLng = Math.max(...lngs) + 0.01;

    const toXY = (lat, lng) => ({
      x: ((lng - minLng) / Math.max(0.0001, maxLng - minLng)) * (canvas.width - 80) + 40,
      y: (1 - (lat - minLat) / Math.max(0.0001, maxLat - minLat)) * (canvas.height - 80) + 40,
    });

    if (state.showGeofences) {
      for (const gf of state.geofences) {
        const { x, y } = toXY(gf.lat, gf.lng);
        ctx.beginPath();
        ctx.arc(x, y, 26, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(168, 85, 247, 0.16)';
        ctx.fill();
        ctx.strokeStyle = '#a855f7';
        ctx.stroke();
        ctx.fillStyle = '#cbd5e1';
        ctx.font = '11px sans-serif';
        ctx.fillText(gf.name, x + 8, y - 8);
      }
    }

    for (const v of state.vehicles.values()) {
      if (!v.lastLocation) continue;
      const { x, y } = toXY(v.lastLocation.lat, v.lastLocation.lng);
      const meta = TYPE_META[v.type] || TYPE_META.cutter;
      ctx.beginPath();
      ctx.arc(x, y, 9, 0, Math.PI * 2);
      ctx.fillStyle = meta.color;
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.font = '12px sans-serif';
      ctx.fillText(`${v.name} (${v.lastLocation.speedKmh} km/h)`, x + 12, y + 4);
    }
  }

  async function loadAndDrawTrail(vehicleId) {
    if (!state.useLeaflet || !map) return;
    if (activeTrailLayer) {
      map.removeLayer(activeTrailLayer);
      activeTrailLayer = null;
    }
    if (!state.showTrail || !vehicleId) return;

    try {
      const res = await apiFetch(
        `/api/vehicles/${encodeURIComponent(vehicleId)}/history?limit=250`
      );
      if (!res.ok) return;
      const data = await res.json();
      const latlngs = (data.points || []).map((p) => [p.lat, p.lng]);
      if (latlngs.length > 1) {
        const v = state.vehicles.get(vehicleId);
        const color = (TYPE_META[v?.type] || TYPE_META.cutter).color;
        activeTrailLayer = L.polyline(latlngs, {
          color,
          weight: 4,
          opacity: 0.75,
          dashArray: '6 6',
        }).addTo(map);
      }
    } catch {
      // ignore trail fetch error
    }
  }

  function renderDetailCard() {
    if (!state.selectedId || !state.vehicles.has(state.selectedId)) {
      detailCard.classList.add('hidden');
      return;
    }
    const v = state.vehicles.get(state.selectedId);
    const meta = TYPE_META[v.type] || TYPE_META.cutter;
    const loc = v.lastLocation;

    const badge = document.getElementById('detailType');
    badge.textContent = meta.label;
    badge.className = `type-badge type-${v.type}`;

    document.getElementById('detailName').textContent = v.name;
    document.getElementById('detailDriver').textContent = `${v.driverName || 'Driver'} • ${
      v.plateNumber || 'No plate'
    }`;
    document.getElementById('detailSpeed').textContent = loc ? `${loc.speedKmh} km/h` : '--';
    document.getElementById('detailLoad').textContent =
      LOAD_LABELS[v.loadStatus] || v.loadStatus || 'Idle';
    document.getElementById('detailBattery').textContent =
      loc && loc.batteryPct !== null ? `${loc.batteryPct}%` : '--';
    document.getElementById('detailDistance').textContent = `${(
      (v.totalDistanceMeters || 0) / 1000
    ).toFixed(2)} km`;
    document.getElementById('detailCoords').textContent = loc
      ? `${loc.lat.toFixed(5)}, ${loc.lng.toFixed(5)}`
      : 'Waiting GPS';
    document.getElementById('detailLastSeen').textContent = formatTimeAgo(loc?.timestamp);
    document.getElementById('detailVehicleId').textContent = `${state.clientId || 'DEMO'} • ${v.id} • OTP: ${
      v.pairingCode || '------'
    }`;

    const gpsOn = v.gpsEnabled !== false;
    const btnToggleGps = document.getElementById('btnToggleGps');
    btnToggleGps.textContent = gpsOn ? 'Stop Driver GPS' : 'Start Driver GPS';
    btnToggleGps.className = `btn btn-small ${gpsOn ? 'btn-danger' : 'btn-primary'}`;

    const btnDisconnectPhone = document.getElementById('btnDisconnectPhone');
    btnDisconnectPhone.disabled = !v.driverConnected;
    btnDisconnectPhone.textContent = v.driverConnected ? 'Disconnect Phone' : 'Phone Unpaired';

    detailCard.classList.remove('hidden');
  }

  function renderAlerts() {
    alertCountEl.textContent = state.alerts.length;
    if (alertPillCountEl) {
      alertPillCountEl.textContent = state.alerts.length;
    }
    alertsPanelEl.classList.toggle('hidden', !state.showAlerts);
    btnToggleAlerts.classList.toggle('active', state.showAlerts);
    if (state.alerts.length === 0) {
      alertsListEl.innerHTML = '<li class="muted">No alerts yet.</li>';
      return;
    }
    alertsListEl.innerHTML = state.alerts
      .slice(0, 20)
      .map(
        (a) => `
        <li class="alert-item ${escapeHtml(a.level || 'info')}">
          <span>${escapeHtml(a.message)}</span>
          <span class="alert-time">${formatTimeAgo(a.timestamp)}</span>
        </li>
      `
      )
      .join('');
  }

  function syncLayoutUi() {
    appShellEl.classList.toggle('full-map', state.fullMap);
    appShellEl.classList.toggle('hide-sidebar', !state.showSidebar);

    btnFullMap.textContent = state.fullMap ? 'Show Panels' : 'Full Map';
    btnFullMap.classList.toggle('active', state.fullMap);
    if (btnTopFullMap) {
      btnTopFullMap.textContent = state.fullMap ? 'Show Panels' : 'Full Map';
    }

    btnToggleFleet.textContent = state.showSidebar ? 'Hide Fleet' : 'Show Fleet';
    btnToggleFleet.classList.toggle('active', state.showSidebar && !state.fullMap);
    btnToggleFleet.style.display = state.fullMap ? 'none' : '';

    btnToggleGeofences.textContent = state.showGeofences ? 'Geofences: ON' : 'Geofences: OFF';
    btnToggleGeofences.classList.toggle('active', state.showGeofences);

    alertsPanelEl.classList.toggle('hidden', !state.showAlerts);
    btnToggleAlerts.classList.toggle('active', state.showAlerts);

    if (map) {
      setTimeout(() => map.invalidateSize(), 60);
    } else {
      drawFallbackCanvas();
    }
  }

  function selectVehicle(id, centerOnMap = true) {
    state.selectedId = id;
    renderVehicleList();
    renderDetailCard();
    loadAndDrawTrail(id);
    const v = state.vehicles.get(id);
    if (centerOnMap && state.useLeaflet && v?.lastLocation) {
      map.panTo([v.lastLocation.lat, v.lastLocation.lng]);
    }
  }

  function updateSimulatorButton() {
    btnToggleSim.textContent = state.simulatorRunning ? 'Stop Demo Fleet' : 'Start Demo Fleet';
  }

  function renderAll() {
    updateKPIs();
    renderVehicleList();
    renderMarkers();
    renderGeofences();
    renderDetailCard();
    renderAlerts();
    updateSimulatorButton();
  }

  async function setVehicleGpsEnabled(vehicleId, enabled) {
    const res = await apiFetch(
      `/api/vehicles/${encodeURIComponent(vehicleId)}/gps-control`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gpsEnabled: enabled }),
      }
    );
    if (res.ok) {
      const data = await res.json();
      const existing = state.vehicles.get(vehicleId) || {};
      state.vehicles.set(vehicleId, { ...existing, ...data.vehicle });
      renderAll();
    }
  }

  async function disconnectDriverPhoneById(vehicleId) {
    const res = await apiFetch(
      `/api/vehicles/${encodeURIComponent(vehicleId)}/disconnect-driver`,
      { method: 'POST' }
    );
    if (res.ok) {
      const data = await res.json();
      const existing = state.vehicles.get(vehicleId) || {};
      state.vehicles.set(vehicleId, { ...existing, ...data.vehicle });
      renderAll();
    }
  }

  async function removeVehicleById(vehicleId) {
    const res = await apiFetch(`/api/vehicles/${encodeURIComponent(vehicleId)}`, {
      method: 'DELETE',
    });
    if (res.ok) {
      state.vehicles.delete(vehicleId);
      if (state.selectedId === vehicleId) {
        state.selectedId = null;
      }
      renderAll();
    }
  }

  // Event Listeners
  vehicleListEl.addEventListener('click', async (e) => {
    const actionBtn = e.target.closest('[data-action]');
    if (actionBtn) {
      e.stopPropagation();
      const id = actionBtn.dataset.id;
      const v = state.vehicles.get(id);
      if (actionBtn.dataset.action === 'toggle-gps' && v) {
        await setVehicleGpsEnabled(id, v.gpsEnabled === false);
      } else if (actionBtn.dataset.action === 'disconnect-phone') {
        await disconnectDriverPhoneById(id);
      } else if (actionBtn.dataset.action === 'remove-veh') {
        await removeVehicleById(id);
      }
      return;
    }
    const card = e.target.closest('.vehicle-card');
    if (card) {
      selectVehicle(card.dataset.id, true);
    }
  });

  searchInput.addEventListener('input', () => {
    state.searchQuery = searchInput.value;
    renderVehicleList();
  });

  filterTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.tab');
    if (!btn) return;
    filterTabs.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    btn.classList.add('active');
    state.filterType = btn.dataset.type;
    renderVehicleList();
  });

  document.getElementById('btnCloseDetail').addEventListener('click', () => {
    state.selectedId = null;
    if (activeTrailLayer && map) {
      map.removeLayer(activeTrailLayer);
      activeTrailLayer = null;
    }
    renderVehicleList();
    renderDetailCard();
  });

  document.getElementById('btnCopyId').addEventListener('click', async () => {
    if (!state.selectedId) return;
    const v = state.vehicles.get(state.selectedId);
    const copyText = `Client: ${state.clientId || 'DEMO'} | Vehicle: ${state.selectedId} | OTP: ${
      v?.pairingCode || ''
    }`;
    try {
      await navigator.clipboard.writeText(copyText);
      document.getElementById('btnCopyId').textContent = 'Copied!';
      setTimeout(() => {
        document.getElementById('btnCopyId').textContent = 'Copy';
      }, 1400);
    } catch {
      // ignore clipboard restrictions
    }
  });

  document.getElementById('btnRotateVehOtp').addEventListener('click', async () => {
    if (!state.selectedId) return;
    const res = await apiFetch('/api/auth/driver-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ vehicleId: state.selectedId }),
    });
    if (res.ok) {
      const data = await res.json();
      const v = state.vehicles.get(state.selectedId);
      if (v) {
        v.pairingCode = data.otp;
        renderDetailCard();
      }
    }
  });

  document.getElementById('btnToggleGps').addEventListener('click', async () => {
    if (!state.selectedId) return;
    const v = state.vehicles.get(state.selectedId);
    if (!v) return;
    await setVehicleGpsEnabled(state.selectedId, v.gpsEnabled === false);
  });

  document.getElementById('btnDisconnectPhone').addEventListener('click', async () => {
    if (!state.selectedId) return;
    await disconnectDriverPhoneById(state.selectedId);
  });

  document.getElementById('btnToggleTrail').addEventListener('click', () => {
    state.showTrail = !state.showTrail;
    document.getElementById('btnToggleTrail').textContent = state.showTrail
      ? 'Hide Trail'
      : 'Show Trail';
    loadAndDrawTrail(state.selectedId);
  });

  document.getElementById('btnDeleteVehicle').addEventListener('click', async () => {
    if (!state.selectedId) return;
    await removeVehicleById(state.selectedId);
  });

  btnToggleSim.addEventListener('click', async () => {
    const endpoint = state.simulatorRunning ? '/api/simulator/stop' : '/api/simulator/start';
    const res = await apiFetch(endpoint, { method: 'POST' });
    if (!res.ok) return;
    const data = await res.json();
    state.simulatorRunning = Boolean(data.running);
    updateSimulatorButton();
    if (state.serverless) {
      await fetchSnapshot();
    }
  });

  // Modals
  function openModal(id) {
    document.getElementById(id).classList.remove('hidden');
  }
  function closeModal(id) {
    document.getElementById(id).classList.add('hidden');
  }

  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.close));
  });

  document.getElementById('btnAddVehicle').addEventListener('click', () => openModal('vehicleModal'));
  document.getElementById('btnAddGeofence').addEventListener('click', () => {
    if (map) {
      const center = map.getCenter();
      document.getElementById('gfLatInput').value = center.lat.toFixed(5);
      document.getElementById('gfLngInput').value = center.lng.toFixed(5);
    }
    openModal('geofenceModal');
  });

  document.getElementById('btnAccessModal').addEventListener('click', () => {
    document.getElementById('accessClientLabel').textContent = `${state.clientId || 'DEMO'} (${
      state.clientName || 'Workspace'
    })`;
    openModal('accessModal');
  });

  function toggleFullMapMode() {
    state.fullMap = !state.fullMap;
    syncLayoutUi();
  }

  btnFullMap.addEventListener('click', toggleFullMapMode);
  btnTopFullMap.addEventListener('click', toggleFullMapMode);

  btnToggleFleet.addEventListener('click', () => {
    state.showSidebar = !state.showSidebar;
    syncLayoutUi();
  });

  btnToggleAlerts.addEventListener('click', () => {
    state.showAlerts = !state.showAlerts;
    syncLayoutUi();
  });

  document.getElementById('btnCloseAlerts').addEventListener('click', () => {
    state.showAlerts = false;
    syncLayoutUi();
  });

  btnToggleGeofences.addEventListener('click', () => {
    state.showGeofences = !state.showGeofences;
    renderGeofences();
    syncLayoutUi();
  });

  document.getElementById('btnToggleMobileMenu').addEventListener('click', () => {
    topbarEl.classList.toggle('mobile-collapsed');
    if (map) setTimeout(() => map.invalidateSize(), 60);
  });

  if (window.innerWidth <= 900) {
    topbarEl.classList.add('mobile-collapsed');
  }
  syncLayoutUi();

  document.getElementById('btnGenDriverOtp').addEventListener('click', async () => {
    const res = await apiFetch('/api/auth/driver-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ vehicleId: 'ANY' }),
    });
    if (res.ok) {
      const data = await res.json();
      document.getElementById('generatedDriverOtp').textContent = data.otp;
    }
  });

  document.getElementById('btnGenOwnerOtp').addEventListener('click', async () => {
    const res = await apiFetch('/api/auth/owner-otp', { method: 'POST' });
    if (res.ok) {
      const data = await res.json();
      document.getElementById('generatedOwnerOtp').textContent = data.otp;
    }
  });

  document.getElementById('btnSignOut').addEventListener('click', () => {
    closeModal('accessModal');
    signOut();
  });

  document.getElementById('vehicleForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const payload = Object.fromEntries(new FormData(form).entries());
    const res = await apiFetch('/api/vehicles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      const data = await res.json();
      state.vehicles.set(data.vehicle.id, {
        ...data.vehicle,
        connectionStatus: 'never_seen',
      });
      form.reset();
      closeModal('vehicleModal');
      selectVehicle(data.vehicle.id, false);
      renderAll();
    }
  });

  document.getElementById('geofenceForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const payload = Object.fromEntries(new FormData(form).entries());
    const res = await apiFetch('/api/geofences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      const data = await res.json();
      state.geofences.push(data.geofence);
      form.reset();
      closeModal('geofenceModal');
      renderGeofences();
    }
  });

  // ---- Auth & Live Sync ----
  let activeEventSource = null;
  let pollInterval = null;

  function stopLiveSync() {
    if (activeEventSource) {
      activeEventSource.close();
      activeEventSource = null;
    }
    if (pollInterval) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
  }

  function saveAuthSession(token, client) {
    state.token = token;
    state.clientId = client.clientId;
    state.clientName = client.clientName;
    localStorage.setItem(
      AUTH_STORAGE_KEY,
      JSON.stringify({ token, clientId: client.clientId, clientName: client.clientName })
    );
    clientBadgeEl.textContent = client.clientId;
    authOverlayEl.classList.add('hidden');
  }

  function signOut() {
    stopLiveSync();
    state.token = null;
    state.clientId = null;
    state.clientName = null;
    state.vehicles.clear();
    state.geofences = [];
    state.alerts = [];
    state.selectedId = null;
    hasFittedInitialBounds = false;
    localStorage.removeItem(AUTH_STORAGE_KEY);
    clientBadgeEl.textContent = 'LOCKED';
    streamBadge.classList.remove('connected');
    streamText.textContent = 'Sign in required';
    renderAll();
    authOverlayEl.classList.remove('hidden');
  }

  async function apiFetch(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (state.token) {
      headers.Authorization = `Bearer ${state.token}`;
    }
    const res = await fetch(url, { ...options, headers });
    if (res.status === 401) {
      signOut();
    }
    return res;
  }

  function applySnapshot(data) {
    state.vehicles.clear();
    for (const v of data.vehicles || []) {
      state.vehicles.set(v.id, v);
    }
    state.geofences = data.geofences || [];
    state.alerts = data.alerts || [];
    state.simulatorRunning = Boolean(data.simulatorRunning);
    renderAll();
    if (state.selectedId) {
      loadAndDrawTrail(state.selectedId);
    }
  }

  async function fetchSnapshot() {
    if (!state.token) return;
    try {
      const res = await apiFetch('/api/snapshot');
      if (!res.ok) throw new Error('Snapshot failed');
      const data = await res.json();
      streamBadge.classList.add('connected');
      streamText.textContent = state.serverless ? 'Live (Cloud)' : 'Live';
      applySnapshot(data);
    } catch {
      streamBadge.classList.remove('connected');
      streamText.textContent = 'Reconnecting...';
    }
  }

  // Real-time SSE connection (local) or Snapshot polling (Vercel serverless)
  function connectStream() {
    stopLiveSync();
    if (!state.token) return;
    const es = new EventSource(`/api/tracking/stream?token=${encodeURIComponent(state.token)}`);
    activeEventSource = es;

    es.onopen = () => {
      streamBadge.classList.add('connected');
      streamText.textContent = 'Live';
    };

    es.onerror = () => {
      streamBadge.classList.remove('connected');
      streamText.textContent = 'Reconnecting...';
    };

    es.addEventListener('snapshot', (e) => {
      applySnapshot(JSON.parse(e.data));
    });

    es.addEventListener('location', (e) => {
      const data = JSON.parse(e.data);
      if (data.vehicle) {
        state.vehicles.set(data.vehicle.id, data.vehicle);
        updateKPIs();
        renderVehicleList();
        renderMarkers();
        if (state.selectedId === data.vehicle.id) {
          renderDetailCard();
          loadAndDrawTrail(data.vehicle.id);
        }
      }
    });

    es.addEventListener('vehicles', (e) => {
      const data = JSON.parse(e.data);
      state.vehicles.clear();
      for (const v of data.vehicles || []) {
        state.vehicles.set(v.id, v);
      }
      renderAll();
    });

    es.addEventListener('geofences', (e) => {
      const data = JSON.parse(e.data);
      state.geofences = data.geofences || [];
      renderGeofences();
    });

    es.addEventListener('alert', (e) => {
      const alert = JSON.parse(e.data);
      state.alerts.unshift(alert);
      if (state.alerts.length > 50) state.alerts.length = 50;
      renderAlerts();
    });

    es.addEventListener('simulator', (e) => {
      const data = JSON.parse(e.data);
      state.simulatorRunning = Boolean(data.running);
      updateSimulatorButton();
    });
  }

  async function startLiveSync() {
    stopLiveSync();
    if (!state.token) return;
    try {
      const res = await fetch('/api/health');
      if (res.ok) {
        const health = await res.json();
        state.serverless = Boolean(health.serverless);
      }
    } catch {
      state.serverless = false;
    }

    if (state.serverless) {
      await fetchSnapshot();
      pollInterval = setInterval(fetchSnapshot, 2500);
    } else {
      connectStream();
    }
  }

  // Auth Overlay Events
  const authTabs = document.getElementById('authTabs');
  const loginForm = document.getElementById('loginForm');
  const registerForm = document.getElementById('registerForm');
  const loginError = document.getElementById('loginError');
  const registerError = document.getElementById('registerError');
  const registerSuccess = document.getElementById('registerSuccess');

  authTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.tab');
    if (!btn) return;
    authTabs.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    btn.classList.add('active');
    const mode = btn.dataset.mode;
    loginForm.classList.toggle('hidden', mode !== 'login');
    registerForm.classList.toggle('hidden', mode !== 'register');
    loginError.classList.add('hidden');
    registerError.classList.add('hidden');
    registerSuccess.classList.add('hidden');
  });

  async function loginWithCredentials(clientId, secret) {
    loginError.classList.add('hidden');
    const isOtp = /^\d{6}$/.test(secret.trim());
    const payload = isOtp
      ? { clientId, otp: secret.trim(), password: secret }
      : { clientId, password: secret };
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      loginError.textContent = data.error || 'Invalid credentials';
      loginError.classList.remove('hidden');
      return false;
    }
    saveAuthSession(data.token, data.client);
    await startLiveSync();
    return true;
  }

  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const formData = new FormData(loginForm);
    await loginWithCredentials(formData.get('clientId'), formData.get('secret'));
  });

  document.getElementById('btnDemoLogin').addEventListener('click', async () => {
    await loginWithCredentials('DEMO', 'demo123');
  });

  registerForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    registerError.classList.add('hidden');
    registerSuccess.classList.add('hidden');
    const payload = Object.fromEntries(new FormData(registerForm).entries());
    const res = await fetch('/api/auth/register-client', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      registerError.textContent = data.error || 'Could not create client workspace';
      registerError.classList.remove('hidden');
      return;
    }
    registerForm.reset();
    if (data.pendingApproval || !data.token) {
      registerSuccess.textContent =
        data.message ||
        'Account created in Suspended mode. Ask ATB Admin to allow access before signing in.';
      registerSuccess.classList.remove('hidden');
      document.getElementById('loginClientId').value = data.client?.clientId || '';
      return;
    }
    saveAuthSession(data.token, data.client);
    await startLiveSync();
  });

  async function restoreSession() {
    try {
      const saved = JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) || 'null');
      if (saved && saved.token) {
        state.token = saved.token;
        const res = await fetch('/api/auth/me', {
          headers: { Authorization: `Bearer ${saved.token}` },
        });
        if (res.ok) {
          const me = await res.json();
          saveAuthSession(saved.token, me);
          await startLiveSync();
          return;
        }
      }
    } catch {
      // ignore invalid saved session
    }
    signOut();
  }

  // Refresh relative timestamps every 15s
  setInterval(() => {
    if (state.token) {
      renderVehicleList();
      renderDetailCard();
    }
  }, 15000);

  restoreSession();
})();
