import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { DatabaseQuery } from './database-query.ts';
import { verifyHmacSignature } from './vedaCrypto.ts';
import { getVedaInvoicePaymentOptions } from './getVedaInvoicePaymentOptions.ts';

const invoice = {
  id: 'rivio-invoice', user_id: 'owner', veda_invoice_id: 'invoice',
  veda_organization_id: 'org', veda_patient_id: 'patient',
};
const empty = { zelle: null, venmo: null };
const savedSecret = process.env.RIVIO_VEDA_WEBHOOK_SECRET;
const savedBase = process.env.VEDA_WEBHOOK_BASE_URL;

beforeEach(() => {
  process.env.RIVIO_VEDA_WEBHOOK_SECRET = 'test-only-secret';
  process.env.VEDA_WEBHOOK_BASE_URL = 'https://default.example.test';
});

afterEach(() => {
  if (savedSecret === undefined) delete process.env.RIVIO_VEDA_WEBHOOK_SECRET;
  else process.env.RIVIO_VEDA_WEBHOOK_SECRET = savedSecret;
  if (savedBase === undefined) delete process.env.VEDA_WEBHOOK_BASE_URL;
  else process.env.VEDA_WEBHOOK_BASE_URL = savedBase;
});

function database(mapping: { webhook_base_url: string | null } | null) {
  return { from: (table: string) => new DatabaseQuery(table, async (sql, values) => {
    assert.equal(table, 'veda_organization_mappings');
    assert.match(sql, /"veda_organization_id" = \$1 AND "record"\."user_id" = \$2/);
    assert.match(sql, /"is_active" = \$3 AND "record"\."deleted_at" IS NULL/);
    assert.deepEqual(values, ['org', 'owner', true]);
    return { rows: mapping ? [mapping] : [], rowCount: mapping ? 1 : 0 };
  }) };
}

test('only queries the operator-configured Veda origin using signed scope and purpose', async t => {
  process.env.VEDA_WEBHOOK_BASE_URL = 'https://veda.example.test/old/path?unused=1';
  const db = database({ webhook_base_url: 'https://tenant-controlled.example.test' });
  t.mock.method(globalThis, 'fetch', async (destination: URL, init: RequestInit) => {
    assert.equal(String(destination), 'https://veda.example.test/api/rivio/invoice-payment-options');
    assert.equal(init.method, 'POST');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal);
    const rawBody = String(init.body);
    const headers = new Headers(init.headers);
    assert.deepEqual(verifyHmacSignature({
      secret: 'test-only-secret', rawBody,
      signature: headers.get('X-Rivio-Signature'), timestamp: headers.get('X-Rivio-Timestamp'),
    }), { ok: true });
    assert.deepEqual(JSON.parse(rawBody), {
      purpose: 'invoice-payment-options', rivioInvoiceId: 'rivio-invoice', vedaInvoiceId: 'invoice',
      vedaPatientId: 'patient', vedaOrganizationId: 'org',
    });
    return Response.json({ paymentOptions: {
      zelle: { enabled: true, recipient: 'billing@example.test', recipientName: 'Clinic' }, venmo: { enabled: false },
    } });
  });
  assert.deepEqual(await getVedaInvoicePaymentOptions(invoice, db), {
    zelle: { recipient: 'billing@example.test', recipientName: 'Clinic' }, venmo: null,
  });
});

test('accepts a valid disabled snapshot and distinguishes rejected or malformed lookups', async t => {
  delete process.env.VEDA_WEBHOOK_BASE_URL;
  const db = database({ webhook_base_url: 'https://tenant-controlled.example.test' });
  const responses = [
    Response.json({ paymentOptions: { zelle: { enabled: false }, venmo: { enabled: false } } }),
    new Response(null, { status: 404 }), Response.json({}),
  ];
  t.mock.method(globalThis, 'fetch', async (destination: URL) => {
    assert.equal(destination.origin, 'https://intelligentclinicos.com');
    return responses.shift();
  });
  assert.deepEqual(await getVedaInvoicePaymentOptions(invoice, db), empty);
  await assert.rejects(getVedaInvoicePaymentOptions(invoice, db), /Unable to load/);
  await assert.rejects(getVedaInvoicePaymentOptions(invoice, db), /Invalid Veda/);
});

test('native invoices skip lookup and missing mapping or unsafe destinations never receive invoice identifiers', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected request'); });
  assert.deepEqual(await getVedaInvoicePaymentOptions({}, database(null)), empty);
  await assert.rejects(getVedaInvoicePaymentOptions(invoice, database(null)), /connection/);
  await assert.rejects(getVedaInvoicePaymentOptions({ ...invoice, veda_patient_id: null }, database(null)), /identity/);
  for (const url of ['http://example.test', 'https://user:pw@example.test']) {
    process.env.VEDA_WEBHOOK_BASE_URL = url;
    await assert.rejects(getVedaInvoicePaymentOptions(invoice, database({ webhook_base_url: null })), /endpoint/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});
