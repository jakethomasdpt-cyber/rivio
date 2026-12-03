// Run with PGLITE_MODULE set. All database and processor state is local to this test.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const { randomUUID, createHash } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const app = path.resolve(__dirname, '..');
process.env.TSX_TSCONFIG_PATH = path.join(app, 'tsconfig.json');
require(require.resolve('tsx/cjs', { paths: [app] }));
(async () => {
  if (!process.env.PGLITE_MODULE)
    throw new Error('Set PGLITE_MODULE to the installed PGlite dist/index.js path.');
  const url = pathToFileURL(process.env.PGLITE_MODULE);
  const { PGlite } = await import(url.href);
  const { pgcrypto } = await import(new URL('./contrib/pgcrypto.js', url));
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.exec('CREATE ROLE rivio_app');
  for (const filename of fs
    .readdirSync(path.join(app, 'database'))
    .filter((file) => file.endsWith('.sql'))
    .sort())
    await db.exec(fs.readFileSync(path.join(app, 'database', filename), 'utf8'));
  const pool = {
    query: async (sql, args = []) => {
      const r = await db.query(sql, args);
      return { ...r, rowCount: r.affectedRows || r.rows.length };
    },
    connect: async () => ({ ...pool, release() {} }),
  };
  const objects = new Map(),
    seen = new Set();
  let created = 0;
  const changes = [],
    purchases = new Map(),
    emitted = [];
  const refunds = new Map();
  class FixtureStripe {
    constructor(key, options = {}) {
      this.acct = options.stripeAccount || 'platform';
    }
    paymentMethods = {
      retrieve: async (token) => {
        assert.ok(token.startsWith('pm_' + this.acct));
        return { id: token, type: 'card', card: { brand: 'visa', last4: '4242' } };
      },
    };
    paymentIntents = {
      create: async (params, options) => {
        const id = 'pi_' + (purchases.size + 1),
          intent = { ...params, id, status: 'requires_confirmation', amount_received: 0 };
        purchases.set(id, { intent, acct: this.acct });
        return intent;
      },
      retrieve: async (id) => {
        assert.equal(purchases.get(id).acct, this.acct);
        return purchases.get(id).intent;
      },
      confirm: async (id) => {
        const intent = purchases.get(id).intent;
        assert.equal(purchases.get(id).acct, this.acct);
        intent.status = intent.payment_method.endsWith('_decline')
          ? 'requires_payment_method'
          : 'succeeded';
        if (intent.status === 'succeeded') {
          intent.amount_received = intent.amount;
          intent.latest_charge = {
            id: 'ch_' + id,
            payment_intent: id,
            amount_captured: intent.amount,
            amount_refunded: 0,
            currency: 'usd',
            captured: true,
            paid: true,
            payment_method_details: { type: 'card' },
          };
          changes.push([this.acct, intent.amount]);
        }
        return intent;
      },
      list: () => {
        const scope = this.acct;
        return (async function* () {
          for (const item of purchases.values()) if (item.acct === scope) yield item.intent;
        })();
      },
    };
    checkout = { sessions: { list: async function* () {} } };

    refunds = {
      list: async function* ({ charge }) {
        for (const r of refunds.values()) if (r.charge === charge) yield r;
      },
      retrieve: async (id) => {
        const r = refunds.get(id);
        assert.equal(r.account, this.acct);
        return r;
      },
      create: async ({ charge, amount, metadata }) => {
        const purchase = purchases.get(charge.slice(3));
        assert.equal(purchase.acct, this.acct);
        const id = 're_' + (refunds.size + 1);
        const refund = {
          id,
          charge,
          amount,
          metadata,
          currency: 'usd',
          status: 'succeeded',
          account: this.acct,
        };
        purchase.intent.latest_charge.amount_refunded += amount;
        refunds.set(id, refund);
        return refund;
      },
    };

    v2 = {
      core: {
        accounts: {
          create: async (input, options) => {
            const id = 'acct_' + ++created;
            objects.set(id, { id, org: input.metadata.vedaOrganizationId, configured: false });
            return { id };
          },
          retrieve: async (id) => ({
            id,
            configuration: {
              merchant: {
                capabilities: {
                  card_payments: { status: objects.get(id).configured ? 'active' : 'pending' },
                },
              },
            },
          }),
        },
        accountLinks: {
          create: async (input) => ({ url: 'https://connect.stripe.com/setup/' + input.account }),
        },
      },
    };
  }
  const original = Module._load;
  Module._load = function (id, parent, ...rest) {
    if (id === 'server-only') return {};
    if (id === 'stripe') return FixtureStripe;
    if (id === './vedaIntegration' && parent.filename.endsWith('vedaCardCharge.ts')) {
      const real = original.call(this, id, parent, ...rest);
      return { ...real, emitVedaInvoiceEvent: async (e) => emitted.push(e) };
    }
    if (id === './database' || id === '@/lib/database')
      return {
        getDatabasePool: () => pool,
        createDatabaseClient: () => ({
          from: (table) =>
            new (require(path.join(app, 'src/lib/database-query.ts')).DatabaseQuery)(table, pool.query),
        }),
      };
    return original.call(this, id, parent, ...rest);
  };
  process.env.STRIPE_SECRET_KEY = 'sk_test_mock';
  process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY = 'pk_test_mock';
  process.env.VEDA_WEBHOOK_BASE_URL = 'https://emr.example.test';
  const { onboardMerchant, getMerchantReadiness } = require(
    path.join(app, 'src/lib/vedaMerchantSetup.ts'),
  );
  const { resolveInvoiceMerchantId } = require(path.join(app, 'src/lib/invoiceMerchant.ts'));
  const { createCheckoutForLockedInvoice } = require(path.join(app, 'src/lib/invoicePaymentSafety.ts'));
  async function issue(workspace) {
    const code = randomUUID().replaceAll('-', '');
    await pool.query(
      "INSERT INTO veda_workspace_pairing_codes VALUES ($1,$2,now()+interval '10 minutes') ON CONFLICT(workspace_id) DO UPDATE SET token_hash=excluded.token_hash,expires_at=excluded.expires_at",
      [workspace, createHash('sha256').update(code).digest('hex')],
    );
    return code;
  }
  let first, second;
  for (const name of ['A', 'B']) {
    const org = randomUUID(),
      user = randomUUID();
    await pool.query(
      'INSERT INTO auth_user(id,name,email,"emailVerified","businessName") VALUES ($1,$2,$3,true,$2)',
      [user, name, name + '@example.test'],
    );
    const workspace = (await pool.query('SELECT id FROM workspaces WHERE user_id=$1', [user])).rows[0]
      .id;
    assert.equal((await getMerchantReadiness(org)).ready, false);
    const code = await issue(workspace);
    const { url } = await onboardMerchant(org, code);
    const account = url.split('/').pop();
    assert.equal(objects.get(account).org, org);
    assert.ok(!seen.has(account));
    seen.add(account);
    assert.equal((await getMerchantReadiness(org)).ready, false);
    objects.get(account).configured = true;
    assert.deepEqual(await getMerchantReadiness(org), {
      ready: true,
      publishableKey: 'pk_test_mock',
      stripeAccount: account,
      merchantAccountId: account,
    });
    await assert.rejects(onboardMerchant(randomUUID(), code), /expired/);
    const invoice = (
      await pool.query(
        'INSERT INTO invoices(user_id,invoice_number,subtotal,total,due_date,veda_organization_id,veda_invoice_id) VALUES($1,$2,40,40,CURRENT_DATE,$3,$4) RETURNING *',
        [user, name, org, randomUUID()],
      )
    ).rows[0];
    assert.equal(await resolveInvoiceMerchantId(invoice), account);
    const item = { org, user, account, workspace, invoice };
    if (!first) first = item;
    else second = item;
  }
  await assert.rejects(
    resolveInvoiceMerchantId({ ...first.invoice, veda_organization_id: second.org }),
    /verified/,
  );
  await assert.rejects(
    onboardMerchant(second.org, await issue(first.workspace)),
    /different connection/,
  );
  const invoice = first.invoice;
  await pool.query('UPDATE invoices SET paid_amount=10 WHERE id=$1', [invoice.id]);
  await pool.query(
    "INSERT INTO veda_card_operations(organization_id,operation_id,patient_id,veda_invoice_id,invoice_id,merchant_account_id,amount_cents,previous_paid_cents,invoice_number,fingerprint,status,intent_id) VALUES($1,$2,$3,$4,$5,$6,1000,0,'I','F','paid','pi_test')",
    [first.org, randomUUID(), randomUUID(), invoice.veda_invoice_id, invoice.id, first.account],
  );
  await pool.query(
    "INSERT INTO payment_attempts(invoice_id,status,amount_cents,payment_method,payment_processor,processor_payment_id) VALUES($1,'succeeded',1000,'card','stripe','pi_test')",
    [invoice.id],
  );
  let creates = 0;
  const processor = {
    checkout: {
      sessions: {
        create: async () => {
          creates++;
          return { id: 'cs_remainder' };
        },
      },
    },
  };
  await assert.rejects(
    createCheckoutForLockedInvoice(pool, processor, invoice.id, { total: 40, paidAmount: 0 }, {}),
    /changed/,
  );
  await createCheckoutForLockedInvoice(pool, processor, invoice.id, { total: 40, paidAmount: 10 }, {});
  assert.equal(creates, 1);
  await pool.query(
    "INSERT INTO veda_card_operations(organization_id,operation_id,patient_id,veda_invoice_id,invoice_id,merchant_account_id,amount_cents,previous_paid_cents,invoice_number,fingerprint) VALUES($1,$2,$3,$4,$5,$6,1000,1000,'I','F')",
    [first.org, randomUUID(), randomUUID(), invoice.veda_invoice_id, invoice.id, first.account],
  );
  await assert.rejects(
    createCheckoutForLockedInvoice(pool, processor, invoice.id, { total: 40, paidAmount: 10 }, {}),
    /confirmed/,
  );
  const { chargeCard, cardStatus } = require(path.join(app, 'src/lib/vedaCardCharge.ts'));
  for (const practice of [first, second]) {
    const input = {
      operationId: randomUUID(),
      merchantAccountId: practice.account,
      vedaOrganizationId: practice.org,
      vedaPatientId: randomUUID(),
      vedaInvoiceId: randomUUID(),
      amountCents: 875,
      currency: 'USD',
      paymentMethod: { paymentMethodId: 'pm_' + practice.account },
      lines: [
        {
          label: 'Deposit',
          sourceType: 'custom',
          unitAmountCents: 875,
          totalAmountCents: 875,
          quantity: 1,
        },
      ],
    };
    const paid = await chargeCard(input, 'manual-key');
    assert.equal(paid.status, 'paid');
    assert.equal(paid.amountCents, 875);
    assert.equal((await cardStatus(input)).processorPaymentId, paid.processorPaymentId);
    assert.equal((await chargeCard(input, 'manual-key')).processorPaymentId, paid.processorPaymentId);
    const { refundVedaCardPayment } = require(path.join(app, 'src/lib/vedaCardRefund.ts'));
    const request = {
      ...input,
      rivioInvoiceId: paid.rivioInvoiceId,
      processorPaymentId: paid.processorPaymentId,
      amountCents: 200,
      idempotencyKey: randomUUID(),
    };
    const refundClient = new FixtureStripe(null, { stripeAccount: practice.account });
    const firstRefund = await refundVedaCardPayment(pool, refundClient, practice.user, request);
    assert.equal(firstRefund.status, 'succeeded');
    const replayRefund = await refundVedaCardPayment(pool, refundClient, practice.user, request);
    assert.equal(replayRefund.processorRefundId, firstRefund.processorRefundId);
    const bad = { ...input, merchantAccountId: practice === first ? second.account : first.account };
    await assert.rejects(chargeCard(bad, 'wrong-account'), /Merchant account/);
    const decline = await chargeCard(
      {
        ...input,
        operationId: randomUUID(),
        vedaInvoiceId: randomUUID(),
        paymentMethod: { paymentMethodId: 'pm_' + practice.account + '_decline' },
      },
      'decline',
    );
    assert.equal(decline.status, 'payment_failed');
    const source = (
      await pool.query(
        'INSERT INTO invoices(user_id,invoice_number,subtotal,total,due_date,veda_organization_id,veda_invoice_id,veda_patient_id) VALUES($1,$2,10,10,CURRENT_DATE,$3,$4,$5) RETURNING *',
        [practice.user, randomUUID(), practice.org, randomUUID(), input.vedaPatientId],
      )
    ).rows[0];
    const partial = {
      ...input,
      operationId: randomUUID(),
      vedaInvoiceId: source.veda_invoice_id,
      existingRivioInvoiceId: source.id,
      amountCents: 600,
      lines: undefined,
    };
    const p = await chargeCard(partial, 'partial');
    assert.equal(p.cumulativeProviderPaidCents, 600);
    const q = await chargeCard({ ...partial, operationId: randomUUID(), amountCents: 400 }, 'remainder');
    assert.equal(q.previousProviderPaidCents, 600);
    assert.equal(q.cumulativeProviderPaidCents, 1000);
    assert.equal(
      (await pool.query('SELECT status FROM invoices WHERE id=$1', [source.id])).rows[0].status,
      'paid',
    );
  }
  assert.deepEqual(changes, [
    [first.account, 875],
    [first.account, 600],
    [first.account, 400],
    [second.account, 875],
    [second.account, 600],
    [second.account, 400],
  ]);
  assert.equal(emitted.length, 8);
  assert.equal(refunds.size, 2);
  assert.equal(created, 2);
  await db.close();
  console.log(
    'Passed two-practice onboarding, account isolation, card charging, refunds, declines, replay, partial payments and hosted-checkout reservation checks.',
  );
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
