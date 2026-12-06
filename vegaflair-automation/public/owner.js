(() => {
  const $ = (id) => document.getElementById(id);

  const ORDER_STAGES = [
    'pending',
    'confirmed',
    'measurements_required',
    'design_preparation',
    'in_production',
    'ready_for_fitting',
    'alterations',
    'ready_for_pickup',
    'completed',
    'cancelled',
  ];

  const NINE_SECTIONS = [
    'Clients',
    'Measurements',
    'Orders',
    'Leads',
    'Fittings',
    'Client Preferences',
    'Appointments',
    'Communication',
    'Dashboard',
  ];

  let allClientsCache = [];

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showAlert(msg, type = 'info') {
    const el = $('ownerAlert');
    el.className = `alert alert-${type}`;
    el.textContent = msg;
    el.classList.remove('hidden');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function clearAlert() {
    $('ownerAlert').classList.add('hidden');
  }

  function openModal(html) {
    $('ownerModalContent').innerHTML = html;
    $('ownerModalBackdrop').classList.remove('hidden');
  }

  function closeModal() {
    $('ownerModalBackdrop').classList.add('hidden');
    $('ownerModalContent').innerHTML = '';
  }

  $('ownerModalBackdrop').addEventListener('click', (e) => {
    if (e.target === $('ownerModalBackdrop')) closeModal();
  });

  async function api(url, options = {}) {
    const isFormData = options.body instanceof FormData;
    const res = await fetch(url, {
      credentials: 'same-origin',
      headers: isFormData
        ? { ...(options.headers || {}) }
        : { 'content-type': 'application/json', ...(options.headers || {}) },
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  function showHome() {
    clearAlert();
    $('workspaceView').classList.add('hidden');
    $('ownerHomeView').classList.remove('hidden');
    loadOwnerHome();
  }

  function openWorkspace(badgeLabel, renderFn) {
    clearAlert();
    $('ownerHomeView').classList.add('hidden');
    $('workspaceView').classList.remove('hidden');
    $('workspaceBadge').textContent = badgeLabel;
    $('workspaceBody').innerHTML = '<div class="card"><p class="muted">Loading...</p></div>';
    renderFn();
  }

  $('backToHomeBtn').addEventListener('click', showHome);
  $('ownerHomeLogo').addEventListener('click', (e) => {
    e.preventDefault();
    if (!$('ownerAuthView').classList.contains('hidden')) return;
    showHome();
  });

  // Owner Sign In & Sign Out
  $('ownerLoginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAlert();
    const passcode = $('ownerPasscode').value;
    const res = await api('/api/owner/auth/signin', {
      method: 'POST',
      body: JSON.stringify({ passcode }),
    });
    if (!res.ok) {
      showAlert(res.data.error || 'Owner authentication failed.', 'danger');
      return;
    }
    await loadOwnerHome();
  });

  $('ownerSignOutBtn').addEventListener('click', async () => {
    await api('/api/owner/auth/signout', { method: 'POST' });
    $('ownerHomeView').classList.add('hidden');
    $('workspaceView').classList.add('hidden');
    $('ownerSignOutBtn').classList.add('hidden');
    $('ownerAuthView').classList.remove('hidden');
    showAlert('Signed out of Owner Atelier.', 'info');
  });

  async function loadOwnerHome() {
    const res = await api('/api/owner/me');
    if (!res.ok) {
      $('ownerAuthView').classList.remove('hidden');
      $('ownerHomeView').classList.add('hidden');
      $('ownerSignOutBtn').classList.add('hidden');
      return;
    }

    $('ownerAuthView').classList.add('hidden');
    $('ownerSignOutBtn').classList.remove('hidden');
    if ($('workspaceView').classList.contains('hidden')) {
      $('ownerHomeView').classList.remove('hidden');
    }

    const c = res.data.attentionCounters || {};
    $('badgeClientsAttention').innerHTML =
      c.clientsNeedingReview > 0
        ? `<span class="badge badge-warn">${c.clientsNeedingReview} profile review</span>`
        : `<span class="badge badge-neutral">All profiles clear</span>`;

    const ordAlerts = [];
    if (c.whatsappOrdersAwaitingAcceptance > 0) {
      ordAlerts.push(`<span class="badge badge-whatsapp">${c.whatsappOrdersAwaitingAcceptance} WhatsApp to accept</span>`);
    }
    if (c.unresolvedShopifyOrders > 0) {
      ordAlerts.push(`<span class="badge badge-warn">${c.unresolvedShopifyOrders} Shopify match</span>`);
    }
    $('badgeOrdersAttention').innerHTML =
      ordAlerts.length > 0 ? ordAlerts.join('') : `<span class="badge badge-neutral">All orders synced</span>`;

    $('badgeDocsAttention').innerHTML =
      c.documentsAwaitingReview > 0
        ? `<span class="badge badge-accent">${c.documentsAwaitingReview} awaiting approval</span>`
        : `<span class="badge badge-neutral">No pending sheets</span>`;

    // Preload client list cache for dropdowns
    const cli = await api('/api/owner/clients');
    if (cli.ok) allClientsCache = cli.data.clients || [];
  }

  // =========================================================================
  // ACTION 01 — FIND CLIENT & CONTEXTUAL DOSSIER
  // =========================================================================
  $('btnFindClient').addEventListener('click', () => openWorkspace('Find Client', renderFindClient));

  async function renderFindClient(initialQuery = '') {
    $('workspaceBody').innerHTML = `
      <div class="card stack">
        <div>
          <p class="eyebrow">Action 01</p>
          <h1>Find Client</h1>
          <p class="muted">Search by full name, Client ID (e.g. VGF-C-00001), or WhatsApp number.</p>
        </div>
        <div class="row">
          <input id="ownerClientSearch" class="input" style="flex:1;" type="search" value="${esc(initialQuery)}" placeholder="Search Amara, VGF-C-00002, 0803..." />
          <button type="button" id="importClientBtn" class="btn btn-outline">+ Import Legacy Client</button>
        </div>
        <div id="clientResultsList" class="stack"></div>
      </div>`;

    const loadList = async (q) => {
      const res = await api(`/api/owner/clients?q=${encodeURIComponent(q)}`);
      if (!res.ok) return;
      const list = res.data.clients || [];
      allClientsCache = list;
      const container = $('clientResultsList');
      if (list.length === 0) {
        container.innerHTML = `<div class="list-item muted">No clients match "${esc(q)}".</div>`;
        return;
      }
      container.innerHTML = list
        .map(
          (c) => `
          <button type="button" class="list-item list-item-clickable row-between open-client-btn" data-id="${c.id}" style="width:100%;text-align:left;">
            <div>
              <strong>${esc(c.full_name)}</strong>
              <span class="mono muted" style="margin-left:0.4rem;">${c.client_code}</span>
              <div class="muted" style="font-size:0.8rem;">
                ${c.whatsapp_phone_e164 || 'No phone on file'} · ${c.order_count || 0} order(s) · ${c.measurement_count || 0} measurement(s)
              </div>
              ${c.review_reason ? `<div style="font-size:0.78rem;color:var(--warn);margin-top:0.2rem;">⚠ ${esc(c.review_reason)}</div>` : ''}
            </div>
            <span class="badge ${c.account_state === 'active' ? 'badge-success' : c.account_state === 'review_required' ? 'badge-danger' : 'badge-warn'}">${c.account_state}</span>
          </button>`
        )
        .join('');

      document.querySelectorAll('.open-client-btn').forEach((btn) => {
        btn.addEventListener('click', () => renderClientDossier(btn.getAttribute('data-id')));
      });
    };

    $('ownerClientSearch').addEventListener('input', (e) => loadList(e.target.value));
    $('importClientBtn').addEventListener('click', openImportClientModal);
    await loadList(initialQuery);
  }

  function openImportClientModal() {
    openModal(`
      <form id="importClientForm" class="stack">
        <div class="row-between">
          <h2>Import Existing Atelier Client</h2>
          <button type="button" class="btn btn-ghost" id="closeImpBtn">Close</button>
        </div>
        <p class="muted">Creates an unclaimed historical VEGAFLAIR record with duplicate protection.</p>
        <div class="field"><label>Full Name *</label><input id="impName" class="input" required /></div>
        <div class="field"><label>WhatsApp Number (Optional)</label><input id="impPhone" class="input" placeholder="0803..." /></div>
        <div class="field"><label>Email (Optional)</label><input id="impEmail" class="input" type="email" /></div>
        <div class="field"><label>Location</label><input id="impLoc" class="input" placeholder="Lagos" /></div>
        <button type="submit" class="btn btn-accent btn-block">Import Record</button>
      </form>
    `);
    $('closeImpBtn').addEventListener('click', closeModal);
    $('importClientForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const res = await api('/api/owner/clients/import', {
        method: 'POST',
        body: JSON.stringify({
          fullName: $('impName').value,
          whatsappPhone: $('impPhone').value || null,
          email: $('impEmail').value || null,
          location: $('impLoc').value || null,
        }),
      });
      closeModal();
      if (!res.ok) {
        showAlert(res.data.error || 'Import failed.', 'danger');
        return;
      }
      showAlert(res.data.message || `Imported ${res.data.client.full_name} (${res.data.client.client_code}).`, 'success');
      renderFindClient();
    });
  }

  async function renderClientDossier(clientId) {
    const res = await api(`/api/owner/clients/${encodeURIComponent(clientId)}`);
    if (!res.ok) {
      showAlert(res.data.error || 'Could not load client profile.', 'danger');
      return;
    }
    const p = res.data;
    const c = p.client;

    const latestMeas = (p.measurements || []).find((m) => m.verification_status === 'approved') || p.measurements?.[0];

    $('workspaceBody').innerHTML = `
      <div class="stack-lg">
        <div class="card-dark stack">
          <div class="row-between">
            <div>
              <p class="eyebrow">Client Dossier · ${esc(c.first_acquisition_source)}</p>
              <h1>${esc(c.full_name)}</h1>
              <p class="muted"><strong class="mono" style="color:#fff;">${c.client_code}</strong> · ${c.whatsapp_phone_e164 || 'No phone'} · ${c.email || 'No email'}</p>
            </div>
            <div class="row">
              <span class="badge ${c.account_state === 'active' ? 'badge-success' : 'badge-warn'}">${c.account_state}</span>
              <button type="button" id="backToSearchBtn" class="btn btn-ghost" style="background:rgba(255,255,255,0.12);color:#fff;">All Clients</button>
            </div>
          </div>
          ${c.review_reason ? `<div class="alert alert-warn" style="margin:0;"><strong>Review Flag:</strong> ${esc(c.review_reason)}</div>` : ''}
          <div class="row" style="gap:0.45rem;">
            <button type="button" class="btn btn-accent" id="ctxCreateOrderBtn">+ Create Order</button>
            <button type="button" class="btn btn-ghost" style="background:rgba(255,255,255,0.12);color:#fff;" id="ctxAddApptBtn">+ Appointment</button>
            <button type="button" class="btn btn-ghost" style="background:rgba(255,255,255,0.12);color:#fff;" id="ctxRecordFittingBtn">+ Record Fitting</button>
            <button type="button" class="btn btn-ghost" style="background:rgba(255,255,255,0.12);color:#fff;" id="ctxLogLeadBtn">+ Lead / Consultation</button>
            <button type="button" class="btn btn-ghost" style="background:rgba(255,255,255,0.12);color:#fff;" id="ctxEditPrefsBtn">Preferences</button>
            <button type="button" class="btn btn-ghost" style="background:rgba(255,255,255,0.12);color:#fff;" id="ctxUploadDocBtn">Upload Sheet</button>
            ${c.account_state !== 'active' ? `<button type="button" class="btn btn-ghost" style="background:var(--accent-soft);color:#0d0b0a;" id="ctxResolveBtn">Resolve / Activate</button>` : ''}
          </div>
        </div>

        <!-- Orders -->
        <div class="card stack">
          <div class="row-between">
            <h3>Orders (${p.orderCount})</h3>
            <span class="muted">WhatsApp &amp; Shopify combined</span>
          </div>
          ${
            p.orders.length === 0
              ? '<p class="muted">No orders recorded yet.</p>'
              : p.orders
                  .map(
                    (o) => `
                  <div class="list-item row-between">
                    <div>
                      <strong class="mono">${o.order_code}</strong>
                      <span class="badge ${o.order_channel === 'shopify' ? 'badge-shopify' : 'badge-whatsapp'}" style="margin-left:0.35rem;">${o.order_channel}${o.shopify_order_number ? ` ${o.shopify_order_number}` : ''}</span>
                      <div style="margin-top:0.2rem;">${esc(o.garment_category)} — <span class="muted">${esc(o.garment_description || '')}</span></div>
                    </div>
                    <span class="badge badge-accent">${o.production_status.replace(/_/g, ' ')}</span>
                  </div>`
                  )
                  .join('')
          }
        </div>

        <!-- Private Measurements (Versioned History) -->
        <div class="card stack">
          <div class="row-between">
            <h3>Measurements History (Internal Only)</h3>
            <span class="badge badge-neutral">${p.measurements.length} version(s)</span>
          </div>
          ${
            p.measurements.length === 0
              ? '<p class="muted">No approved measurements yet. Use Upload Documents to scan and approve a measurement sheet.</p>'
              : p.measurements
                  .map(
                    (m) => `
                  <div class="list-item stack" style="gap:0.35rem;">
                    <div class="row-between">
                      <strong>Version ${m.version_number} · <span class="mono">${m.measurement_code}</span> (${m.units})</strong>
                      <span class="badge ${m.verification_status === 'approved' ? 'badge-success' : 'badge-neutral'}">${m.verification_status}</span>
                    </div>
                    <div class="row muted" style="font-size:0.84rem;">
                      <span>Bust: <strong>${m.bust ?? '—'}</strong></span>
                      <span>Waist: <strong>${m.waist ?? '—'}</strong></span>
                      <span>Hips: <strong>${m.hips ?? '—'}</strong></span>
                      <span>Shoulder: <strong>${m.shoulder ?? '—'}</strong></span>
                      <span>Sleeve: <strong>${m.sleeve_length ?? '—'}</strong></span>
                      <span>Dress Len: <strong>${m.dress_length ?? '—'}</strong></span>
                    </div>
                    ${m.fabric_design_notes ? `<div class="muted" style="font-size:0.8rem;">Notes: ${esc(m.fabric_design_notes)}</div>` : ''}
                  </div>`
                  )
                  .join('')
          }
        </div>

        <!-- Preferences & Appointments & Fittings -->
        <div class="grid-2">
          <div class="card stack">
            <h3>Client Preferences</h3>
            ${
              p.preferences
                ? `<div class="stack" style="gap:0.35rem;font-size:0.88rem;">
                    <div><span class="muted">Colors:</span> ${esc(p.preferences.preferred_colors || '—')}</div>
                    <div><span class="muted">Fabrics:</span> ${esc(p.preferences.preferred_fabrics || '—')}</div>
                    <div><span class="muted">Silhouettes:</span> ${esc(p.preferences.preferred_silhouettes || '—')}</div>
                    <div><span class="muted">Fit:</span> ${esc(p.preferences.fit_preferences || '—')}</div>
                    <div><span class="muted">Notes:</span> ${esc(p.preferences.design_notes || '—')}</div>
                  </div>`
                : '<p class="muted">No preferences saved yet.</p>'
            }
          </div>

          <div class="card stack">
            <h3>Appointments &amp; Fittings</h3>
            ${
              p.appointments.length === 0
                ? '<p class="muted">No appointments scheduled.</p>'
                : p.appointments
                    .map(
                      (a) => `
                    <div class="list-item row-between">
                      <div>
                        <strong style="text-transform:capitalize;">${a.appointment_type}</strong>
                        <span class="mono muted">${a.appointment_code}</span>
                        <div class="muted" style="font-size:0.8rem;">${a.confirmed_date || a.requested_date}</div>
                      </div>
                      <div class="row">
                        <span class="badge ${a.appointment_status === 'confirmed' ? 'badge-success' : 'badge-warn'}">${a.appointment_status}</span>
                        ${
                          a.appointment_status === 'requested'
                            ? `<button type="button" class="btn btn-ghost confirm-appt-btn" data-appt="${a.id}" data-type="${a.appointment_type}">Confirm</button>`
                            : ''
                        }
                      </div>
                    </div>`
                    )
                    .join('')
            }
            ${
              p.fittings.length > 0
                ? `<div class="stack" style="margin-top:0.4rem;">
                    <p class="eyebrow">Fitting Records</p>
                    ${p.fittings
                      .map(
                        (f) => `
                      <div class="list-item" style="font-size:0.84rem;">
                        <strong>${f.fitting_code}</strong> · ${f.fitting_date} · <span class="badge badge-neutral">${f.fitting_status}</span>
                        ${f.alteration_notes ? `<div class="muted" style="margin-top:0.2rem;">${esc(f.alteration_notes)}</div>` : ''}
                      </div>`
                      )
                      .join('')}
                  </div>`
                : ''
            }
          </div>
        </div>

        <!-- Leads & Communication History -->
        <div class="card stack">
          <h3>Enquiries, Leads &amp; Communication</h3>
          ${
            p.leads.length === 0 && p.communications.length === 0
              ? '<p class="muted">No lead or communication entries yet.</p>'
              : [
                  ...p.leads.map(
                    (l) => `
                    <div class="list-item row-between">
                      <div>
                        <strong>Lead ${l.lead_code}</strong> · ${esc(l.clothing_interest || 'Bespoke')} (${esc(l.occasion || 'General')})
                        <div class="muted" style="font-size:0.8rem;">Source: ${l.acquisition_source} · Consultation: ${l.consultation_status}</div>
                      </div>
                      <span class="badge badge-neutral">${l.lead_status}</span>
                    </div>`
                  ),
                  ...p.communications.slice(0, 6).map(
                    (cm) => `
                    <div class="list-item" style="font-size:0.84rem;">
                      <strong>${cm.channel}</strong> (${cm.direction}) · <span class="muted">${String(cm.event_timestamp).slice(0, 16).replace('T', ' ')}</span>
                      <div>${esc(cm.summary || cm.consultation_outcome || '')}</div>
                    </div>`
                  ),
                ].join('')
          }
        </div>
      </div>`;

    $('backToSearchBtn').addEventListener('click', () => renderFindClient());

    document.querySelectorAll('.confirm-appt-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const apptId = btn.getAttribute('data-appt');
        const apptType = btn.getAttribute('data-type');
        const firstOrderId = p.orders[0]?.id || null;
        const r = await api(`/api/owner/appointments/${apptId}/confirm`, {
          method: 'POST',
          body: JSON.stringify({
            relatedOrderId: apptType === 'fitting' || apptType === 'pickup' ? firstOrderId : null,
          }),
        });
        if (r.ok) {
          showAlert(`Appointment confirmed${r.data.fittingId ? ' and linked fitting record created' : ''}!`, 'success');
          renderClientDossier(clientId);
        } else {
          showAlert(r.data.error || 'Could not confirm appointment.', 'danger');
        }
      });
    });

    $('ctxCreateOrderBtn').addEventListener('click', () => {
      openModal(`
        <form id="newOrderForm" class="stack">
          <div class="row-between"><h2>Create Atelier Order</h2><button type="button" class="btn btn-ghost" id="mClose">Close</button></div>
          <p class="muted">Client: <strong>${esc(c.full_name)} (${c.client_code})</strong></p>
          <div class="field"><label>Garment Category *</label><input id="noCat" class="input" placeholder="Evening Gown, Bridal Couture..." required /></div>
          <div class="field"><label>Description</label><textarea id="noDesc" class="textarea" placeholder="Design silhouette, trim, notes..."></textarea></div>
          <div class="grid-2">
            <div class="field"><label>Fabric</label><input id="noFab" class="input" placeholder="Duchess Silk" /></div>
            <div class="field"><label>Color</label><input id="noCol" class="input" placeholder="Bronze" /></div>
          </div>
          <div class="grid-2">
            <div class="field"><label>Occasion</label><input id="noOcc" class="input" placeholder="Gala" /></div>
            <div class="field"><label>Expected Date</label><input id="noDate" class="input" type="date" /></div>
          </div>
          <button type="submit" class="btn btn-accent btn-block">Create Order &amp; Issue Order ID</button>
        </form>
      `);
      $('mClose').addEventListener('click', closeModal);
      $('newOrderForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const r = await api(`/api/owner/clients/${c.id}/orders`, {
          method: 'POST',
          body: JSON.stringify({
            garmentCategory: $('noCat').value,
            garmentDescription: $('noDesc').value,
            fabric: $('noFab').value,
            color: $('noCol').value,
            occasion: $('noOcc').value,
            expectedDate: $('noDate').value,
          }),
        });
        closeModal();
        if (r.ok) {
          showAlert(`Created order ${r.data.order.order_code} and synced to Sheets!`, 'success');
          renderClientDossier(c.id);
        } else showAlert(r.data.error || 'Failed to create order.', 'danger');
      });
    });

    $('ctxAddApptBtn').addEventListener('click', () => {
      const ordOpts = p.orders.map((o) => `<option value="${o.id}">${o.order_code} — ${esc(o.garment_category)}</option>`).join('');
      openModal(`
        <form id="newApptForm" class="stack">
          <div class="row-between"><h2>Schedule Appointment</h2><button type="button" class="btn btn-ghost" id="mClose">Close</button></div>
          <div class="field"><label>Type</label><select id="naType" class="select"><option value="consultation">Consultation</option><option value="fitting">Fitting</option><option value="pickup">Pickup</option></select></div>
          <div class="field"><label>Date *</label><input id="naDate" class="input" type="date" value="${new Date(Date.now() + 2 * 86400_000).toISOString().slice(0, 10)}" required /></div>
          <div class="field"><label>Linked Order (for Fitting / Pickup)</label><select id="naOrd" class="select"><option value="">None (no Order ID created)</option>${ordOpts}</select></div>
          <div class="field"><label>Notes</label><input id="naNotes" class="input" placeholder="Atelier note..." /></div>
          <button type="submit" class="btn btn-accent btn-block">Save Confirmed Appointment</button>
        </form>
      `);
      $('mClose').addEventListener('click', closeModal);
      $('newApptForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const r = await api(`/api/owner/clients/${c.id}/appointments`, {
          method: 'POST',
          body: JSON.stringify({
            appointmentType: $('naType').value,
            requestedDate: $('naDate').value,
            confirmedDate: $('naDate').value,
            relatedOrderId: $('naOrd').value || null,
            ownerNotes: $('naNotes').value,
          }),
        });
        closeModal();
        if (r.ok) {
          showAlert(`Saved appointment ${r.data.appointment.appointment_code}.`, 'success');
          renderClientDossier(c.id);
        } else showAlert(r.data.error || 'Failed.', 'danger');
      });
    });

    $('ctxRecordFittingBtn').addEventListener('click', () => {
      if (p.orders.length === 0) {
        showAlert('Create or link an order first before recording a fitting.', 'warn');
        return;
      }
      const ordOpts = p.orders.map((o) => `<option value="${o.id}">${o.order_code} — ${esc(o.garment_category)}</option>`).join('');
      openModal(`
        <form id="newFitForm" class="stack">
          <div class="row-between"><h2>Record Fitting</h2><button type="button" class="btn btn-ghost" id="mClose">Close</button></div>
          <div class="field"><label>Order *</label><select id="nfOrd" class="select">${ordOpts}</select></div>
          <div class="grid-2">
            <div class="field"><label>Fitting Date *</label><input id="nfDate" class="input" type="date" value="${new Date().toISOString().slice(0, 10)}" required /></div>
            <div class="field"><label>Status</label><select id="nfStat" class="select"><option value="scheduled">Scheduled</option><option value="alterations_needed">Alterations Needed</option><option value="approved">Approved</option><option value="completed">Completed</option></select></div>
          </div>
          <div class="field"><label>Alteration Notes</label><textarea id="nfNotes" class="textarea" placeholder="Take in waist 0.5 in, adjust hem..."></textarea></div>
          <button type="submit" class="btn btn-accent btn-block">Save Fitting Record</button>
        </form>
      `);
      $('mClose').addEventListener('click', closeModal);
      $('newFitForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const r = await api(`/api/owner/clients/${c.id}/fittings`, {
          method: 'POST',
          body: JSON.stringify({
            relatedOrderId: $('nfOrd').value,
            fittingDate: $('nfDate').value,
            fittingStatus: $('nfStat').value,
            alterationNotes: $('nfNotes').value,
          }),
        });
        closeModal();
        if (r.ok) {
          showAlert(`Fitting ${r.data.fitting.fitting_code} recorded.`, 'success');
          renderClientDossier(c.id);
        } else showAlert(r.data.error || 'Failed.', 'danger');
      });
    });

    $('ctxLogLeadBtn').addEventListener('click', () => {
      openModal(`
        <form id="newLeadForm" class="stack">
          <div class="row-between"><h2>Record Consultation / Lead</h2><button type="button" class="btn btn-ghost" id="mClose">Close</button></div>
          <div class="field"><label>Clothing Interest</label><input id="nlInt" class="input" placeholder="Bridal reception dress..." /></div>
          <div class="field"><label>Occasion</label><input id="nlOcc" class="input" placeholder="Wedding, Gala..." /></div>
          <div class="grid-2">
            <div class="field"><label>Consultation Status</label><select id="nlCons" class="select"><option value="in_progress">In Progress</option><option value="completed">Completed</option><option value="requested">Requested</option></select></div>
            <div class="field"><label>Follow-up Status</label><select id="nlFoll" class="select"><option value="pending">Pending</option><option value="completed">Completed</option><option value="none">None</option></select></div>
          </div>
          <div class="field"><label>Notes</label><textarea id="nlNotes" class="textarea"></textarea></div>
          <button type="submit" class="btn btn-accent btn-block">Save Consultation Outcome</button>
        </form>
      `);
      $('mClose').addEventListener('click', closeModal);
      $('newLeadForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const r = await api(`/api/owner/clients/${c.id}/leads`, {
          method: 'POST',
          body: JSON.stringify({
            clothingInterest: $('nlInt').value,
            occasion: $('nlOcc').value,
            consultationStatus: $('nlCons').value,
            followUpStatus: $('nlFoll').value,
            notes: $('nlNotes').value,
            acquisitionSource: c.first_acquisition_source,
          }),
        });
        closeModal();
        if (r.ok) {
          showAlert('Consultation outcome recorded and synced.', 'success');
          renderClientDossier(c.id);
        }
      });
    });

    $('ctxEditPrefsBtn').addEventListener('click', () => {
      const pr = p.preferences || {};
      openModal(`
        <form id="prefsForm" class="stack">
          <div class="row-between"><h2>Update Client Preferences</h2><button type="button" class="btn btn-ghost" id="mClose">Close</button></div>
          <div class="field"><label>Preferred Colors</label><input id="prCol" class="input" value="${esc(pr.preferred_colors || '')}" /></div>
          <div class="field"><label>Preferred Fabrics</label><input id="prFab" class="input" value="${esc(pr.preferred_fabrics || '')}" /></div>
          <div class="field"><label>Preferred Silhouettes</label><input id="prSil" class="input" value="${esc(pr.preferred_silhouettes || '')}" /></div>
          <div class="field"><label>Fit Preferences</label><input id="prFit" class="input" value="${esc(pr.fit_preferences || '')}" /></div>
          <div class="field"><label>Design Notes</label><textarea id="prNotes" class="textarea">${esc(pr.design_notes || '')}</textarea></div>
          <button type="submit" class="btn btn-accent btn-block">Save Preferences</button>
        </form>
      `);
      $('mClose').addEventListener('click', closeModal);
      $('prefsForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const r = await api(`/api/owner/clients/${c.id}/preferences`, {
          method: 'PUT',
          body: JSON.stringify({
            preferredColors: $('prCol').value,
            preferredFabrics: $('prFab').value,
            preferredSilhouettes: $('prSil').value,
            fitPreferences: $('prFit').value,
            designNotes: $('prNotes').value,
          }),
        });
        closeModal();
        if (r.ok) {
          showAlert('Client preferences updated and synced to Sheets.', 'success');
          renderClientDossier(c.id);
        }
      });
    });

    $('ctxUploadDocBtn').addEventListener('click', () => openWorkspace('Upload Documents', () => renderUploadDocs(c.id)));

    const resolveBtn = $('ctxResolveBtn');
    if (resolveBtn) {
      resolveBtn.addEventListener('click', () => {
        openModal(`
          <form id="resolveForm" class="stack">
            <div class="row-between"><h2>Resolve &amp; Verify Client</h2><button type="button" class="btn btn-ghost" id="mClose">Close</button></div>
            <p class="muted">Confirm or update WhatsApp contact after verifying the client's identity directly.</p>
            <div class="field"><label>Verified WhatsApp Number</label><input id="resPhone" class="input" value="${esc(c.whatsapp_phone_e164 || '')}" placeholder="0803..." /></div>
            <label class="checkbox-row"><input type="checkbox" id="resAct" checked /><span>Mark account as Active now</span></label>
            <button type="submit" class="btn btn-accent btn-block">Confirm Resolution</button>
          </form>
        `);
        $('mClose').addEventListener('click', closeModal);
        $('resolveForm').addEventListener('submit', async (e) => {
          e.preventDefault();
          const r = await api(`/api/owner/clients/${c.id}/resolve-review`, {
            method: 'POST',
            body: JSON.stringify({
              newWhatsappPhone: $('resPhone').value || undefined,
              activateAccount: $('resAct').checked,
            }),
          });
          closeModal();
          if (r.ok) {
            showAlert(`Client ${c.client_code} updated cleanly.`, 'success');
            renderClientDossier(c.id);
          } else showAlert(r.data.error || 'Could not resolve.', 'danger');
        });
      });
    }
  }

  // =========================================================================
  // ACTION 02 — UPDATE ORDER & ACCEPT WHATSAPP CONSULTATIONS
  // =========================================================================
  $('btnUpdateOrder').addEventListener('click', () => openWorkspace('Update Order', renderUpdateOrders));

  async function renderUpdateOrders() {
    const res = await api('/api/owner/orders');
    if (!res.ok) {
      showAlert('Failed to load orders.', 'danger');
      return;
    }

    const { orders = [], pendingWhatsAppAcceptances = [] } = res.data;

    const pendingHtml =
      pendingWhatsAppAcceptances.length === 0
        ? ''
        : `
        <div class="card card-elevated stack">
          <div>
            <span class="badge badge-whatsapp">WhatsApp Workflow A · Business Acceptance</span>
            <h2 style="margin-top:0.35rem;">Consultations Ready for Order Acceptance</h2>
          </div>
          ${pendingWhatsAppAcceptances
            .map((wc) => {
              const draft = wc.draft_order_json ? JSON.parse(wc.draft_order_json) : {};
              return `
              <div class="list-item row-between">
                <div>
                  <strong>${esc(wc.client_name || wc.wa_phone_e164 || 'Unlinked Client')}</strong>
                  <span class="mono muted">${wc.client_code || ''} · ${wc.interaction_ref}</span>
                  <div style="margin-top:0.2rem;">${esc(draft.garmentCategory || 'Bespoke Garment')} — <span class="muted">${esc(draft.garmentDescription || '')}</span></div>
                  <div class="muted" style="font-size:0.78rem;">State: ${wc.state} · Source: ${wc.acquisition_source}</div>
                </div>
                <button type="button" class="btn btn-accent accept-wa-btn" data-conv="${wc.id}">Accept &amp; Issue Order ID</button>
              </div>`;
            })
            .join('')}
        </div>`;

    $('workspaceBody').innerHTML = `
      ${pendingHtml}
      <div class="card stack">
        <div class="row-between">
          <div>
            <p class="eyebrow">Action 02</p>
            <h1>Update Order</h1>
          </div>
          <div class="row">
            <input id="orderFilterInput" class="input" style="max-width:250px;" type="search" placeholder="Search VGF-O-..., #VF-..., client..." />
          </div>
        </div>
        <div id="ownerOrdersList" class="stack"></div>
      </div>`;

    const drawOrders = (filter = '') => {
      const q = filter.trim().toLowerCase();
      const filtered = orders.filter((o) => {
        if (!q) return true;
        return (
          String(o.order_code || '').toLowerCase().includes(q) ||
          String(o.shopify_order_number || '').toLowerCase().includes(q) ||
          String(o.client_name || '').toLowerCase().includes(q) ||
          String(o.garment_category || '').toLowerCase().includes(q)
        );
      });

      $('ownerOrdersList').innerHTML =
        filtered.length === 0
          ? '<p class="muted">No orders found.</p>'
          : filtered
              .map(
                (o) => `
              <button type="button" class="list-item list-item-clickable row-between edit-order-btn" data-id="${o.id}" style="width:100%;text-align:left;">
                <div>
                  <div class="row" style="gap:0.4rem;">
                    <strong class="mono">${o.order_code}</strong>
                    <span class="badge ${o.order_channel === 'shopify' ? 'badge-shopify' : 'badge-whatsapp'}">${o.order_channel}${o.shopify_order_number ? ` ${o.shopify_order_number}` : ''}</span>
                    ${o.unresolved_client_flag ? '<span class="badge badge-danger">Unresolved Client Match</span>' : ''}
                  </div>
                  <div style="margin-top:0.25rem;font-weight:500;">${esc(o.garment_category)} · ${esc(o.client_name || 'Awaiting Client Link')}</div>
                  <div class="muted" style="font-size:0.8rem;">Expected: ${o.expected_date || 'TBC'} · Source: ${o.first_acquisition_source}</div>
                </div>
                <span class="badge badge-accent">${o.production_status.replace(/_/g, ' ')}</span>
              </button>`
              )
              .join('');

      document.querySelectorAll('.edit-order-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const ord = orders.find((x) => x.id === btn.getAttribute('data-id'));
          if (ord) openOrderUpdateModal(ord);
        });
      });
    };

    $('orderFilterInput').addEventListener('input', (e) => drawOrders(e.target.value));
    drawOrders();

    document.querySelectorAll('.accept-wa-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const convId = btn.getAttribute('data-conv');
        btn.disabled = true;
        const r = await api(`/api/owner/whatsapp/${convId}/accept-order`, { method: 'POST', body: '{}' });
        btn.disabled = false;
        if (r.ok) {
          showAlert(
            `WhatsApp consultation accepted! Issued unique VEGAFLAIR Order ID: ${r.data.order.order_code} and synced to Sheets.`,
            'success'
          );
          renderUpdateOrders();
        } else {
          showAlert(r.data.error || 'Could not accept order.', 'danger');
        }
      });
    });
  }

  function openOrderUpdateModal(order) {
    let selectedStage = order.production_status;
    const unresolved = order.unresolved_client_flag && order.unresolved_client_payload_json
      ? JSON.parse(order.unresolved_client_payload_json)
      : null;

    const clientOptions = allClientsCache
      .map((c) => `<option value="${c.id}">${c.client_code} — ${esc(c.full_name)}</option>`)
      .join('');

    openModal(`
      <form id="updateOrderForm" class="stack">
        <div class="row-between">
          <div>
            <span class="badge ${order.order_channel === 'shopify' ? 'badge-shopify' : 'badge-whatsapp'}">${order.order_channel}${order.shopify_order_number ? ` ${order.shopify_order_number}` : ''}</span>
            <h2 class="mono" style="margin-top:0.25rem;">${order.order_code}</h2>
          </div>
          <button type="button" class="btn btn-ghost" id="mClose">Close</button>
        </div>

        <p class="muted">${esc(order.garment_category)} — ${esc(order.garment_description || '')}</p>

        ${
          unresolved
            ? `<div class="alert alert-warn" style="margin:0;">
                <strong>Unresolved Shopify Match:</strong> ${esc(unresolved.reason)}<br/>
                Shopify details: ${esc(unresolved.customerName || '—')} · ${esc(unresolved.email || '—')} · ${esc(unresolved.phone || '—')}
                <div class="field" style="margin-top:0.65rem;margin-bottom:0;">
                  <label>Link to Verified VEGAFLAIR Client</label>
                  <select id="uoResolveClient" class="select">
                    <option value="">Keep unresolved for now...</option>
                    ${clientOptions}
                  </select>
                </div>
              </div>`
            : ''
        }

        <div class="field">
          <label>Production Stage (tap to select)</label>
          <div class="stage-grid" id="stagePills">
            ${ORDER_STAGES.map(
              (s) => `<button type="button" class="stage-pill ${s === selectedStage ? 'selected' : ''}" data-stage="${s}">${s.replace(/_/g, ' ')}</button>`
            ).join('')}
          </div>
        </div>

        <div class="field">
          <label>Confirmed Expected / Fitting Date</label>
          <input id="uoDate" class="input" type="date" value="${esc(order.expected_date || '')}" />
        </div>

        <div class="field">
          <label>Internal Atelier Notes (Never shown to customer)</label>
          <textarea id="uoNotes" class="textarea">${esc(order.internal_notes || '')}</textarea>
        </div>

        <button type="submit" class="btn btn-accent btn-block">Save Order Update</button>
      </form>
    `);

    $('mClose').addEventListener('click', closeModal);
    document.querySelectorAll('#stagePills .stage-pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        selectedStage = pill.getAttribute('data-stage');
        document.querySelectorAll('#stagePills .stage-pill').forEach((p) => p.classList.toggle('selected', p === pill));
      });
    });

    $('updateOrderForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const resolveSel = $('uoResolveClient');
      const r = await api(`/api/owner/orders/${order.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          productionStatus: selectedStage,
          expectedDate: $('uoDate').value || null,
          internalNotes: $('uoNotes').value || null,
          resolveClientId: resolveSel && resolveSel.value ? resolveSel.value : undefined,
        }),
      });
      closeModal();
      if (r.ok) {
        showAlert(`Order ${order.order_code} updated to "${selectedStage.replace(/_/g, ' ')}" and synced to Sheets.`, 'success');
        renderUpdateOrders();
      } else {
        showAlert(r.data.error || 'Order update failed.', 'danger');
      }
    });
  }

  // =========================================================================
  // ACTION 03 — UPLOAD DOCUMENTS, QR TRANSFER & HUMAN REVIEW
  // =========================================================================
  $('btnUploadDocs').addEventListener('click', () => openWorkspace('Upload Documents', () => renderUploadDocs()));

  async function renderUploadDocs(preselectedClientId = '') {
    const docsRes = await api('/api/owner/documents');
    const docs = docsRes.ok ? docsRes.data.documents || [] : [];

    const clientOptions = allClientsCache
      .map(
        (c) => `<option value="${c.id}" ${c.id === preselectedClientId ? 'selected' : ''}>${c.client_code} — ${esc(c.full_name)}</option>`
      )
      .join('');

    $('workspaceBody').innerHTML = `
      <div class="card card-elevated stack">
        <div class="row-between">
          <div>
            <p class="eyebrow">Action 03 · Mobile-First Capture</p>
            <h1>Upload Measurement Documents</h1>
            <p class="muted">Capture photos directly from your phone camera, pick multiple photos/PDFs, or scan a QR session from desktop.</p>
          </div>
          <button type="button" id="generateQrBtn" class="btn btn-outline">Transfer from Phone via QR</button>
        </div>

        <div class="field" style="margin:0;">
          <label>Optional: Pre-link to Client (system also detects Client ID / Name automatically)</label>
          <select id="uploadHintClient" class="select">
            <option value="">Auto-detect from document</option>
            ${clientOptions}
          </select>
        </div>

        <div class="grid-2">
          <label class="btn btn-accent" style="cursor:pointer;">
            📷 Take Photo (Phone Camera)
            <input id="cameraFileInput" type="file" accept="image/*" capture="environment" class="hidden" />
          </label>
          <label class="btn btn-primary" style="cursor:pointer;">
            📄 Select Photos / PDFs
            <input id="multiFileInput" type="file" accept="image/*,.pdf,.txt" multiple class="hidden" />
          </label>
        </div>

        <div class="row-between" style="padding-top:0.35rem;">
          <button type="button" id="uploadSampleNoteBtn" class="btn btn-ghost">+ Upload Synthetic Sample Measurement Sheet</button>
          <span id="uploadProgressLabel" class="muted"></span>
        </div>

        <div id="qrSessionBox" class="hidden alert alert-info stack" style="margin:0;align-items:center;text-align:center;"></div>
      </div>

      <div class="card stack">
        <div class="row-between">
          <h2>Document Review &amp; Approval Queue</h2>
          <span class="badge badge-neutral">${docs.length} file(s)</span>
        </div>
        <p class="muted">Human approval is mandatory before any extracted measurement updates a client's approved measurement history.</p>
        <div id="docsReviewList" class="stack">
          ${
            docs.length === 0
              ? '<p class="muted">No documents uploaded yet.</p>'
              : docs
                  .map((d) => {
                    const flags = d.uncertaintyFlags || [];
                    return `
                    <div class="list-item stack" style="gap:0.55rem;">
                      <div class="row-between">
                        <div>
                          <strong class="mono">${d.document_code}</strong> · ${esc(d.original_filename)}
                          <div class="muted" style="font-size:0.8rem;">
                            Proposed client: ${d.proposed_client_code ? `${d.proposed_client_code} (${esc(d.proposed_client_name)})` : 'Unmatched — select manually'}
                            · ${(d.size_bytes / 1024).toFixed(1)} KB
                          </div>
                        </div>
                        <span class="badge ${d.parsing_status === 'approved' ? 'badge-success' : d.parsing_status === 'rejected' ? 'badge-danger' : 'badge-warn'}">${d.parsing_status.replace(/_/g, ' ')}</span>
                      </div>
                      ${
                        flags.length > 0 && d.parsing_status === 'review_required'
                          ? `<div class="stack" style="gap:0.3rem;">${flags
                              .map(
                                (f) => `<div style="font-size:0.8rem;color:${f.severity === 'critical' ? 'var(--danger)' : 'var(--warn)'};">⚠ <strong>${esc(f.field)}:</strong> ${esc(f.reason)}</div>`
                              )
                              .join('')}</div>`
                          : ''
                      }
                      <div class="row">
                        <a href="/api/owner/documents/${d.id}/file" target="_blank" class="btn btn-ghost">Preview Original</a>
                        ${
                          d.parsing_status === 'review_required'
                            ? `<button type="button" class="btn btn-accent review-doc-btn" data-id="${d.id}">Review, Correct &amp; Approve</button>`
                            : ''
                        }
                      </div>
                    </div>`;
                  })
                  .join('')
          }
        </div>
      </div>`;

    const handleFileUpload = async (files) => {
      if (!files || files.length === 0) return;
      $('uploadProgressLabel').textContent = `Uploading & parsing ${files.length} file(s)...`;
      const fd = new FormData();
      const hintClient = $('uploadHintClient').value;
      if (hintClient) fd.append('clientId', hintClient);
      for (const f of files) fd.append('files', f);

      const res = await api('/api/owner/documents/upload', { method: 'POST', body: fd });
      $('uploadProgressLabel').textContent = '';
      if (!res.ok) {
        showAlert(res.data.error || 'Document upload failed.', 'danger');
        return;
      }
      showAlert(`Uploaded and parsed ${res.data.count} document(s). Review extracted measurements below before approving.`, 'success');
      renderUploadDocs(hintClient);
    };

    $('cameraFileInput').addEventListener('change', (e) => handleFileUpload(e.target.files));
    $('multiFileInput').addEventListener('change', (e) => handleFileUpload(e.target.files));

    $('uploadSampleNoteBtn').addEventListener('click', async () => {
      const sampleText = [
        'VEGAFLAIR ATELIER MEASUREMENT CARD',
        'Client: Zainab Bello',
        'Client ID: VGF-C-00002',
        'Phone: 0809 555 0102',
        'Date: 2026-12-06',
        'Units: in',
        'Bust: 38.5',
        'Waist: 30.5?',
        'Hips: 43.5',
        'Shoulder width: 16',
        'Sleeve length: 24',
        'Dress length: 61.5',
        'Fabric notes: Champagne silk organza overlay',
        'Fit preferences: Fluid modest silhouette',
      ].join('\n');

      const r = await api('/api/owner/documents/upload', {
        method: 'POST',
        body: JSON.stringify({
          filename: 'zainab-bello-fitting-sheet.txt',
          mimeType: 'text/plain',
          textContent: sampleText,
        }),
      });
      if (r.ok) {
        showAlert('Sample measurement sheet uploaded and parsed with uncertainty highlighting!', 'success');
        renderUploadDocs();
      } else showAlert(r.data.error || 'Sample upload failed.', 'danger');
    });

    $('generateQrBtn').addEventListener('click', async () => {
      const r = await api('/api/owner/upload-sessions', {
        method: 'POST',
        body: JSON.stringify({ clientId: $('uploadHintClient').value || null }),
      });
      if (!r.ok) {
        showAlert(r.data.error || 'Failed to generate QR upload session.', 'danger');
        return;
      }
      const box = $('qrSessionBox');
      box.classList.remove('hidden');
      box.innerHTML = `
        <span class="badge badge-success">Scoped 10-Min Upload Session · ${esc(r.data.origin || '')}</span>
        <div class="qr-frame">${r.data.qrSvg}</div>
        <p style="font-size:0.84rem;">${esc(r.data.securityNote)}</p>
        <div class="row" style="justify-content:center;">
          <a href="${esc(r.data.uploadUrl)}" target="_blank" class="btn btn-primary">Open Mobile Upload Link ↗</a>
          <button type="button" id="revokeQrSessionBtn" class="btn btn-outline">Revoke QR</button>
        </div>
        <p class="mono muted" style="font-size:0.75rem;word-break:break-all;">${esc(r.data.uploadUrl)}</p>
      `;
      $('revokeQrSessionBtn').addEventListener('click', async () => {
        const rev = await api(`/api/owner/upload-sessions/${r.data.sessionId}/revoke`, { method: 'POST', body: '{}' });
        if (rev.ok) {
          box.classList.add('hidden');
          box.innerHTML = '';
          showAlert('QR upload session revoked immediately. That QR code can no longer upload files.', 'info');
        } else {
          showAlert(rev.data.error || 'Could not revoke QR session.', 'danger');
        }
      });
    });

    document.querySelectorAll('.review-doc-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const doc = docs.find((x) => x.id === btn.getAttribute('data-id'));
        if (doc) openDocumentReviewModal(doc);
      });
    });
  }

  function openDocumentReviewModal(doc) {
    const f = doc.extractedFields || {};
    const flags = doc.uncertaintyFlags || [];
    const clientOptions = allClientsCache
      .map(
        (c) =>
          `<option value="${c.id}" ${c.id === doc.proposed_client_id ? 'selected' : ''}>${c.client_code} — ${esc(c.full_name)}</option>`
      )
      .join('');

    openModal(`
      <form id="docReviewForm" class="stack">
        <div class="row-between">
          <div>
            <span class="badge badge-warn">Human Review Required</span>
            <h2 class="mono" style="margin-top:0.25rem;">${doc.document_code}</h2>
          </div>
          <button type="button" class="btn btn-ghost" id="mClose">Close</button>
        </div>

        ${
          flags.length > 0
            ? `<div class="alert alert-warn" style="margin:0;">
                <strong>Uncertain / Highlighted Fields:</strong>
                ${flags.map((fl) => `<div>• <strong>${esc(fl.field)}:</strong> ${esc(fl.reason)}</div>`).join('')}
              </div>`
            : ''
        }

        <div class="list-item" style="background:#f6f1e8;">
          <p class="eyebrow" style="margin-bottom:0.35rem;">Extracted Source Preview</p>
          <pre style="margin:0;white-space:pre-wrap;font-size:0.78rem;max-height:130px;overflow-y:auto;">${esc(doc.raw_extracted_text || 'Binary document uploaded')}</pre>
        </div>

        <div class="grid-2">
          <div class="field" style="margin:0;">
            <label>Confirm Target Client *</label>
            <select id="rvClient" class="select" required>
              <option value="">Select client...</option>
              ${clientOptions}
            </select>
          </div>
          <div class="field" style="margin:0;">
            <label>Units (Preserved)</label>
            <select id="rvUnits" class="select">
              <option value="in" ${f.units !== 'cm' ? 'selected' : ''}>Inches (in)</option>
              <option value="cm" ${f.units === 'cm' ? 'selected' : ''}>Centimeters (cm)</option>
            </select>
          </div>
        </div>

        <div class="grid-3">
          <div class="field" style="margin:0;"><label>Bust</label><input id="rvBust" class="input" type="number" step="0.1" value="${f.bust ?? ''}" /></div>
          <div class="field" style="margin:0;"><label>Waist</label><input id="rvWaist" class="input" type="number" step="0.1" value="${f.waist ?? ''}" placeholder="Confirm" /></div>
          <div class="field" style="margin:0;"><label>Hips</label><input id="rvHips" class="input" type="number" step="0.1" value="${f.hips ?? ''}" /></div>
          <div class="field" style="margin:0;"><label>Shoulder</label><input id="rvShoulder" class="input" type="number" step="0.1" value="${f.shoulder ?? ''}" /></div>
          <div class="field" style="margin:0;"><label>Sleeve Len</label><input id="rvSleeve" class="input" type="number" step="0.1" value="${f.sleeveLength ?? ''}" /></div>
          <div class="field" style="margin:0;"><label>Dress Len</label><input id="rvDress" class="input" type="number" step="0.1" value="${f.dressLength ?? ''}" /></div>
        </div>

        <div class="field" style="margin:0;"><label>Fabric / Design Notes</label><input id="rvFab" class="input" value="${esc(f.fabricDesignNotes || '')}" /></div>
        <div class="field" style="margin:0;"><label>Alteration / Fit Notes</label><input id="rvAlt" class="input" value="${esc(f.alterationNotes || f.fitPreferences || '')}" /></div>

        <div class="row">
          <button type="submit" class="btn btn-accent" style="flex:1;">Approve &amp; Save Versioned Measurement</button>
          <button type="button" id="rejectDocBtn" class="btn btn-danger">Reject</button>
        </div>
      </form>
    `);

    $('mClose').addEventListener('click', closeModal);

    const numVal = (id) => {
      const v = $(id).value.trim();
      return v === '' ? null : Number(v);
    };

    $('docReviewForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const r = await api(`/api/owner/documents/${doc.id}/review`, {
        method: 'POST',
        body: JSON.stringify({
          decision: 'approved',
          clientId: $('rvClient').value,
          correctedFields: {
            units: $('rvUnits').value,
            bust: numVal('rvBust'),
            waist: numVal('rvWaist'),
            hips: numVal('rvHips'),
            shoulder: numVal('rvShoulder'),
            sleeveLength: numVal('rvSleeve'),
            dressLength: numVal('rvDress'),
            fabricDesignNotes: $('rvFab').value || null,
            alterationNotes: $('rvAlt').value || null,
          },
        }),
      });
      closeModal();
      if (r.ok) {
        showAlert(`Approved! Saved Measurement Version ${r.data.versionNumber} (${r.data.measurement.measurement_code}) and synced to Sheets.`, 'success');
        renderUploadDocs();
      } else showAlert(r.data.error || 'Approval failed.', 'danger');
    });

    $('rejectDocBtn').addEventListener('click', async () => {
      const r = await api(`/api/owner/documents/${doc.id}/review`, {
        method: 'POST',
        body: JSON.stringify({ decision: 'rejected', reviewNotes: 'Rejected by owner — unclear or wrong sheet' }),
      });
      closeModal();
      if (r.ok) {
        showAlert('Document rejected. Client measurements were NOT modified.', 'info');
        renderUploadDocs();
      }
    });
  }

  // =========================================================================
  // SECONDARY TOOLS: ATTRIBUTION, 9-SECTION SHEETS, BACKUPS, SIMULATOR
  // =========================================================================
  $('openAnalyticsBtn').addEventListener('click', () => openWorkspace('Conversion & Attribution', renderAnalytics));
  $('openSheetsBtn').addEventListener('click', () => openWorkspace('9-Section Register (Sheets)', renderSheetsView));
  $('openBackupsBtn').addEventListener('click', () => openWorkspace('Cold Backup & Recovery', renderBackupsView));
  $('openSimLabBtn').addEventListener('click', () => openWorkspace('Webhook Simulator', renderSimLab));

  async function renderAnalytics() {
    const res = await api('/api/owner/analytics');
    if (!res.ok) return;
    const { overview, dashboard } = res.data;

    $('workspaceBody').innerHTML = `
      <div class="alert alert-info" style="margin:0;">
        <span class="badge badge-sim">Synthetic Demo Metrics</span> ${esc(overview.demoNotice)}
      </div>

      <div class="grid-3">
        <div class="kpi-box"><div class="kpi-val">${dashboard.total_clients}</div><div class="kpi-label">Total Clients (${dashboard.active_clients} active)</div></div>
        <div class="kpi-box"><div class="kpi-val">${overview.channelTotals.whatsappOrders}</div><div class="kpi-label">WhatsApp Orders (Workflow A)</div></div>
        <div class="kpi-box"><div class="kpi-val">${overview.channelTotals.shopifyOrders}</div><div class="kpi-label">Shopify Orders (Workflow B)</div></div>
        <div class="kpi-box"><div class="kpi-val">${dashboard.confirmed_consultations}</div><div class="kpi-label">Consultations Confirmed</div></div>
        <div class="kpi-box"><div class="kpi-val">${dashboard.returning_customers}</div><div class="kpi-label">Returning Clients</div></div>
        <div class="kpi-box"><div class="kpi-val">${overview.channelTotals.unknownAttributionOrders}</div><div class="kpi-label">Unknown Attribution Orders</div></div>
      </div>

      <div class="card stack">
        <h2>Truthful Conversion Funnels</h2>
        <div class="stack">
          ${overview.funnels
            .map(
              (f) => `
            <div class="list-item stack" style="gap:0.45rem;">
              <strong>${esc(f.label)}</strong>
              <div class="row" style="gap:0.65rem;">
                ${f.steps
                  .map(
                    (s) => `<span class="badge badge-neutral">${esc(s.stage)}: <strong>${s.count}</strong></span>`
                  )
                  .join('<span>→</span>')}
              </div>
            </div>`
            )
            .join('')}
        </div>
      </div>

      <div class="card stack">
        <h2>Acquisition Source Breakdown</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>Source</th><th>Clients</th><th>WA Clicks</th><th>Enquiries</th><th>Consultations</th><th>WA Orders</th><th>Shopify Orders</th></tr>
            </thead>
            <tbody>
              ${overview.sourceBreakdown
                .map(
                  (r) => `
                <tr>
                  <td><strong>${esc(r.source)}</strong></td>
                  <td>${r.clients}</td>
                  <td>${r.whatsappClicks}</td>
                  <td>${r.enquiriesReceived}</td>
                  <td>${r.consultationsCompleted}</td>
                  <td>${r.whatsappOrders}</td>
                  <td>${r.shopifyOrders}</td>
                </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </div>`;
  }

  async function renderSheetsView(activeTab = 'Clients') {
    const res = await api('/api/owner/sheets');
    if (!res.ok) return;
    const data = res.data;
    const rows = data.sections[activeTab] || [];

    $('workspaceBody').innerHTML = `
      <div class="card stack">
        <div class="row-between">
          <div>
            <span class="badge badge-sim">Adapter: ${esc(data.mode)}</span>
            <h1 style="margin-top:0.25rem;">Nine-Section Company Register</h1>
            <p class="muted">Projected from authoritative D1 via durable outbox (keyed by stable record IDs, zero Payments section).</p>
          </div>
          <div class="row">
            <button type="button" id="toggleFailBtn" class="btn ${data.failureSimulated ? 'btn-danger' : 'btn-outline'}">
              ${data.failureSimulated ? 'Disable Simulated Outage' : 'Simulate Sheets Outage'}
            </button>
            <button type="button" id="retryOutboxBtn" class="btn btn-accent">Retry Sync Outbox</button>
          </div>
        </div>

        <div class="row muted" style="font-size:0.82rem;">
          <span>Outbox Synced: <strong>${data.outboxStats.synced || 0}</strong></span>
          <span>Pending: <strong>${data.outboxStats.pending || 0}</strong></span>
          <span>Failed (Retryable): <strong>${data.outboxStats.failed || 0}</strong></span>
        </div>

        <div class="stage-grid">
          ${NINE_SECTIONS.map(
            (s) => `<button type="button" class="stage-pill sheet-tab-btn ${s === activeTab ? 'selected' : ''}" data-tab="${s}">${s} (${(data.sections[s] || []).length})</button>`
          ).join('')}
        </div>

        ${
          rows.length === 0
            ? '<p class="muted">No projected rows in this section yet.</p>'
            : `<div class="table-wrap">
                <table>
                  <thead><tr>${Object.keys(rows[0].row).map((k) => `<th>${esc(k)}</th>`).join('')}</tr></thead>
                  <tbody>
                    ${rows
                      .map(
                        (r) =>
                          `<tr>${Object.values(r.row)
                            .map((v) => `<td>${esc(typeof v === 'object' && v !== null ? JSON.stringify(v) : v ?? '')}</td>`)
                            .join('')}</tr>`
                      )
                      .join('')}
                  </tbody>
                </table>
              </div>`
        }
      </div>`;

    document.querySelectorAll('.sheet-tab-btn').forEach((b) => {
      b.addEventListener('click', () => renderSheetsView(b.getAttribute('data-tab')));
    });

    $('toggleFailBtn').addEventListener('click', async () => {
      await api('/api/owner/sheets/simulate-failure', {
        method: 'POST',
        body: JSON.stringify({ fail: !data.failureSimulated }),
      });
      showAlert(
        !data.failureSimulated
          ? 'Google Sheets outage simulation ENABLED. Subsequent business saves stay safe in D1 and queue in sync_outbox.'
          : 'Google Sheets outage simulation DISABLED. Click "Retry Sync Outbox" to flush cleanly without duplicates.',
        'warn'
      );
      renderSheetsView(activeTab);
    });

    $('retryOutboxBtn').addEventListener('click', async () => {
      const r = await api('/api/owner/sheets/retry', { method: 'POST', body: '{}' });
      if (r.ok) {
        showAlert(`Outbox retry finished: ${r.data.synced} synced, ${r.data.failed} failed.`, r.data.failed > 0 ? 'warn' : 'success');
        renderSheetsView(activeTab);
      }
    });
  }

  async function renderBackupsView() {
    const res = await api('/api/owner/backups');
    const manifests = res.ok ? res.data.manifests || [] : [];

    $('workspaceBody').innerHTML = `
      <div class="card stack">
        <div class="row-between">
          <div>
            <span class="badge badge-sim">AES-256-GCM · Local Encrypted R2 Simulator</span>
            <h1 style="margin-top:0.25rem;">Cold Backup &amp; Recovery</h1>
            <p class="muted">Versioned encrypted historical snapshots. Deleting active or spreadsheet records never erases prior snapshots.</p>
          </div>
          <div class="row">
            <button type="button" id="createBackupBtn" class="btn btn-accent">Generate Encrypted Snapshot</button>
            <button type="button" id="simCorruptBtn" class="btn btn-danger">Simulate Sheets Deletion</button>
          </div>
        </div>

        <div class="stack">
          ${
            manifests.length === 0
              ? '<p class="muted">No backup snapshots yet.</p>'
              : manifests
                  .map(
                    (m) => `
                  <div class="list-item stack" style="gap:0.45rem;">
                    <div class="row-between">
                      <div>
                        <strong class="mono">${m.backup_code}</strong>
                        <span class="badge ${m.status === 'verified' ? 'badge-success' : 'badge-neutral'}" style="margin-left:0.35rem;">${m.status}</span>
                      </div>
                      <span class="muted" style="font-size:0.8rem;">${(m.size_bytes / 1024).toFixed(1)} KB · ${String(m.created_at).slice(0, 19).replace('T', ' ')}</span>
                    </div>
                    <div class="muted" style="font-size:0.78rem;">${esc(m.adapter_label)} · SHA-256: <span class="mono">${String(m.checksum_sha256).slice(0, 18)}…</span></div>
                    <div class="row">
                      <button type="button" class="btn btn-ghost verify-bkp-btn" data-id="${m.id}">Verify Integrity</button>
                      <button type="button" class="btn btn-outline restore-bkp-btn" data-id="${m.id}">Restore Sheets From Snapshot</button>
                    </div>
                  </div>`
                  )
                  .join('')
          }
        </div>
      </div>`;

    $('createBackupBtn').addEventListener('click', async () => {
      const r = await api('/api/owner/backups/create', { method: 'POST', body: '{}' });
      if (r.ok) {
        showAlert(`Created AES-256-GCM snapshot ${r.data.manifest.backupCode} (${r.data.manifest.sizeBytes} bytes).`, 'success');
        renderBackupsView();
      } else showAlert(r.data.error || 'Backup failed.', 'danger');
    });

    $('simCorruptBtn').addEventListener('click', async () => {
      const r = await api('/api/owner/sheets/simulate-corruption', {
        method: 'POST',
        body: JSON.stringify({ section: 'Orders' }),
      });
      if (r.ok) showAlert(r.data.message, 'warn');
    });

    document.querySelectorAll('.verify-bkp-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const r = await api(`/api/owner/backups/${btn.getAttribute('data-id')}/verify`, { method: 'POST', body: '{}' });
        if (r.ok) {
          showAlert(`Integrity VERIFIED for ${r.data.backupCode}! Checksum matches AES-256-GCM decrypted payload.`, 'success');
          renderBackupsView();
        } else showAlert(r.data.error || 'Integrity check failed.', 'danger');
      });
    });

    document.querySelectorAll('.restore-bkp-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const r = await api(`/api/owner/backups/${btn.getAttribute('data-id')}/restore`, { method: 'POST', body: '{}' });
        if (r.ok) {
          showAlert(r.data.message, 'success');
        } else showAlert(r.data.error || 'Restore failed.', 'danger');
      });
    });
  }

  function renderSimLab() {
    $('workspaceBody').innerHTML = `
      <div class="grid-2">
        <form id="simShopifyForm" class="card stack">
          <div>
            <span class="badge badge-shopify">Workflow B · Independent Shopify</span>
            <h2 style="margin-top:0.3rem;">Simulate Shopify Order Webhook</h2>
            <p class="muted">Signs with HMAC-SHA256 and delivers to the independent Shopify pipeline.</p>
          </div>
          <div class="field"><label>Customer Name</label><input id="shName" class="input" value="Amara Okonkwo" /></div>
          <div class="field"><label>Email</label><input id="shEmail" class="input" value="amara.okonkwo@example.test" /></div>
          <div class="field"><label>Phone</label><input id="shPhone" class="input" value="+2348035550101" /></div>
          <div class="field"><label>Garment Title</label><input id="shTitle" class="input" value="Obsidian Sculpted Silk Dress" /></div>
          <div class="field"><label>UTM Source (leave empty for Unknown)</label><input id="shUtm" class="input" placeholder="instagram, tiktok, or empty" /></div>
          <button type="submit" class="btn btn-primary btn-block">Send Signed Shopify Order</button>
        </form>

        <form id="simWaForm" class="card stack">
          <div>
            <span class="badge badge-whatsapp">Workflow A · Meta Cloud API</span>
            <h2 style="margin-top:0.3rem;">Simulate Inbound WhatsApp Message</h2>
            <p class="muted">Signs with Meta X-Hub-Signature-256 and routes through the durable inbox.</p>
          </div>
          <div class="field"><label>Sender Phone</label><input id="swPhone" class="input" value="+2348035550101" /></div>
          <div class="field"><label>Message Body</label><textarea id="swBody" class="textarea">Hello VEGAFLAIR (VGF-C-00001), I would like a burgundy velvet evening gown for a dinner on 2026-12-30.</textarea></div>
          <button type="submit" class="btn btn-accent btn-block">Send Signed WhatsApp Webhook</button>
        </form>
      </div>`;

    $('simShopifyForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const r = await api('/api/dev/simulate-shopify-order', {
        method: 'POST',
        body: JSON.stringify({
          customerName: $('shName').value,
          customerEmail: $('shEmail').value,
          customerPhone: $('shPhone').value,
          garmentTitle: $('shTitle').value,
          utmSource: $('shUtm').value || undefined,
        }),
      });
      if (r.ok) {
        showAlert(
          `Shopify ${r.data.order.shopify_order_number} ingested as ${r.data.order.order_code} (${r.data.unresolvedClient ? 'flagged unresolved for review' : 'matched to client'}).`,
          'success'
        );
      } else showAlert(r.data.error || 'Shopify simulation failed.', 'danger');
    });

    $('simWaForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const r = await api('/api/dev/simulate-whatsapp-inbound', {
        method: 'POST',
        body: JSON.stringify({
          senderPhone: $('swPhone').value,
          messageBody: $('swBody').value,
        }),
      });
      if (r.ok) {
        showAlert(`WhatsApp processed (state: ${r.data.conversation?.state}). Bot reply: "${r.data.botReply}"`, 'success');
      } else showAlert(r.data.error || 'WhatsApp simulation failed.', 'danger');
    });
  }

  // Boot: inspect health to gate simulated-only UI hints & controls truthfully
  (async function bootOwner() {
    const h = await api('/api/health');
    if (h.ok) {
      const sim = Boolean(h.data.simulationMode);
      const hint = $('ownerSimPassHint');
      if (sim && hint) {
        hint.textContent = 'Local simulated prototype only — demo passcode: vegaflair-owner-2026 (strictly disabled outside local simulation).';
        hint.classList.remove('hidden');
      } else if (!sim && $('openSimLabBtn')) {
        $('openSimLabBtn').classList.add('hidden');
      }
    }
    await loadOwnerHome();
  })();
})();
