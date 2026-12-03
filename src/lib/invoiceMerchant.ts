import Stripe from 'stripe';
import { merchantMapping } from './vedaMerchantSetup';
import { InvoicePaymentConflict } from './invoicePaymentSafety';

// Native Rivio invoices use the original platform processing account.
export async function resolveInvoiceMerchantId(invoice: Record<string, unknown>) {
  if (!invoice.veda_organization_id) return 'platform';
  const mapping = await merchantMapping(String(invoice.veda_organization_id));
  const merchantId = mapping?.stripe_platform_merchant ? 'platform' : mapping?.stripe_account_id;
  if (
    !mapping?.merchant_verified_at ||
    mapping.user_id !== invoice.user_id ||
    !merchantId ||
    invoice.veda_stripe_merchant !== merchantId
  ) {
    throw new InvoicePaymentConflict(
      'The payment account for this invoice must be verified before collecting a payment.',
    );
  }
  return merchantId;
}

export async function stripeForInvoice(invoice: Record<string, unknown>) {
  const merchantId = await resolveInvoiceMerchantId(invoice);
  const stripeAccount = merchantId === 'platform' ? undefined : merchantId;
  return {
    stripeAccount,
    stripe: new Stripe(process.env.STRIPE_SECRET_KEY!, { apiVersion: '2026-03-25.dahlia', stripeAccount }),
  };
}
