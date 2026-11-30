import assert from 'node:assert/strict';
import test from 'node:test';
import { readVedaInvoicePaymentOptions, vedaTransferEmailHtml } from './vedaInvoicePaymentOptions.ts';

const options = {
  zelle: { enabled: true, recipient: 'transfers@example.org', recipientName: 'A & B Clinic' },
  venmo: { enabled: true, handle: '@clinic-name', recipientName: 'Clinic Venmo', profileUrl: 'https://www.venmo.com/u/clinic-name/' },
};
const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

test('patient instructions include only verified invoice recipients and an exact profile link', () => {
  const transfers = readVedaInvoicePaymentOptions(options);
  assert.deepEqual(transfers.venmo, { handle: '@clinic-name', recipientName: 'Clinic Venmo', profileUrl: 'https://venmo.com/u/clinic-name' });
  const html = vedaTransferEmailHtml(transfers, 'INT-001', escape);
  for (const text of ['Zelle', 'transfers@example.org', 'A &amp; B Clinic', 'Venmo', '>@clinic-name</a>', 'Clinic Venmo', 'INT-001']) {
    assert.ok(html.includes(text));
  }
  assert.equal(vedaTransferEmailHtml(readVedaInvoicePaymentOptions(null), 'INT-001', escape), '');
  const disabled = readVedaInvoicePaymentOptions({ zelle: { ...options.zelle, enabled: false }, venmo: { ...options.venmo, enabled: false } });
  assert.deepEqual(disabled, { zelle: null, venmo: null });
  assert.equal(vedaTransferEmailHtml(disabled, 'INT-001', escape), '');
});

test('malformed recipients are omitted independently', () => {
  for (const profileUrl of ['https://other.example/u/clinic-name', 'https://venmo.com/u/another-clinic', 'https://other.example@venmo.com/u/clinic-name', 'javascript:alert(1)']) {
    const result = readVedaInvoicePaymentOptions({ ...options, venmo: { ...options.venmo, profileUrl } });
    assert.equal(result.venmo, null);
    assert.equal(result.zelle?.recipient, options.zelle.recipient);
  }
  for (const zelle of [{ ...options.zelle, recipient: '+1 555' }, { ...options.zelle, recipientName: '' }]) {
    const result = readVedaInvoicePaymentOptions({ ...options, zelle });
    assert.equal(result.zelle, null);
    assert.equal(result.venmo?.handle, '@clinic-name');
  }
  assert.equal(readVedaInvoicePaymentOptions({ zelle: { ...options.zelle, recipient: '+1 (312) 555-0105' } }).zelle?.recipient, '+1 (312) 555-0105');
});
