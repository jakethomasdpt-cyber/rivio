import assert from 'node:assert/strict';
import test from 'node:test';
import type Stripe from 'stripe';
import { boundCardStatus, hostedEventMatches } from './vedaCardSettlement.ts';

const op = {
  organization_id:'org-a', patient_id:'patient-a', invoice_id:'invoice-a', veda_invoice_id:'emr-invoice',
  operation_id:'operation-a', merchant_account_id:'acct_A', amount_cents:800, intent_id:'pi_a',
};
const intent = { id:'pi_a', amount:800, amount_received:800, currency:'usd', status:'succeeded', metadata:{
  operationId:op.operation_id, invoice_id:op.invoice_id, vedaOrganizationId:op.organization_id,
  vedaPatientId:op.patient_id, vedaInvoiceId:op.veda_invoice_id, merchantAccountId:op.merchant_account_id,
} } as unknown as Stripe.PaymentIntent;

test('manual webhook settlement binds account, patient, invoice, operation and exact captured amount', () => {
  assert.equal(boundCardStatus(op,intent),'paid');
  for (const key of Object.keys(intent.metadata)) assert.throws(() => boundCardStatus(op,{...intent, metadata:{...intent.metadata,[key]:'wrong'}}));
  for (const patch of [{ id:'pi_other' },{ amount:2400 },{ amount_received:750 },{ currency:'eur' }]) {
    assert.throws(() => boundCardStatus(op,{ ...intent,...patch }));
  }
});

test('incomplete or processing intents cannot create a receipt or authorize a second attempt', () => {
  for (const status of ['processing','requires_confirmation','requires_action','requires_capture'] as const)
    assert.equal(boundCardStatus(op,{...intent,status}),'processing');
  for (const status of ['canceled','requires_payment_method'] as const)
    assert.equal(boundCardStatus(op,{...intent,status}),'payment_failed');
});

test('hosted events accept only the account and the checkout or intent linked to this invoice', async () => {
  const invoice = { veda_organization_id:'org-a', veda_stripe_merchant:'acct_A',
    stripe_checkout_session_id:'cs_a',stripe_payment_intent_id:null };
  const session = async (id:string) => { assert.equal(id,'cs_a'); return 'pi_a'; };
  assert.equal(await hostedEventMatches('payment_intent.succeeded','pi_a','acct_A',invoice,session),true);
  assert.equal(await hostedEventMatches('checkout.session.completed','cs_a','acct_A',invoice,session),true);
  assert.equal(await hostedEventMatches('payment_intent.payment_failed','pi_b','acct_A',invoice,session),false);
  assert.equal(await hostedEventMatches('checkout.session.completed','cs_b','acct_A',invoice,session),false);
  assert.equal(await hostedEventMatches('payment_intent.succeeded','pi_a','acct_B',invoice,session),false);
  assert.equal(await hostedEventMatches('payment_intent.succeeded','pi_a','platform',invoice,session),false);
});
