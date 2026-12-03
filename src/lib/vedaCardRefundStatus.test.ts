import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import type Stripe from 'stripe';
import { parseRefundLookup, type RefundLookup } from './vedaCardRefund.ts';
import { getVedaCardRefundStatus } from './vedaCardRefundStatus.ts';

const scope = {
  rivioInvoiceId: 'de198c8a-00ea-4e55-8242-18f4aadb3b71', vedaOrganizationId: 'org', vedaPatientId: 'patient', vedaInvoiceId: 'invoice',
};

function fixture(principalCents = 15000, feeCents = 450) {
  const row = { total: String(principalCents / 100), surcharge_amount: String(feeCents / 100), merchant: 'platform' as string | null,
    has_merchant_mapping: true, verified_mapping: true, mapped_platform: true, mapped_account: null as string | null,
    stripe_payment_intent_id: 'pi_original', stripe_checkout_session_id: 'cs_original', payments: [{ id: 'pi_original', principal: principalCents, fee: feeCents as number | null, extra: 0 as number | null }] };
  const metadata: Record<string, string> = { invoice_id: scope.rivioInvoiceId, surcharge_amount: row.surcharge_amount, additional_payment_cents: '0' };
  const charge = { id: 'ch_original', currency: 'usd', paid: true, captured: true, amount_captured: principalCents + feeCents,
    payment_intent: 'pi_original', payment_method_details: { type: 'card' } };
  const intent = { id: 'pi_original', status: 'succeeded', metadata, latest_charge: charge };
  const session = { payment_intent: intent.id, payment_status: 'paid', metadata };
  const refund = { id: 're_dashboard', amount: principalCents + feeCents, currency: 'usd', charge: charge.id, payment_intent: intent.id,
    status: 'succeeded', created: 1700000000, metadata: {} };
  const refunds = [refund];
  const accounts: (string | undefined)[] = [];
  const pool = { async query(sql: string, args: string[]) {
    assert.ok(sql.startsWith('SELECT'));
    assert.match(sql, /i\.id=\$1 AND i\.user_id=\$2 AND i\.veda_organization_id=\$3\s+AND i\.veda_patient_id=\$4 AND i\.veda_invoice_id=\$5/);
    return { rows: args.join(',') === [scope.rivioInvoiceId, 'clinic', scope.vedaOrganizationId, scope.vedaPatientId, scope.vedaInvoiceId].join(',') ? [row] : [] };
  } } as unknown as Pool;
  const stripe = {
    paymentIntents: { retrieve: async (id: string) => {
      if (id === 'pi_other') return { ...intent, id, latest_charge: { ...charge, id: 'ch_other', payment_intent: id, amount_captured: 3450 } };
      assert.equal(id, intent.id);
      return intent;
    } },
    checkout: { sessions: { retrieve: async (id: string) => { assert.equal(id, 'cs_original'); return session; } } },
    refunds: { list: async function* (args: {charge: string; limit: number}) {
      assert.equal(args.limit, 100);
      if (args.charge === 'ch_other') {
        yield { ...refund, id: 're_other', charge: 'ch_other', payment_intent: 'pi_other', amount: 3450 };
      } else {
        assert.equal(args.charge, charge.id);
        yield* refunds;
      }
    } },
  } as unknown as Stripe;
  const run = (changes: Partial<RefundLookup> = {}, user = 'clinic') => getVedaCardRefundStatus(pool, account => {
    accounts.push(account); return stripe;
  }, user, { ...scope, ...changes });
  return { run, accounts, row, metadata, session, charge, refunds, refund };
}

test('looks up a full external refund by invoice, PaymentIntent, or historical Checkout ID without writing', async () => {
  const f = fixture();
  // Historic portal sessions recorded the fee in Stripe while older local receipts only stored principal.
  delete f.metadata.additional_payment_cents;
  f.row.payments[0].fee = null;
  f.row.payments[0].extra = null;
  for (const processorPaymentId of [undefined, 'pi_original', 'cs_original']) {
    assert.deepEqual(await f.run({ processorPaymentId }), { ...scope, processorPaymentId: 'pi_original', refunds: [{
      processorRefundId: 're_dashboard', processorPaymentId: 'pi_original', amountCents: 15450, principalCents: 15000, feeCents: 450,
      createdAt: '2023-11-14T22:13:20.000Z', status: 'succeeded',
    }] });
  }
  assert.deepEqual(f.accounts, [undefined, undefined, undefined]);
});

