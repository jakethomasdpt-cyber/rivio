import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import type Stripe from 'stripe';
import { parseRefundRequest, refundVedaCardPayment, type RefundRequest } from './vedaCardRefund.ts';

const request = {
  rivioInvoiceId: 'de198c8a-00ea-4e55-8242-18f4aadb3b71', processorPaymentId: 'pi_original',
  vedaPatientId: 'patient', vedaInvoiceId: 'invoice', vedaOrganizationId: 'org', idempotencyKey: 'staff-action-1', amountCents: 750,
};

function fixture() {
  const invoice = { id: request.rivioInvoiceId, user_id: 'clinic', veda_organization_id: 'org', veda_patient_id: 'patient',
    veda_invoice_id: 'invoice', stripe_payment_intent_id: 'pi_original', stripe_checkout_session_id: 'cs_original' };
  const session = { metadata: { invoice_id: invoice.id }, payment_status: 'paid', payment_intent: 'pi_original' };
  const charge = { id: 'ch_paid', paid: true, captured: true, currency: 'usd', amount_captured: 1000, amount_refunded: 0,
    payment_intent: 'pi_original', payment_method_details: { type: 'card' } };
  const intent = { id: 'pi_original', metadata: { invoice_id: invoice.id }, latest_charge: charge, status: 'succeeded' };
  const refunds: { id: string; amount: number; charge: string; status: string; currency: string; metadata: Record<string, string> }[] = [];
  const flags = { lostResponse: false, nextStatus: 'succeeded' };
  const stripe = {
    checkout: { sessions: { retrieve: async (id: string) => { assert.equal(id, 'cs_original'); return session; } } },
    paymentIntents: { retrieve: async (id: string) => { assert.equal(id, intent.id); return intent; } },
    refunds: {
      list: async function* ({charge}: {charge: string}) { yield* refunds.filter(r => r.charge === charge); },
      retrieve: async (id: string) => refunds.find(r => r.id === id),
      create: async (params: {amount: number; charge: string; metadata: Record<string,string>}, options: {idempotencyKey: string}) => {
        assert.equal(options.idempotencyKey, 'veda-refund:' + params.metadata.veda_refund_operation);
        assert.equal(params.charge, charge.id);
        const refund = { ...params, id: 're_' + (refunds.length + 1), status: flags.nextStatus, currency: 'usd' };
        refunds.push(refund);
        charge.amount_refunded += params.amount;
        if (flags.lostResponse) { flags.lostResponse = false; throw new Error('Timed out'); }
        return refund;
      },
    },
  } as unknown as Stripe;
  const ops = new Map<string, {id: string; response_body: Record<string, unknown>}>();
  const events: unknown[] = [];
  const client = { release() {}, async query(sql: string, args: string[] = []) {
    if (sql.startsWith('SELECT *')) return { rows: [invoice] };
    if (sql.includes('FROM public.payment_attempts')) return { rowCount: 0 };
    if (sql.includes('INSERT INTO public.idempotency_keys')) {
      if (!ops.has(args[1])) ops.set(args[1], { id: String(ops.size + 1), response_body: { fingerprint: args[2] } });
      return { rows: [ops.get(args[1])] };
    }
    const op = [...ops.values()].find(op => op.id === args[0]);
    if (sql.includes('SELECT response_body')) return { rows: [op] };
    if (sql.includes('UPDATE public.idempotency_keys')) op!.response_body = args[1] as unknown as Record<string, unknown>;
    if (sql.includes('INSERT INTO public.invoice_events')) events.push(args[1]);
    return { rows: [] };
  } };
  const pool = { connect: async () => client } as unknown as Pool;
  const run = (changes: Partial<RefundRequest> = {}, user = 'clinic') => refundVedaCardPayment(pool, stripe, user, { ...request, ...changes });
  return { flags, intent, charge, session, refunds, events, ops, run };
}

test('binds the idempotency key to the signed body and validates cents and provider IDs', () => {
  assert.deepEqual(parseRefundRequest(request, request.idempotencyKey), request);
  assert.throws(() => parseRefundRequest(request, 'different'), /idempotency/);
  for (const amountCents of [0, -1, 1.1, '100', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => parseRefundRequest({ ...request, amountCents }, request.idempotencyKey), /amountCents/);
  }
  assert.throws(() => parseRefundRequest({ ...request, processorPaymentId: 'cus_wrong' }, request.idempotencyKey), /original/);
});

test('checks linked organization, patient, invoice, payment and card funding before refunding', async () => {
  const f = fixture();
  await assert.rejects(f.run({}, 'other'), /patient/);
  for (const field of ['vedaPatientId', 'vedaInvoiceId', 'vedaOrganizationId']) await assert.rejects(f.run({[field]: 'other'}), /patient/);
  await assert.rejects(f.run({processorPaymentId: 'pi_wrong'}), /payment not found/);
  f.charge.payment_method_details.type = 'us_bank_account';
  await assert.rejects(f.run(), { code: 'refund_rejected' });
  assert.equal(f.refunds.length, 0);
});

test('handles paid historical sessions while rejecting an unrelated or unpaid checkout', async () => {
  const f = fixture();
  const result = await f.run({processorPaymentId: 'cs_original'});
  assert.equal(result.processorPaymentId, 'cs_original');
  assert.equal(f.refunds[0].charge, f.charge.id);
  for (const change of [{ payment_status: 'unpaid' }, { payment_status: 'paid', metadata: {invoice_id: 'other'} }]) {
    Object.assign(f.session, change);
    await assert.rejects(f.run({processorPaymentId: 'cs_original', idempotencyKey: JSON.stringify(change)}), /original checkout/);
  }
});

test('preserves a single partial refund through a lost response even if Stripe idempotency expired', async () => {
  const f = fixture();
  f.flags.lostResponse = true;
  await assert.rejects(f.run(), /Timed out/);
  const outcome = await f.run();
  assert.equal(outcome.processorRefundId, 're_1');
  assert.equal(outcome.status, 'succeeded');
  assert.deepEqual(outcome, await f.run());
  await assert.rejects(f.run({amountCents: 249}), /different details/);
  assert.equal(f.refunds.length, 1);
  assert.equal(f.events.length, 1);
});

test('counts refunds made outside Rivio, rejects excessive claims and allows exact remaining cents', async () => {
  const f = fixture();
  f.charge.amount_refunded = 500;
  await assert.rejects(f.run(), {code: 'refund_rejected'});
  assert.equal(f.refunds.length, 0);
  const outcome = await f.run({idempotencyKey: 'remainder', amountCents: 500});
  assert.equal(outcome.amountCents, 500);
  assert.equal(f.charge.amount_refunded, 1000);
  await assert.rejects(f.run({idempotencyKey: 'extra', amountCents: 1}), {code: 'refund_rejected'});
  assert.equal(f.refunds.length, 1);
});

test('refreshes pending processor outcomes and returns a definitive failure without a second refund', async () => {
  const f = fixture();
  f.flags.nextStatus = 'pending';
  assert.equal((await f.run()).status, 'pending');
  f.refunds[0].status = 'failed';
  assert.equal((await f.run()).status, 'failed');
  assert.equal(f.refunds.length, 1);
  assert.equal(f.events.length, 2);
});
