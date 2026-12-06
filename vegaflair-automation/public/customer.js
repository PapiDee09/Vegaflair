(() => {
  const $ = (id) => document.getElementById(id);

  let currentClient = null;
  let currentOrders = [];
  let activeAuthTab = 'signin';

  function showAlert(message, type = 'info') {
    const el = $('globalAlert');
    el.className = `alert alert-${type}`;
    el.textContent = message;
    el.classList.remove('hidden');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function clearAlert() {
    $('globalAlert').classList.add('hidden');
  }

  function openModal(html) {
    $('modalContent').innerHTML = html;
    $('modalBackdrop').classList.remove('hidden');
  }

  function closeModal() {
    $('modalBackdrop').classList.add('hidden');
    $('modalContent').innerHTML = '';
  }

  $('modalBackdrop').addEventListener('click', (e) => {
    if (e.target === $('modalBackdrop')) closeModal();
  });

  function formatStatus(status) {
    return String(status || '').replace(/_/g, ' ');
  }

  function stageBadgeClass(status) {
    if (status === 'completed') return 'badge-success';
    if (status === 'cancelled') return 'badge-danger';
    if (status === 'ready_for_fitting' || status === 'ready_for_pickup') return 'badge-accent';
    if (status === 'measurements_required' || status === 'pending') return 'badge-warn';
    return 'badge-neutral';
  }

  async function api(url, options = {}) {
    const res = await fetch(url, {
      credentials: 'same-origin',
      headers: {
        'content-type': 'application/json',
        ...(options.headers || {}),
      },
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  // Capture incoming UTM / referral arrival truthfully
  (async function trackArrival() {
    const params = new URLSearchParams(window.location.search);
    const utmSource = params.get('utm_source') || params.get('source');
    const utmCampaign = params.get('utm_campaign') || params.get('campaign');
    if (utmSource) {
      sessionStorage.setItem('vgf_utm_source', utmSource);
      if (utmCampaign) sessionStorage.setItem('vgf_utm_campaign', utmCampaign);
      await api('/api/attribution/visit', {
        method: 'POST',
        body: JSON.stringify({
          utmSource,
          utmMedium: params.get('utm_medium'),
          utmCampaign,
        }),
      });
    }
  })();

  // Auth Tabs Switching
  document.querySelectorAll('[data-auth-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      clearAlert();
      activeAuthTab = btn.getAttribute('data-auth-tab');
      document.querySelectorAll('[data-auth-tab]').forEach((b) => b.classList.toggle('active', b === btn));
      $('verifyOtpForm').classList.add('hidden');
      $('recoveryForm').classList.add('hidden');

      if (activeAuthTab === 'register') {
        $('signinForm').classList.add('hidden');
        $('registerForm').classList.remove('hidden');
      } else {
        $('registerForm').classList.add('hidden');
        $('signinForm').classList.remove('hidden');
        $('signinHelperText').textContent =
          activeAuthTab === 'claim'
            ? 'Already a VEGAFLAIR atelier client? Enter your permanent Client ID and WhatsApp number to verify ownership and activate your digital profile without losing history.'
            : 'Enter your permanent VEGAFLAIR Client ID and registered WhatsApp number. Ownership is confirmed via a one-time verification code.';
        $('requestOtpBtn').textContent =
          activeAuthTab === 'claim' ? 'Verify & Claim Existing Record' : 'Continue to Verification';
      }
    });
  });

  $('openRecoveryBtn').addEventListener('click', () => {
    clearAlert();
    $('signinForm').classList.add('hidden');
    $('recoveryForm').classList.remove('hidden');
  });

  $('cancelRecoveryBtn').addEventListener('click', () => {
    $('recoveryForm').classList.add('hidden');
    $('signinForm').classList.remove('hidden');
  });

  $('cancelOtpBtn').addEventListener('click', () => {
    $('verifyOtpForm').classList.add('hidden');
    $('signinForm').classList.remove('hidden');
  });

  // Request Sign-in or Claim Verification Code
  $('signinForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAlert();
    const clientCode = $('signinClientCode').value.trim();
    const whatsappPhone = $('signinPhone').value.trim();
    const btn = $('requestOtpBtn');
    btn.disabled = true;

    const { ok, data } = await api('/api/auth/request-verification', {
      method: 'POST',
      body: JSON.stringify({ clientCode, whatsappPhone, purpose: activeAuthTab === 'claim' ? 'claim' : 'signin' }),
    });
    btn.disabled = false;

    if (!ok) {
      showAlert(data.error || 'Could not initiate verification.', data.code === 'REVIEW_REQUIRED' ? 'warn' : 'danger');
      return;
    }

    showVerificationStep(data.claim);
  });

  function showVerificationStep(claim) {
    $('signinForm').classList.add('hidden');
    $('registerForm').classList.add('hidden');
    $('verifyOtpForm').classList.remove('hidden');
    $('verifyClaimId').value = claim.claimId;
    $('otpNoticeText').textContent = `${claim.simulationLabel}. Code bound to ${claim.claimantPhoneMasked} (Client ID ${claim.clientCode}).`;
    $('demoOtpDisplay').textContent = claim.demoOtpPreview
      ? `Prototype Demo OTP: ${claim.demoOtpPreview}`
      : 'Check your WhatsApp for the 6-digit verification code.';
    $('verifyOtpCode').value = claim.demoOtpPreview || '';
    $('verifyOtpCode').focus();
  }

  // Verify OTP & Enter Dashboard
  $('verifyOtpForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAlert();
    const claimId = $('verifyClaimId').value;
    const verificationCode = $('verifyOtpCode').value.trim();
    const { ok, data } = await api('/api/auth/verify', {
      method: 'POST',
      body: JSON.stringify({ claimId, verificationCode }),
    });
    if (!ok) {
      showAlert(data.error || 'Verification failed.', 'danger');
      return;
    }
    showAlert(
      data.activatedFromImported
        ? `Welcome to VEGAFLAIR, ${data.client.fullName}! Your historical record (${data.client.clientCode}) is now activated.`
        : `Welcome back, ${data.client.fullName}.`,
      'success'
    );
    await loadCustomerDashboard();
  });

  // New Client Registration
  $('registerForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAlert();
    const payload = {
      fullName: $('regName').value.trim(),
      whatsappPhone: $('regPhone').value.trim(),
      email: $('regEmail').value.trim() || null,
      location: $('regLocation').value.trim() || null,
      clothingInterest: $('regInterest').value || null,
      occasion: $('regOccasion').value.trim() || null,
      eventDate: $('regEventDate').value || null,
      contactPermission: $('regContactPerm').checked,
      privacyAccepted: $('regPrivacy').checked,
      acquisitionSource: sessionStorage.getItem('vgf_utm_source') || $('regSource').value,
      campaignId: sessionStorage.getItem('vgf_utm_campaign') || null,
    };

    const { ok, data } = await api('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    if (!ok) {
      showAlert(data.error || 'Registration could not be completed.', 'danger');
      return;
    }

    if (data.outcome === 'existing_record_recognized' && data.claim) {
      showAlert(data.message, 'info');
      showVerificationStep(data.claim);
      return;
    }

    if (data.outcome === 'already_registered') {
      showAlert(`${data.message} Your Client ID is ${data.clientCode}.`, 'info');
      $('signinClientCode').value = data.clientCode;
      $('signinPhone').value = payload.whatsappPhone;
      document.querySelector('[data-auth-tab="signin"]').click();
      return;
    }

    if (data.outcome === 'review_required') {
      showAlert(data.message, 'warn');
      return;
    }

    showAlert(
      `Profile created! Your permanent VEGAFLAIR Client ID is ${data.client.clientCode}.`,
      'success'
    );
    await loadCustomerDashboard();
  });

  // Account Recovery
  $('recoveryForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAlert();
    const { ok, data } = await api('/api/auth/recovery', {
      method: 'POST',
      body: JSON.stringify({
        clientCode: $('recClientCode').value.trim(),
        fullName: $('recName').value.trim(),
        newWhatsappPhone: $('recNewPhone').value.trim(),
      }),
    });
    if (!ok) {
      showAlert(data.error || 'Could not submit recovery request.', 'danger');
      return;
    }
    showAlert(data.message, 'info');
    $('recoveryForm').classList.add('hidden');
    $('signinForm').classList.remove('hidden');
  });

  // Render Orders List
  function renderOrders(list) {
    const container = $('ordersList');
    if (!list || list.length === 0) {
      container.innerHTML = `
        <div class="list-item" style="text-align:center;padding:1.6rem 1rem;">
          <p class="serif" style="font-size:1.3rem;">No orders recorded yet</p>
          <p class="muted" style="margin-top:0.3rem;">
            Start a bespoke enquiry on WhatsApp or explore ready-to-wear pieces on the VEGAFLAIR Shopify storefront.
          </p>
        </div>`;
      return;
    }

    container.innerHTML = list
      .map((o) => {
        const chBadge =
          o.orderChannel === 'shopify'
            ? `<span class="badge badge-shopify">Shopify ${o.shopifyOrderNumber || ''}</span>`
            : o.orderChannel === 'whatsapp'
              ? `<span class="badge badge-whatsapp">WhatsApp Couture</span>`
              : `<span class="badge badge-neutral">Atelier Direct</span>`;

        return `
          <div class="list-item stack" style="gap:0.45rem;">
            <div class="row-between">
              <strong class="mono">${o.orderCode}</strong>
              <div class="row" style="gap:0.35rem;">
                ${chBadge}
                <span class="badge ${stageBadgeClass(o.productionStatus)}">${formatStatus(o.productionStatus)}</span>
              </div>
            </div>
            <div>
              <div style="font-weight:500;">${o.garmentCategory}</div>
              ${o.garmentDescription ? `<p class="muted">${o.garmentDescription}</p>` : ''}
            </div>
            <div class="row-between muted" style="font-size:0.8rem;">
              <span>Recorded: ${String(o.orderDate || '').slice(0, 10)}</span>
              <span>${o.expectedDate ? `Expected: ${o.expectedDate}` : 'Date TBC'}</span>
            </div>
            ${
              o.nextFittingDate
                ? `<div class="muted" style="font-size:0.8rem;color:var(--accent-deep);">Fitting: ${o.nextFittingDate} (${formatStatus(o.fittingStatus)})</div>`
                : ''
            }
          </div>`;
      })
      .join('');
  }

  async function loadCustomerDashboard() {
    const { ok, data } = await api('/api/customer/me');
    if (!ok) {
      currentClient = null;
      $('dashboardView').classList.add('hidden');
      $('authView').classList.remove('hidden');
      return;
    }

    currentClient = data.client;
    currentOrders = data.orders || [];

    $('authView').classList.add('hidden');
    $('dashboardView').classList.remove('hidden');

    $('dashClientName').textContent = data.client.fullName;
    $('dashClientCode').textContent = data.client.clientCode;
    $('dashContactSummary').textContent = [
      data.client.whatsappPhoneMasked,
      data.client.email,
      data.client.location,
    ]
      .filter(Boolean)
      .join(' · ');
    $('dashOrderCount').textContent = String(data.orderCount ?? 0);
    $('actionStorefrontLink').href = data.shopifyStorefrontUrl || 'https://shop.vegaflair.com';

    renderOrders(currentOrders);

    if (data.appointments && data.appointments.length > 0) {
      $('appointmentsCard').classList.remove('hidden');
      $('appointmentsList').innerHTML = data.appointments
        .map(
          (a) => `
          <div class="list-item row-between">
            <div>
              <strong style="text-transform:capitalize;">${a.appointment_type}</strong>
              <span class="mono muted" style="margin-left:0.4rem;">${a.appointment_code}</span>
              <div class="muted" style="font-size:0.82rem;">Date: ${a.confirmed_date || a.requested_date}</div>
            </div>
            <span class="badge ${a.appointment_status === 'confirmed' ? 'badge-success' : 'badge-warn'}">${a.appointment_status}</span>
          </div>`
        )
        .join('');
    } else {
      $('appointmentsCard').classList.add('hidden');
    }
  }

  // Order Search toggle & server-side search
  $('toggleOrderSearchBtn').addEventListener('click', () => {
    const bar = $('orderSearchBar');
    bar.classList.toggle('hidden');
    if (!bar.classList.contains('hidden')) {
      $('orderSearchInput').focus();
      $('ordersSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });

  $('orderSearchInput').addEventListener('input', async (e) => {
    const q = e.target.value.trim();
    const { ok, data } = await api(`/api/customer/orders?q=${encodeURIComponent(q)}`);
    if (ok) renderOrders(data.orders || []);
  });

  // Sign Out
  $('actionSignOutBtn').addEventListener('click', async () => {
    await api('/api/auth/signout', { method: 'POST' });
    currentClient = null;
    $('dashboardView').classList.add('hidden');
    $('authView').classList.remove('hidden');
    showAlert('You have been securely signed out of VEGAFLAIR.', 'info');
  });

  // WhatsApp Action Helper (Enquiries & Consultations OR Appointments & Fittings)
  async function startWhatsAppWorkflow(workflowType) {
    const init = await api('/api/whatsapp/initiate', {
      method: 'POST',
      body: JSON.stringify({ workflowType }),
    });
    if (!init.ok) {
      showAlert(init.data.error || 'Could not initiate WhatsApp interaction.', 'danger');
      return;
    }

    const { conversationId, interactionRef, whatsappUrl, prefilledMessage } = init.data;
    const isAppt = workflowType === 'appointment_fitting';

    const orderOptions = currentOrders
      .map((o) => `<option value="${o.orderCode}">${o.orderCode} — ${o.garmentCategory}</option>`)
      .join('');

    openModal(`
      <div class="stack">
        <div class="row-between">
          <div>
            <span class="badge badge-sim">Simulated WhatsApp Cloud API</span>
            <h2 style="margin-top:0.3rem;">${isAppt ? 'Book Appointments & Fittings' : 'Enquiries & Consultations'}</h2>
          </div>
          <button type="button" class="btn btn-ghost" id="closeWaModalBtn">Close</button>
        </div>

        <div class="alert alert-info" style="margin:0;">
          <strong>Interaction Ref: <span class="mono">${interactionRef}</span></strong><br/>
          Click recorded as <code>initiated</code> only. Sending a message below routes through the real HMAC-SHA256 Meta webhook receiver.
        </div>

        <div class="row">
          <a href="${whatsappUrl}" target="_blank" rel="noopener noreferrer" class="btn btn-outline" style="flex:1;">Open Real WhatsApp Link ↗</a>
        </div>

        <div id="waChatThread" class="chat-thread">
          <div class="chat-bubble chat-outbound">VEGAFLAIR Concierge ready (${interactionRef}). Send a simulated message below to begin.</div>
        </div>

        ${
          isAppt
            ? `<div class="grid-2">
                <div class="field" style="margin:0;">
                  <label>Quick Request Type</label>
                  <select id="waApptType" class="select">
                    <option value="fitting">Fitting (links existing order)</option>
                    <option value="consultation">Atelier Consultation</option>
                    <option value="pickup">Garment Pickup</option>
                  </select>
                </div>
                <div class="field" style="margin:0;">
                  <label>Existing Order (Optional)</label>
                  <select id="waApptOrder" class="select">
                    <option value="">No existing order</option>
                    ${orderOptions}
                  </select>
                </div>
              </div>`
            : `<div class="row" style="gap:0.4rem;">
                <button type="button" class="btn btn-ghost wa-quick-btn" data-msg="Hello VEGAFLAIR (${currentClient?.clientCode || ''}), Ref: ${interactionRef}. I would like an emerald silk evening gown for a gala on 2026-12-29.">1. Send Bespoke Enquiry</button>
                <button type="button" class="btn btn-ghost wa-quick-btn" data-msg="CONFIRM ORDER — please proceed with the emerald silk evening gown summary. Ref: ${interactionRef}">2. Confirm Order Summary</button>
                <button type="button" class="btn btn-ghost wa-quick-btn" data-msg="Just browsing for now, no order today. Ref: ${interactionRef}">Close Without Order</button>
              </div>`
        }

        <form id="waSendForm" class="row" style="align-items:stretch;">
          <input id="waMsgInput" class="input" style="flex:1;" value="${isAppt ? '' : prefilledMessage.replace(/"/g, '&quot;')}" placeholder="Type a simulated WhatsApp message..." required />
          <button type="submit" class="btn btn-accent">Send</button>
        </form>

        <div id="waStateFooter" class="row-between muted" style="font-size:0.8rem;">
          <span>Conversation state: <strong id="waStateLabel">initiated</strong></span>
          <a href="/owner" style="color:var(--accent-deep);font-weight:500;">Accept Order in Owner Atelier →</a>
        </div>
      </div>
    `);

    $('closeWaModalBtn').addEventListener('click', () => {
      closeModal();
      loadCustomerDashboard();
    });

    if (isAppt) {
      const buildApptMsg = () => {
        const type = $('waApptType').value;
        const ord = $('waApptOrder').value;
        const targetDate = new Date(Date.now() + 4 * 86400_000).toISOString().slice(0, 10);
        $('waMsgInput').value = `Hello VEGAFLAIR (${currentClient?.clientCode || ''}), I would like to book a ${type} on ${targetDate}${ord ? ` for order ${ord}` : ''}. Ref: ${interactionRef}`;
      };
      buildApptMsg();
      $('waApptType').addEventListener('change', buildApptMsg);
      $('waApptOrder').addEventListener('change', buildApptMsg);
    }

    document.querySelectorAll('.wa-quick-btn').forEach((b) => {
      b.addEventListener('click', () => {
        $('waMsgInput').value = b.getAttribute('data-msg');
      });
    });

    $('waSendForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const bodyText = $('waMsgInput').value.trim();
      if (!bodyText) return;
      const thread = $('waChatThread');
      thread.insertAdjacentHTML('beforeend', `<div class="chat-bubble chat-inbound">${escapeHtml(bodyText)}</div>`);
      $('waMsgInput').value = '';
      thread.scrollTop = thread.scrollHeight;

      const res = await api('/api/dev/simulate-whatsapp-inbound', {
        method: 'POST',
        body: JSON.stringify({
          senderPhone: currentClient?.whatsappPhoneE164 || '+2348035550101',
          messageBody: bodyText,
        }),
      });

      if (res.ok) {
        const reply = res.data.botReply || 'Message received.';
        thread.insertAdjacentHTML('beforeend', `<div class="chat-bubble chat-outbound">${escapeHtml(reply)}</div>`);
        if (res.data.conversation?.state) {
          $('waStateLabel').textContent = res.data.conversation.state;
        }
      } else {
        thread.insertAdjacentHTML('beforeend', `<div class="chat-bubble chat-outbound" style="color:var(--danger);">${escapeHtml(res.data.error || 'Webhook rejected')}</div>`);
      }
      thread.scrollTop = thread.scrollHeight;
    });
  }

  $('actionEnquiryBtn').addEventListener('click', () => startWhatsAppWorkflow('enquiry_consultation'));
  $('actionAppointmentBtn').addEventListener('click', () => startWhatsAppWorkflow('appointment_fitting'));

  // Simulate independent Shopify Storefront Order for current client
  $('simShopifyFromDashBtn').addEventListener('click', async () => {
    if (!currentClient) return;
    const res = await api('/api/dev/simulate-shopify-order', {
      method: 'POST',
      body: JSON.stringify({
        customerName: currentClient.fullName,
        customerEmail: currentClient.email,
        customerPhone: currentClient.whatsappPhoneE164,
        clientCode: currentClient.clientCode,
        garmentTitle: 'Sculpted Champagne Satin Midi Dress',
        garmentType: 'Storefront Ready-to-Wear',
        variantTitle: 'Champagne / Size M',
        utmSource: 'instagram',
        utmCampaign: 'ig_storefront_drop_2026',
      }),
    });
    if (res.ok && res.data.order) {
      showAlert(
        `Simulated independent Shopify order ${res.data.order.shopify_order_number} ingested! New VEGAFLAIR Order ID: ${res.data.order.order_code} (separate from WhatsApp orders).`,
        'success'
      );
      await loadCustomerDashboard();
    } else {
      showAlert(res.data.error || 'Failed to simulate Shopify order.', 'danger');
    }
  });

  // Prototype Demo Role Switcher Modal (8 demonstration roles)
  $('openDemoRolesBtn').addEventListener('click', async () => {
    const { ok, data } = await api('/api/dev/personas');
    if (!ok) {
      showAlert('Demo switcher is unavailable.', 'warn');
      return;
    }

    const cards = (data.personas || [])
      .map((p) => {
        const roleTag =
          p.account_state === 'unclaimed'
            ? 'Imported Unclaimed'
            : p.account_state === 'claim_pending'
              ? 'Pending Verification'
              : p.account_state === 'review_required'
                ? 'Unresolved / Review'
                : Number(p.order_count) > 1
                  ? `Active · ${p.order_count} Orders`
                  : Number(p.order_count) === 0
                    ? 'Active · 0 Orders'
                    : `Active · ${p.order_count} Order`;
        return `
          <button type="button" class="list-item list-item-clickable row-between demo-persona-btn" data-code="${p.client_code}" style="width:100%;text-align:left;">
            <div>
              <strong>${escapeHtml(p.full_name)}</strong>
              <span class="mono muted" style="margin-left:0.4rem;">${p.client_code}</span>
              <div class="muted" style="font-size:0.78rem;">${p.whatsapp_phone_e164 || 'No phone on file'} · Source: ${p.first_acquisition_source}</div>
            </div>
            <span class="badge ${p.account_state === 'active' ? 'badge-success' : p.account_state === 'review_required' ? 'badge-danger' : 'badge-warn'}">${roleTag}</span>
          </button>`;
      })
      .join('');

    openModal(`
      <div class="stack">
        <div class="row-between">
          <div>
            <span class="badge badge-sim">Prototype Dev Tool</span>
            <h2 style="margin-top:0.25rem;">Inspect Demonstration Roles</h2>
          </div>
          <button type="button" class="btn btn-ghost" id="closeRolesBtn">Close</button>
        </div>
        <p class="muted">Synthetic fictional records only. Active clients sign in directly; unclaimed/pending profiles pre-fill the real ownership verification flow.</p>
        <div class="stack">${cards}</div>
        <a href="/owner" class="btn btn-primary btn-block">Switch to VEGAFLAIR Owner Atelier →</a>
      </div>
    `);

    $('closeRolesBtn').addEventListener('click', closeModal);
    document.querySelectorAll('.demo-persona-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const clientCode = btn.getAttribute('data-code');
        const res = await api('/api/dev/assume-persona', {
          method: 'POST',
          body: JSON.stringify({ role: 'customer', clientCode }),
        });
        closeModal();
        if (!res.ok) {
          showAlert(res.data.error || 'Could not switch persona.', 'danger');
          return;
        }
        if (res.data.requiresVerification) {
          await api('/api/auth/signout', { method: 'POST' });
          await loadCustomerDashboard();
          document.querySelector('[data-auth-tab="claim"]').click();
          $('signinClientCode').value = res.data.client.clientCode;
          $('signinPhone').value = res.data.client.whatsappPhoneE164 || '';
          showAlert(res.data.demoHint, 'info');
          return;
        }
        showAlert(`Switched to synthetic client ${res.data.client.fullName} (${res.data.client.clientCode}).`, 'success');
        await loadCustomerDashboard();
      });
    });
  });

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // Boot: hide simulated-only controls when backend is not in simulated local mode
  (async function bootCustomer() {
    const h = await api('/api/health');
    if (h.ok && !h.data.simulationMode) {
      $('openDemoRolesBtn')?.classList.add('hidden');
      $('simShopifyFromDashBtn')?.classList.add('hidden');
    }
    await loadCustomerDashboard();
  })();
})();
