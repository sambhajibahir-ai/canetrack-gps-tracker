(() => {
  'use strict';

  const ADMIN_TOKEN_KEY = 'canetrack_admin_token_v1';
  const OWNER_AUTH_KEY = 'canetrack_owner_auth_v1';

  const EYE_OPEN_SVG =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF_SVG =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';

  const state = {
    token: null,
    clients: [],
    selectedClientId: null,
    selectedVehicles: [],
    searchQuery: '',
    lastOwnerOtp: null,
    lastDriverOtp: null,
    credsRevealed: false,
    revealedCreds: null,
    exportedData: null,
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

  function bindInputEyeToggles(root = document) {
    root.querySelectorAll('[data-toggle-input]').forEach((btn) => {
      if (btn.dataset.bound === '1') return;
      btn.dataset.bound = '1';
      btn.addEventListener('click', () => {
        const input = document.getElementById(btn.dataset.toggleInput);
        if (!input) return;
        const showing = input.type === 'text';
        input.type = showing ? 'password' : 'text';
        btn.innerHTML = showing ? EYE_OPEN_SVG : EYE_OFF_SVG;
      });
    });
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
    state.credsRevealed = false;
    state.revealedCreds = null;
    state.exportedData = null;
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

  async function fetchClientCredentials(clientId) {
    const res = await adminFetch(`/api/admin/clients/${encodeURIComponent(clientId)}/credentials`);
    if (!res.ok) return null;
    const data = await res.json();
    state.revealedCreds = data.credentials;
    return data.credentials;
  }

  async function fetchClientExport(clientId) {
    const res = await adminFetch(`/api/admin/clients/${encodeURIComponent(clientId)}/export`);
    if (!res.ok) return null;
    const data = await res.json();
    state.exportedData = data;
    return data;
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
              <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
                <button class="inline-eye-btn" data-act="reveal-creds" data-cid="${escapeHtml(
          c.clientId
        )}" type="button" title="View Credentials &amp; Retrieve Data">
                  ${EYE_OPEN_SVG}
                </button>
                <button class="btn btn-small btn-primary" data-act="inspect" data-cid="${escapeHtml(
          c.clientId
        )}" type="button">Manage</button>
                <button class="btn btn-small ${toggleClass}" data-act="toggle-active" data-cid="${escapeHtml(
          c.clientId
        )}" type="button">${toggleLabel}</button>
                <button class="btn btn-small btn-danger" data-act="delete" data-cid="${escapeHtml(
          c.clientId
        )}" type="button" ${deleteDisabled}>Delete</button>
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
        '<div class="empty-state">Select a client or click the eye icon on the left to view credentials, OTPs, suspension status, vehicles, and retrieve client data.</div>';
      return;
    }

    inspectorTitle.textContent = `${client.clientId} — ${client.clientName}`;
    btnOpenAsOwner.classList.remove('hidden');

    const creds = state.revealedCreds;
    const revealedPwdText = state.credsRevealed
      ? creds?.password
        ? creds.password
        : 'Not recoverable (reset password below)'
      : '••••••••••••';

    const activeDriverOtpsText =
      state.credsRevealed && creds?.driverOtps?.length
        ? creds.driverOtps.map((o) => `${o.code} (${o.vehicleId})`).join(', ')
        : state.credsRevealed
          ? 'None active (use vehicle OTP or Generate)'
          : '••••••';

    const activeOwnerOtpsText =
      state.credsRevealed && creds?.ownerOtps?.length
        ? creds.ownerOtps.map((o) => o.code).join(', ')
        : state.credsRevealed
          ? 'None active'
          : '••••••';

    const vehiclesHtml =
      state.selectedVehicles.length === 0
        ? '<p class="hint">No vehicles registered for this client yet.</p>'
        : state.selectedVehicles
            .map((v) => {
              const gpsOn = v.gpsEnabled !== false;
              const connected = Boolean(v.driverConnected);
              const otpDisplay = state.credsRevealed ? v.pairingCode || '------' : '••••••';
              return `
                <div class="veh-row">
                  <div>
                    <strong>${escapeHtml(v.id)}</strong> — ${escapeHtml(v.name)}
                    <div class="muted">${escapeHtml(v.type)} • ${
                connected ? '🔒 Phone Connected' : '📱 Unpaired'
              } • OTP: <code>${escapeHtml(otpDisplay)}</code></div>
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

    const exportBlock = state.exportedData
      ? `<pre class="data-preview">${escapeHtml(JSON.stringify(state.exportedData, null, 2))}</pre>`
      : '<p class="hint">Click <strong>Retrieve Data</strong> to inspect or <strong>Download JSON</strong> to save this client\'s vehicles, GPS history, geofences, and alerts.</p>';

    inspectorBody.innerHTML = `
      <div class="section-box">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
          <h3>Stored Client Credentials</h3>
          <div style="display:flex;gap:6px;">
            <button class="inline-eye-btn" id="btnToggleRevealCreds" type="button">
              ${state.credsRevealed ? EYE_OFF_SVG : EYE_OPEN_SVG}
              <span>${state.credsRevealed ? 'Hide Credentials' : 'Show Credentials'}</span>
            </button>
            <button class="btn btn-small btn-secondary" id="btnCopyClientCreds" type="button">
              Copy
            </button>
          </div>
        </div>
        <div class="veh-row">
          <div>
            <div class="muted">Client Code</div>
            <strong><code>${escapeHtml(client.clientId)}</code></strong>
          </div>
          <div>
            <div class="muted">Owner Password</div>
            <strong id="revealedPwdValue"><code>${escapeHtml(revealedPwdText)}</code></strong>
          </div>
        </div>
        <div class="veh-row">
          <div>
            <div class="muted">Active Driver OTPs</div>
            <code>${escapeHtml(activeDriverOtpsText)}</code>
          </div>
          <div>
            <div class="muted">Active Owner OTPs</div>
            <code>${escapeHtml(activeOwnerOtpsText)}</code>
          </div>
        </div>
      </div>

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
            <div class="pwd-wrap">
              <input type="password" id="resetClientPwdInput" name="password" minlength="4" autocomplete="new-password" placeholder="New password..." />
              <button class="eye-btn" type="button" data-toggle-input="resetClientPwdInput" title="Show/Hide password" aria-label="Show/Hide password">
                ${EYE_OPEN_SVG}
              </button>
            </div>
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

      <div class="section-box">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
          <h3>Retrieve Client Fleet Data</h3>
          <div style="display:flex;gap:6px;">
            <button class="btn btn-small btn-secondary" id="btnPreviewClientData" type="button">Retrieve Data</button>
            <button class="btn btn-small btn-primary" id="btnDownloadClientData" type="button">Download JSON</button>
          </div>
        </div>
        ${exportBlock}
      </div>
    `;

    bindInputEyeToggles(inspectorBody);

    document.getElementById('btnToggleRevealCreds').addEventListener('click', async () => {
      if (state.credsRevealed) {
        state.credsRevealed = false;
        renderInspector();
        return;
      }
      await fetchClientCredentials(client.clientId);
      state.credsRevealed = true;
      renderInspector();
    });

    document.getElementById('btnCopyClientCreds').addEventListener('click', async () => {
      const credsNow = state.revealedCreds || (await fetchClientCredentials(client.clientId));
      if (!credsNow) return;
      const text = `Client Code: ${credsNow.clientId} | Password: ${
        credsNow.password || 'N/A'
      }`;
      try {
        await navigator.clipboard.writeText(text);
        document.getElementById('btnCopyClientCreds').textContent = 'Copied!';
        setTimeout(() => {
          const b = document.getElementById('btnCopyClientCreds');
          if (b) b.textContent = 'Copy';
        }, 1400);
      } catch {
        // ignore clipboard restriction
      }
    });

    document.getElementById('btnPreviewClientData').addEventListener('click', async () => {
      await fetchClientExport(client.clientId);
      renderInspector();
    });

    document.getElementById('btnDownloadClientData').addEventListener('click', async () => {
      const data = state.exportedData || (await fetchClientExport(client.clientId));
      if (!data) return;
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${client.clientId.toLowerCase()}-fleet-data.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      renderInspector();
    });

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
        if (state.credsRevealed) {
          await fetchClientCredentials(client.clientId);
        }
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
        if (state.credsRevealed) {
          await fetchClientCredentials(client.clientId);
          renderInspector();
        }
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
        if (state.credsRevealed) {
          await fetchClientCredentials(client.clientId);
          renderInspector();
        }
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
      state.credsRevealed = false;
      state.revealedCreds = null;
      state.exportedData = null;
      renderClientTable();
      await loadClientVehicles(cid);
    } else if (btn.dataset.act === 'reveal-creds') {
      state.selectedClientId = cid;
      state.lastOwnerOtp = null;
      state.lastDriverOtp = null;
      state.credsRevealed = true;
      state.exportedData = null;
      renderClientTable();
      await fetchClientCredentials(cid);
      await fetchClientExport(cid);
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
    state.credsRevealed = false;
    state.revealedCreds = null;
    state.exportedData = null;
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
    bindInputEyeToggles(document);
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
