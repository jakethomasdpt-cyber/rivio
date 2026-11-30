import type { DatabaseQuery } from './database-query.ts';
import { createHmacSignature } from './vedaCrypto.ts';
import { readVedaInvoicePaymentOptions } from './vedaInvoicePaymentOptions.ts';

type Invoice = {
  id?: string;
  user_id?: string;
  veda_organization_id?: string | null;
  veda_patient_id?: string | null;
  veda_invoice_id?: string | null;
};

export async function getVedaInvoicePaymentOptions(invoice: Invoice, db: { from(table: string): DatabaseQuery }) {
  if (!invoice.veda_organization_id) return readVedaInvoicePaymentOptions(null);
  if (!invoice.id || !invoice.user_id || !invoice.veda_patient_id || !invoice.veda_invoice_id) {
    throw new Error('Incomplete Veda invoice identity');
  }
  const secret = process.env.RIVIO_VEDA_WEBHOOK_SECRET;
  if (!secret) throw new Error('Veda invoice payment options are not configured');

  const { data: mapping, error } = await db.from('veda_organization_mappings')
    .select('veda_organization_id')
    .eq('veda_organization_id', invoice.veda_organization_id)
    .eq('user_id', invoice.user_id)
    .eq('is_active', true)
    .is('deleted_at', null)
    .maybeSingle();
  if (error || !mapping) throw new Error('Unable to resolve the Veda invoice connection');
  // The editable webhook delivery URL is not an authority for payment recipients.
  const baseUrl = process.env.VEDA_WEBHOOK_BASE_URL || 'https://intelligentclinicos.com';
  const endpoint = new URL('/api/rivio/invoice-payment-options', baseUrl);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) {
    throw new Error('Invalid Veda invoice payment options endpoint');
  }
  const rawBody = JSON.stringify({
    purpose: 'invoice-payment-options',
    vedaOrganizationId: invoice.veda_organization_id,
    vedaPatientId: invoice.veda_patient_id,
    vedaInvoiceId: invoice.veda_invoice_id,
    rivioInvoiceId: invoice.id,
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const response = await fetch(endpoint, {
    method: 'POST',
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
    headers: {
      'Content-Type': 'application/json',
      'X-Rivio-Timestamp': timestamp,
      'X-Rivio-Signature': createHmacSignature({ secret, timestamp, rawBody }),
    },
    body: rawBody,
  });
  if (!response.ok) throw new Error('Unable to load Veda invoice payment options');
  const result = await response.json();
  const options = result?.paymentOptions;
  if (typeof options?.zelle?.enabled !== 'boolean' || typeof options?.venmo?.enabled !== 'boolean') {
    throw new Error('Invalid Veda invoice payment options response');
  }
  return readVedaInvoicePaymentOptions(options);
}
