import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isPhysicalTherapy365Workspace } from './vedaWorkspace.ts';

test('Physical Therapy 365 workspace gate accepts the legal PT365 workspace name', () => {
  assert.equal(isPhysicalTherapy365Workspace('PHYSICAL THERAPY 365 LLC'), true);
  assert.equal(isPhysicalTherapy365Workspace('Physical Therapy 365'), true);
});

test('Physical Therapy 365 workspace gate rejects unrelated workspaces', () => {
  assert.equal(isPhysicalTherapy365Workspace('Another Therapy Clinic LLC'), false);
  assert.equal(isPhysicalTherapy365Workspace('Physical Therapy 364 LLC'), false);
});

test('Veda manual card charge endpoint uses HMAC auth, idempotency, Stripe, and callbacks', () => {
  const route = readFileSync('src/app/api/veda/payments/charge/route.ts', 'utf8');
  assert.match(route, /authenticateVedaRequest\(request\)/);
  const charge = readFileSync('src/lib/vedaCardCharge.ts','utf8');
  assert.match(charge, /resolveVedaMerchantTenant/);
  assert.match(charge, /getMerchantReadiness/);
  assert.match(charge, /stripe.paymentMethods.retrieve/);
  assert.doesNotMatch(charge, /stripe.paymentMethods.create/);
  assert.match(charge, /stripe.paymentIntents.create/);
  assert.match(charge, /stripe.paymentIntents.confirm/);
  assert.match(charge, /public.veda_card_operations/);
  assert.match(charge, /emitVedaInvoiceEvent/);
  assert.doesNotMatch(charge, /Resend/);
});
