(() => {
  'use strict';

  const ADMIN_TOKEN_KEY = 'canetrack_admin_token_v1';
  const OWNER_AUTH_KEY = 'canetrack_owner_auth_v1';

  const state = {
    token: null,
    clients: [],
    selectedClientId: null,
    selectedVehicles: [],
    searchQuery: '',
    lastOwnerOtp: null,
    lastDriverOtp: null,
  };

  const authOverlay = document.getElementById('adminAuthOverlay');
  const loginForm = document.getElementById('adminLoginForm');
  const loginError = document.getElementById('adminLoginError');
  const clientTableBody = document.getElementById('clientTableBody');
  const clientSearch = document.getElementById('clientSearch');
  const inspectorBody = document.getElementById('inspectorBody');
  const inspectorTitle = document.getElementById('inspectorTitle');
  const btnOpenAsOwner = document.getElementById('btnOpenAsOwner');

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function adminFetch(url, options = {}) {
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

  function signOut() {
    state.token = null;
    state.clients = [];
    state.selectedClientId = null;
    state.selectedVehicles = [];
    localStorage.removeItem(ADMIN_TOKEN_KEY);
    authOverlay.classList.remove('hidden');
  }

  async function loadOverview() {
    const res = await adminFetch('/api/admin/overview');
    if (!res.ok) return;
    const data = await res.json();
    state.clients = data.clients || [];

    document.getElementById('kpiClients').textContent = state.clients.length;
    document.getElementById('kpiActive').textContent = state.clients.filter((c) => c.active).length;
    document.getElementById('kpiSuspended').textContent = state.clients.filter((c) => !c.active).length;
    document.getElementById('kpiVehicles').textContent = state.clients.reduce(
      (sum, c) => sum + (c.vehiclesCount || 0),
      0
    );
    document.getElementById('kpiOnline').textContent = state.clients.reduce(
      (sum, c) => sum + (c.onlineCount || 0),
      0
    );
    document.getElementById('kpiStorage').textContent = data.persistence || '--';

    renderClientTable();
    if (state.selectedClientId) {
      const stillExists = state.clients.some((c) => c.clientId === state.selectedClientId);
      if (stillExists) {
        await loadClientVehicles(state.selectedClientId);
      } else {
        state.selectedClientId = null;
        renderInspector();
      }
    }
  }

  async function loadClientVehicles(clientId) {
    const res = await adminFetch(`/api/admin/clients/${encodeURIComponent(clientId)}/vehicles`);
    if (res.ok) {
      const data = await res.json();
      state.selectedVehicles = data.vehicles || [];
      renderInspector();
    }
  }

  function renderClientTable() {
    const q = state.searchQuery.trim().toLowerCase();
    const list = state.clients.filter((c) => {
      if (!q) return true;
      return (
        c.clientId.toLowerCase().includes(q) ||
        (c.clientName || '').toLowerCase().includes(q) ||
        (c.contactPhone || '').toLowerCase().includes(q)
      );
    });

    if (list.length === 0) {
      clientTableBody.innerHTML =
        '<tr><td colspan="5" class="muted">No matching clients found.</td></tr>';
      return;
    }

    clientTableBody.innerHTML = list
      .map((c) => {
        const selectedClass = c.clientId === state.selectedClientId ? 'selected' : '';
        const statusPill = c.active
          ? '<span class="pill-active">Active</span>'
          : '<span class="pill-suspended">Suspended / Pending</span>';
        const toggleLabel = c.active ? 'Suspend' : 'Allow / Activate';
        const toggleClass = c.active ? 'btn-secondary' : 'btn-primary';
        const deleteDisabled = c.clientId === 'DEMO' ? 'disabled' : '';
        return `
          <tr class="${selectedClass}" data-cid="${escapeHtml(c.clientId)}">
            <td><strong>${escapeHtml(c.clientId)}</strong></td>
            <td>
              <div>${escapeHtml(c.clientName)}</div>
              <div class="muted">${escapeHtml(c.contactPhone || 'No phone')}</div>
            </td>
            <td>${statusPill}</td>
            <td>${c.onlineCount || 0} / ${c.vehiclesCount || 0}</td>
            <td>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button class="btn btn-small btn-primary" data-act="inspect" data-cid="${escapeHtml(c.clientId)}" type="button">Manage</button>
                <button class="btn btn-small ${toggleClass}" data-act="toggle-active" data-cid="${escapeHtml(c.clientId)}" type="button">${toggleLabel}</button>
                <button class="btn btn-small btn-danger" data-act="delete" data-cid="${escapeHtml(c.clientId)}" type="button" ${deleteDisabled}>Delete</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join('');
  }

  function renderInspector() {
    const client = state.clients.find((c) => c.clientId === state.selectedClientId);
    if (!client) {
      inspectorTitle.textContent = 'Client Credentials & Fleet Control';
      btnOpenAsOwner.classList.add('hidden');
      inspectorBody.innerHTML =
        '<div class="empty-state">Select a client on the left to manage password, OTPs, suspension status, and vehicles.</div>';
      return;
    }

    inspectorTitle.textContent = `${client.clientId} — ${client.clientName}`;
    btnOpenAsOwner.classList.remove('hidden');

    const vehiclesHtml =
      state.selectedVehicles.length === 0
        ? '<p class="hint">No vehicles registered for this client yet.</p>'
        : state.selectedVehicles
            .map((v) => {
              const gpsOn = v.gpsEnabled !== false;
              const connected = Boolean(v.driverConnected);
              return `
                <div class="veh-row">
                  <div>
                    <strong>${escapeHtml(v.id)}</strong> — ${escapeHtml(v.name)}
                    <div class="muted">${escapeHtml(v.type)} • ${
                connected ? '🔒 Phone Connected' : '📱 Unpaired'
              } • OTP: <code>${escapeHtml(v.pairingCode || '------')}</code></div>
                  </div>
                  <div style="display:flex;gap:6px;flex-shrink:0;flex-wrap:wrap;">
                    <button class="btn btn-small ${gpsOn ? 'btn-danger' : 'btn-primary'}" data-vact="gps" data-vid="${escapeHtml(v.id)}" data-next="${!gpsOn}" type="button">
                      ${gpsOn ? 'Stop GPS' : 'Start GPS'}
                    </button>
                    ${
                      connected
                        ? `<button class="btn btn-small btn-secondary" data-vact="disconnect" data-vid="${escapeHtml(v.id)}" type="button">Disconnect</button>`
                        : ''
                    }
                    <button class="btn btn-small btn-secondary" data-vact="remove" data-vid="${escapeHtml(v.id)}" type="button">
                      Remove
                    </button>
                  </div>
                </div>
              `;
            })
            .join('');

    inspectorBody.innerHTML = `
      <form id="editClientForm" class="section-box">
        <h3>Client Profile &amp; Password Reset</h3>
        <div class="form-row">
          <label>
            Owner / Farm Name
            <input type="text" name="clientName" value="${escapeHtml(client.clientName)}" required />
          </label>
          <label>
            Contact Phone
            <input type="tel" name="contactPhone" value="${escapeHtml(client.contactPhone || '')}" />
          </label>
        </div>
        <div class="form-row">
          <label>
            Reset Owner Password (leave blank to keep current)
            <input type="password" name="password" minlength="4" autocomplete="new-password" placeholder="New password..." />
          </label>
          <label>
            Account Status
            <select name="active">
              <option value="true" ${client.active ? 'selected' : ''}>Active</option>
              <option value="false" ${!client.active ? 'selected' : ''}>Suspended</option>
            </select>
          </label>
        </div>
        <label>
          Notes
          <input type="text" name="notes" value="${escapeHtml(client.notes || '')}" />
        </label>
        <button class="btn btn-small btn-primary" type="submit">Save Client Changes</button>
      </form>

      <div class="section-box">
        <h3>Generate Support / Onboarding OTP Codes</h3>
        <div class="otp-box">
          <div>
            <strong>Owner Login OTP (15 min)</strong>
            <div class="otp-code" id="adminOwnerOtp">${escapeHtml(state.lastOwnerOtp || '------')}</div>
          </div>
          <button class="btn btn-small btn-secondary" id="btnAdminOwnerOtp" type="button">Generate Owner OTP</button>
        </div>
        <div class="otp-box">
          <div>
            <strong>Driver Fleet OTP (24h)</strong>
            <div class="otp-code" id="adminDriverOtp">${escapeHtml(state.lastDriverOtp || '------')}</div>
          </div>
          <button class="btn btn-small btn-primary" id="btnAdminDriverOtp" type="button">Generate Driver OTP</button>
        </div>
      </div>

      <div class="section-box">
        <h3>Client Vehicles (${state.selectedVehicles.length})</h3>
        <form id="adminAddVehicleForm" class="form-row">
          <input type="text" name="id" required placeholder="Vehicle ID (e.g. CUTTER-01)" />
          <input type="text" name="name" required placeholder="Vehicle Name" />
          <select name="type">
            <option value="cutter">Cutter Machine</option>
            <option value="tractor">Tractor</option>
            <option value="truck">Sugarcane Truck</option>
            <option value="support">Support</option>
          </select>
          <button class="btn btn-small btn-primary" type="submit">+ Add Vehicle</button>
        </form>
        <div style="display:flex;flex-direction:column;gap:8px;">
          ${vehiclesHtml}
        </div>
      </div>
    `;

    document.getElementById('editClientForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const payload = {
        clientName: fd.get('clientName'),
        contactPhone: fd.get('contactPhone'),
        notes: fd.get('notes'),
        active: fd.get('active') === 'true',
      };
      const pwd = String(fd.get('password') || '');
      if (pwd) payload.password = pwd;
      const res = await adminFetch(`/api/admin/clients/${encodeURIComponent(client.clientId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        await loadOverview();
      }
    });

    document.getElementById('btnAdminOwnerOtp').addEventListener('click', async () => {
      const res = await adminFetch(
        `/api/admin/clients/${encodeURIComponent(client.clientId)}/owner-otp`,
        { method: 'POST' }
      );
      if (res.ok) {
        const data = await res.json();
        state.lastOwnerOtp = data.otp;
        document.getElementById('adminOwnerOtp').textContent = data.otp;
      }
    });

    document.getElementById('btnAdminDriverOtp').addEventListener('click', async () => {
      const res = await adminFetch(
        `/api/admin/clients/${encodeURIComponent(client.clientId)}/driver-otp`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ vehicleId: 'ANY' }),
        }
      );
      if (res.ok) {
        const data = await res.json();
        state.lastDriverOtp = data.otp;
        document.getElementById('adminDriverOtp').textContent = data.otp;
      }
    });

    document.getElementById('adminAddVehicleForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const payload = Object.fromEntries(new FormData(e.target).entries());
      const res = await adminFetch(
        `/api/admin/clients/${encodeURIComponent(client.clientId)}/vehicles`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      );
      if (res.ok) {
        e.target.reset();
        await loadOverview();
      }
    });

    inspectorBody.querySelectorAll('[data-vact]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const vid = btn.dataset.vid;
        if (btn.dataset.vact === 'gps') {
          await adminFetch(
            `/api/admin/clients/${encodeURIComponent(client.clientId)}/vehicles/${encodeURIComponent(
              vid
            )}/gps-control`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ gpsEnabled: btn.dataset.next === 'true' }),
            }
          );
          await loadClientVehicles(client.clientId);
        } else if (btn.dataset.vact === 'disconnect') {
          await adminFetch(
            `/api/admin/clients/${encodeURIComponent(client.clientId)}/vehicles/${encodeURIComponent(
              vid
            )}/disconnect-driver`,
            { method: 'POST' }
          );
          await loadClientVehicles(client.clientId);
        } else if (btn.dataset.vact === 'remove') {
          await adminFetch(
            `/api/admin/clients/${encodeURIComponent(client.clientId)}/vehicles/${encodeURIComponent(
              vid
            )}`,
            { method: 'DELETE' }
          );
          await loadOverview();
        }
      });
    });
  }

  // Table Actions
  clientTableBody.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const cid = btn.dataset.cid;
    const client = state.clients.find((c) => c.clientId === cid);
    if (!client) return;

    if (btn.dataset.act === 'inspect') {
      state.selectedClientId = cid;
      state.lastOwnerOtp = null;
      state.lastDriverOtp = null;
      renderClientTable();
      await loadClientVehicles(cid);
    } else if (btn.dataset.act === 'toggle-active') {
      await adminFetch(`/api/admin/clients/${encodeURIComponent(cid)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: !client.active }),
      });
      await loadOverview();
    } else if (btn.dataset.act === 'delete') {
      await adminFetch(`/api/admin/clients/${encodeURIComponent(cid)}`, {
        method: 'DELETE',
      });
      if (state.selectedClientId === cid) {
        state.selectedClientId = null;
      }
      await loadOverview();
    }
  });

  clientSearch.addEventListener('input', () => {
    state.searchQuery = clientSearch.value;
    renderClientTable();
  });

  btnOpenAsOwner.addEventListener('click', async () => {
    if (!state.selectedClientId) return;
    const res = await adminFetch(
      `/api/admin/clients/${encodeURIComponent(state.selectedClientId)}/impersonate`,
      { method: 'POST' }
    );
    if (res.ok) {
      const data = await res.json();
      localStorage.setItem(
        OWNER_AUTH_KEY,
        JSON.stringify({
          token: data.token,
          clientId: data.client.clientId,
          clientName: data.client.clientName,
        })
      );
      window.open('/', '_blank', 'noopener');
    }
  });

  // Modals
  document.getElementById('btnNewClient').addEventListener('click', () => {
    document.getElementById('createClientError').classList.add('hidden');
    document.getElementById('createClientModal').classList.remove('hidden');
  });

  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById(btn.dataset.close).classList.add('hidden');
    });
  });

  document.getElementById('createClientForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('createClientError');
    errEl.classList.add('hidden');
    const payload = Object.fromEntries(new FormData(e.target).entries());
    const res = await adminFetch('/api/admin/clients', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      errEl.textContent = data.error || 'Could not create client';
      errEl.classList.remove('hidden');
      return;
    }
    e.target.reset();
    document.getElementById('createClientModal').classList.add('hidden');
    state.selectedClientId = data.client.clientId;
    await loadOverview();
  });

  document.getElementById('btnRefresh').addEventListener('click', loadOverview);
  document.getElementById('btnAdminLogout').addEventListener('click', signOut);

  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    loginError.classList.add('hidden');
    const password = document.getElementById('adminPasswordInput').value;
    const res = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    const data = await res.json();
    if (!res.ok) {
      loginError.textContent = data.error || 'Invalid Admin Password';
      loginError.classList.remove('hidden');
      return;
    }
    state.token = data.token;
    localStorage.setItem(ADMIN_TOKEN_KEY, data.token);
    document.getElementById('adminPasswordInput').value = '';
    authOverlay.classList.add('hidden');
    await loadOverview();
  });

  async function init() {
    const savedToken = localStorage.getItem(ADMIN_TOKEN_KEY);
    if (savedToken) {
      state.token = savedToken;
      const res = await fetch('/api/admin/overview', {
        headers: { Authorization: `Bearer ${savedToken}` },
      });
      if (res.ok) {
        authOverlay.classList.add('hidden');
        await loadOverview();
        return;
      }
    }
    signOut();
  }

  init();
})();
