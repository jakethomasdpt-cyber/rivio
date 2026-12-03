import type Stripe from 'stripe';

export type CardSettlementBinding = {
  intent_id: string | null;
  operation_id: string;
  invoice_id: string;
  organization_id: string;
  patient_id: string;
  veda_invoice_id: string;
  merchant_account_id: string;
  amount_cents: number;
};

/** Bind the Stripe object to the immutable reservation before interpreting a payment state. */
export function boundCardStatus(op: CardSettlementBinding, intent: Stripe.PaymentIntent) {
  const metadata = intent.metadata;
  if (intent.id !== op.intent_id || metadata.operationId !== op.operation_id || metadata.invoice_id !== op.invoice_id ||
      metadata.vedaOrganizationId !== op.organization_id || metadata.vedaPatientId !== op.patient_id ||
      metadata.vedaInvoiceId !== op.veda_invoice_id || metadata.merchantAccountId !== op.merchant_account_id ||
      intent.currency !== 'usd' || intent.amount !== op.amount_cents ||
      (intent.status === 'succeeded' && intent.amount_received !== op.amount_cents)) {
    throw new Error('Processor payment did not match original card operation.');
  }
  if (intent.status === 'succeeded') return 'paid';
  if (intent.status === 'canceled' || intent.status === 'requires_payment_method') return 'payment_failed';
  return 'processing';
}

export async function hostedEventMatches(
  type: string, objectId: string, eventAccount: string,
  invoice: { veda_organization_id: string | null; veda_stripe_merchant: string | null;
    stripe_checkout_session_id: string | null; stripe_payment_intent_id: string | null } | undefined,
  sessionIntent: (id: string) => Promise<string | null>,
) {
  if (!invoice || (invoice.veda_organization_id ? invoice.veda_stripe_merchant : 'platform') !== eventAccount) return false;
  if (type.startsWith('checkout.session.')) return objectId === invoice.stripe_checkout_session_id;
  if (type.startsWith('payment_intent.')) {
    if (objectId === invoice.stripe_payment_intent_id) return true;
    return !!invoice.stripe_checkout_session_id && objectId === await sessionIntent(invoice.stripe_checkout_session_id);
  }
  return false;
}
