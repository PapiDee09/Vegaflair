import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeNigerianPhone } from '../src/utils/phone.js';
import {
  importExistingClient,
  initiateClientClaimOrSignIn,
  registerCustomer,
  verifyClaimAndCreateSession,
} from '../src/services/identity.js';
import { createDirectAtelierOrder } from '../src/services/owner.js';
import { createTestHarness } from './test-helper.js';

describe('Identity, Claiming, Phone Normalization & Authorization', () => {
  it('normalizes Nigerian domestic and international phone formats and rejects invalid numbers', () => {
    assert.equal(normalizeNigerianPhone('0803 555 0101').e164, '+2348035550101');
    assert.equal(normalizeNigerianPhone('8035550101').e164, '+2348035550101');
    assert.equal(normalizeNigerianPhone('+234 803-555-0101').e164, '+2348035550101');
    assert.equal(normalizeNigerianPhone('23408035550101').e164, '+2348035550101');
    assert.equal(normalizeNigerianPhone('002348095550102').e164, '+2348095550102');
    assert.equal(normalizeNigerianPhone('12345').valid, false);
    assert.equal(normalizeNigerianPhone('0803-ABC-0101').valid, false);
  });

  it('creates new customer with unique Client ID and prevents duplicate re-registration', async () => {
    const h = await createTestHarness();
    try {
      const r1 = await registerCustomer(h.env, {
        fullName: 'Sade Williams',
        whatsappPhone: '0803 111 2233',
        email: 'sade@example.test',
        clothingInterest: 'Evening Gown',
        occasion: 'Gala',
        contactPermission: true,
        privacyAccepted: true,
        acquisitionSource: 'instagram',
      });
      assert.equal(r1.ok, true);
      if (r1.ok && r1.outcome === 'created') {
        assert.match(r1.client.clientCode, /^VGF-C-\d{5}$/);
      } else {
        assert.fail('Expected created outcome');
      }

      // Repeat registration with same person -> must NOT duplicate
      const r2 = await registerCustomer(h.env, {
        fullName: 'Sade Williams',
        whatsappPhone: '+2348031112233',
        contactPermission: true,
        privacyAccepted: true,
      });
      assert.equal(r2.ok, true);
      if (r2.ok) {
        assert.equal(r2.outcome, 'already_registered');
        assert.equal(r2.clientCode, r1.client.clientCode);
      }

      const countRow = await h.env.DB.prepare('SELECT COUNT(*) as cnt FROM clients').first<{ cnt: number }>();
      assert.equal(countRow?.cnt, 1);
    } finally {
      h.close();
    }
  });

  it('recognizes imported unclaimed client during registration and activates without duplicating Client ID', async () => {
    const h = await createTestHarness();
    try {
      const imp = await importExistingClient(h.env, {
        clientCode: 'VGF-C-00042',
        fullName: 'Zainab Bello',
        whatsappPhone: '08095550102',
        importSource: 'legacy_book',
      });
      assert.equal(imp.ok, true);
      if (!imp.ok) assert.fail();
      assert.equal(imp.client.account_state, 'unclaimed');

      // Duplicate import check
      const dupImp = await importExistingClient(h.env, {
        fullName: 'Zainab Bello',
        whatsappPhone: '+2348095550102',
      });
      assert.equal(dupImp.ok, true);
      if (dupImp.ok) assert.equal(dupImp.deduplicated, true);

      // Customer attempts new registration -> system recognizes existing VGF-C-00042!
      const reg = await registerCustomer(h.env, {
        fullName: 'Zainab Bello',
        whatsappPhone: '0809 555 0102',
        contactPermission: true,
        privacyAccepted: true,
      });
      assert.equal(reg.ok, true);
      if (!reg.ok || reg.outcome !== 'existing_record_recognized' || !reg.claim) {
        assert.fail('Expected existing_record_recognized with claim challenge');
      }
      assert.equal(reg.clientCode, 'VGF-C-00042');
      assert.equal(reg.claim.receivingWaId, '2348090000100');

      // Verify OTP activates VGF-C-00042
      const verify = await verifyClaimAndCreateSession(h.env, {
        claimId: reg.claim.claimId,
        verificationCode: reg.claim.demoOtpPreview!,
      });
      assert.equal(verify.ok, true);
      if (verify.ok) {
        assert.equal(verify.activatedFromImported, true);
        assert.equal(verify.client.clientCode, 'VGF-C-00042');
        assert.equal(verify.client.accountState, 'active');
      }

      // Ensure still only ONE client row
      const countRow = await h.env.DB.prepare('SELECT COUNT(*) as cnt FROM clients').first<{ cnt: number }>();
      assert.equal(countRow?.cnt, 1);
    } finally {
      h.close();
    }
  });

  it('rejects wrong-number claim attempts, handles expired claims, repeated claim requests, and prevents concurrent activation', async () => {
    const h = await createTestHarness();
    try {
      await importExistingClient(h.env, {
        clientCode: 'VGF-C-00050',
        fullName: 'Chidinma Nwosu',
        whatsappPhone: '08055550104',
      });

      // Wrong phone attempting to claim someone else's Client ID
      const wrong = await initiateClientClaimOrSignIn(h.env, {
        clientCode: 'VGF-C-00050',
        whatsappPhone: '08039998888',
        purpose: 'claim',
      });
      assert.equal(wrong.ok, false);
      if (!wrong.ok) assert.equal(wrong.status, 401);

      // Expired claim handling
      const expChallenge = await initiateClientClaimOrSignIn(h.env, {
        clientCode: 'VGF-C-00050',
        whatsappPhone: '08055550104',
        customTtlMs: -1000, // already expired
      });
      assert.equal(expChallenge.ok, true);
      if (!expChallenge.ok) assert.fail();

      const expVerify = await verifyClaimAndCreateSession(h.env, {
        claimId: expChallenge.claim.claimId,
        verificationCode: expChallenge.claim.demoOtpPreview!,
      });
      assert.equal(expVerify.ok, false);
      if (!expVerify.ok) assert.equal(expVerify.status, 410);

      // Valid claim + repeated claim request reuses pending claim row cleanly
      const c1 = await initiateClientClaimOrSignIn(h.env, {
        clientCode: 'VGF-C-00050',
        whatsappPhone: '08055550104',
      });
      const c2 = await initiateClientClaimOrSignIn(h.env, {
        clientCode: 'VGF-C-00050',
        whatsappPhone: '+2348055550104',
      });
      assert.equal(c1.ok, true);
      assert.equal(c2.ok, true);
      if (!c1.ok || !c2.ok) assert.fail();
      assert.equal(c2.replayed, true);
      assert.equal(c1.claim.claimId, c2.claim.claimId);

      // Atomic activation: two concurrent verification calls with the same OTP -> exactly ONE succeeds!
      const [v1, v2] = await Promise.all([
        verifyClaimAndCreateSession(h.env, {
          claimId: c2.claim.claimId,
          verificationCode: c2.claim.demoOtpPreview!,
        }),
        verifyClaimAndCreateSession(h.env, {
          claimId: c2.claim.claimId,
          verificationCode: c2.claim.demoOtpPreview!,
        }),
      ]);
      const successes = [v1, v2].filter((r) => r.ok);
      const failures = [v1, v2].filter((r) => !r.ok);
      assert.equal(successes.length, 1);
      assert.equal(failures.length, 1);
    } finally {
      h.close();
    }
  });

  it('supports shared phone numbers and flags ambiguous or phoneless imported records for review', async () => {
    const h = await createTestHarness();
    try {
      // Shared phone number: Ngozi Eze & Kemi Eze
      const r1 = await registerCustomer(h.env, {
        fullName: 'Ngozi Eze',
        whatsappPhone: '08185550106',
        contactPermission: true,
        privacyAccepted: true,
      });
      const r2 = await registerCustomer(h.env, {
        fullName: 'Kemi Eze',
        whatsappPhone: '+2348185550106',
        contactPermission: true,
        privacyAccepted: true,
      });
      assert.equal(r1.ok && r1.outcome === 'created', true);
      assert.equal(r2.ok && r2.outcome === 'created', true);
      if (r1.ok && r1.outcome === 'created' && r2.ok && r2.outcome === 'created') {
        assert.notEqual(r1.client.clientCode, r2.client.clientCode);
      }

      // Imported record without a phone number -> matching name triggers review_required
      await importExistingClient(h.env, {
        clientCode: 'VGF-C-00099',
        fullName: 'Folake Balogun',
        whatsappPhone: null,
      });
      const r3 = await registerCustomer(h.env, {
        fullName: 'Folake Balogun',
        whatsappPhone: '08025550199',
        contactPermission: true,
        privacyAccepted: true,
      });
      assert.equal(r3.ok, true);
      if (r3.ok) assert.equal(r3.outcome, 'review_required');
    } finally {
      h.close();
    }
  });

  it('enforces server-side authorization and prevents cross-customer order access or measurement leaks', async () => {
    const h = await createTestHarness();
    try {
      const cA = await registerCustomer(h.env, {
        fullName: 'Client Alpha',
        whatsappPhone: '08031110001',
        contactPermission: true,
        privacyAccepted: true,
      });
      const cB = await registerCustomer(h.env, {
        fullName: 'Client Beta',
        whatsappPhone: '08031110002',
        contactPermission: true,
        privacyAccepted: true,
      });
      if (!cA.ok || cA.outcome !== 'created' || !cB.ok || cB.outcome !== 'created') assert.fail();

      const clientARow = await h.env.DB
        .prepare('SELECT id FROM clients WHERE client_code = ?')
        .bind(cA.client.clientCode)
        .first<{ id: string }>();

      const ordA = await createDirectAtelierOrder(h.env, {
        clientId: clientARow!.id,
        ownerId: 'owner-test',
        garmentCategory: 'Evening Gown',
        internalNotes: 'CONFIDENTIAL OWNER NOTE',
      });
      if (!ordA.ok) assert.fail();

      // Unauthenticated request rejected
      const unauth = await h.request('/api/customer/me');
      assert.equal(unauth.status, 401);

      // Client A sees their own order, WITHOUT internalNotes or measurements
      const meA = await h.request('/api/customer/me', {
        headers: { authorization: `Bearer ${cA.sessionToken}` },
      });
      assert.equal(meA.status, 200);
      assert.equal(meA.json.orderCount, 1);
      assert.equal(meA.text.includes('CONFIDENTIAL OWNER NOTE'), false);
      assert.equal('measurements' in meA.json, false);

      // Client B CANNOT fetch Client A's order by Order ID!
      const cross = await h.request(`/api/customer/orders/${ordA.order.order_code}`, {
        headers: { authorization: `Bearer ${cB.sessionToken}` },
      });
      assert.equal(cross.status, 404);
    } finally {
      h.close();
    }
  });
});