test('a fee-free HSA refund posts only principal and returns each succeeded refund with its real ID', async () => {
  const f = fixture(5000, 0);
  f.metadata.selected_payment_method = 'hsa';
  assert.equal((await f.run()).refunds[0].principalCents, 5000);
  f.refunds[0].amount = 1000;
  f.refunds.push({ ...f.refund, id: 're_second', amount: 4000 });
  for (const status of ['pending', 'failed', 'canceled']) f.refunds.push({ ...f.refund, id: 're_' + status, status });
  assert.deepEqual((await f.run()).refunds.map(r => [r.processorRefundId, r.principalCents, r.feeCents]), [
    ['re_dashboard', 1000, 0], ['re_second', 4000, 0],
  ]);
});

test('multiple charges use each payment receipt and captured amount independently of the invoice total', async () => {
  const f = fixture();
  f.row.total = '200';
  f.row.payments.push({ id: 'pi_other', principal: 3000, fee: 450, extra: 0 });
  const all = await f.run();
  assert.equal(all.processorPaymentId, undefined);
  assert.deepEqual(all.refunds.map(r => [r.processorPaymentId, r.principalCents, r.feeCents]), [
    ['pi_original', 15000, 450], ['pi_other', 3000, 450],
  ]);
  const partialPayment = await f.run({ processorPaymentId: 'pi_other' });
  assert.deepEqual(partialPayment.refunds.map(r => r.processorRefundId), ['re_other']);
});

test('rejects unrelated identities and ambiguous payments or refund allocations', async () => {
  const f = fixture();
  for (const key of ['vedaPatientId', 'vedaOrganizationId', 'vedaInvoiceId', 'rivioInvoiceId']) {
    await assert.rejects(f.run({ [key]: 'other' }), /not found/);
  }
  await assert.rejects(f.run({}, 'other'), /not found/);
  assert.equal(f.accounts.length, 0);
  await assert.rejects(f.run({ processorPaymentId: 'pi_unrelated' }), /not found/);
  f.refund.amount = 5000;
  await assert.rejects(f.run(), /manual allocation/);
  f.refund.amount = 15450;
  f.metadata.additional_payment_cents = '100';
  await assert.rejects(f.run(), /manual review/);
  f.metadata.additional_payment_cents = '0';
  f.refund.charge = 'ch_wrong';
  await assert.rejects(f.run(), /manual review/);
  f.metadata.invoice_id = 'wrong';
  await assert.rejects(f.run(), /settled USD card/);
});

test('treats an absence of completed refunds as empty and queries only the invoice merchant', async () => {
  const f = fixture();
  f.row.merchant = f.row.mapped_account = 'acct_otherClinic';
  f.row.mapped_platform = false;
  f.refund.status = 'pending';
  assert.deepEqual((await f.run()).refunds, []);
  assert.deepEqual(f.accounts, ['acct_otherClinic']);
  f.row.merchant = '';
  await assert.rejects(f.run(), /manual review/);
  assert.equal(f.accounts.length, 1);
  assert.equal(parseRefundLookup(scope).processorPaymentId, undefined);
  assert.throws(() => parseRefundLookup({ ...scope, processorPaymentId: 'ch_unknown' }), /Invalid original/);
});

test('historical platform charges accept missing snapshots only for a verified platform or the original legacy mapping', async () => {
  const f = fixture();
  f.row.merchant = null;
  await f.run();
  f.row.verified_mapping = false;
  await assert.rejects(f.run(), /manual review/);
  f.row.has_merchant_mapping = false;
  await f.run();
  assert.deepEqual(f.accounts, [undefined, undefined]);
  f.row.has_merchant_mapping = true;
  f.row.verified_mapping = true;
  f.row.mapped_account = 'acct_changed';
  f.row.mapped_platform = false;
  await assert.rejects(f.run(), /manual review/);
  f.row.merchant = 'platform';
  await assert.rejects(f.run(), /manual review/);
  f.row.merchant = 'acct_different';
  await assert.rejects(f.run(), /manual review/);
  assert.equal(f.accounts.length, 2);
});
