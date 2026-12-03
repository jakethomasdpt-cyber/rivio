import type { Pool } from 'pg';
import type Stripe from 'stripe';
import { RefundRequestError, verifiedCardCharge, type RefundLookup } from './vedaCardRefund.ts';

type PaymentReceipt = { id: string; principal: number; fee: number | null; extra: number | null };
type InvoicePayment = {
  merchant: string | null;
  has_merchant_mapping: boolean;
  verified_mapping: boolean;
  mapped_platform: boolean;
  mapped_account: string | null;
  stripe_payment_intent_id: string | null;
  stripe_checkout_session_id: string | null;
  payments: PaymentReceipt[];
};

function manualReview() {
  return new RefundRequestError('The processor refund breakdown requires manual review.', 409);
}

type OriginalCharge = Awaited<ReturnType<typeof verifiedCardCharge>>;

async function verifiedRefunds(stripe: Stripe, { charge, intent }: OriginalCharge, receipts: PaymentReceipt[]) {
  const refunds: Stripe.Refund[] = [];
  for await (const item of stripe.refunds.list({ charge: charge.id, limit: 100 })) {
    if (item.status !== 'succeeded') continue;
    const chargeId = typeof item.charge === 'string' ? item.charge : item.charge?.id;
    const paymentId = typeof item.payment_intent === 'string' ? item.payment_intent : item.payment_intent?.id;
    if (chargeId !== charge.id || (paymentId && paymentId !== intent.id) || item.currency !== 'usd' ||
      !Number.isSafeInteger(item.amount) || item.amount <= 0 || item.amount > charge.amount_captured) throw manualReview();
    refunds.push(item);
  }
  if (!refunds.length) return [];

  const feeText = intent.metadata.surcharge_amount;
  if (feeText !== undefined && !/^\d+(\.\d{1,2})?$/.test(feeText)) throw manualReview();
  // The portal records its fee and additional payment on this intent. For older
  // integrations verify the split against the posted receipt for this charge.
  const receipt = receipts[0];
  const fee = feeText === undefined ? receipt?.fee ?? 0 : Math.round(Number(feeText) * 100);
  const extra = Number(intent.metadata.additional_payment_cents ?? receipt?.extra ?? 0);
  const principal = charge.amount_captured - fee - extra;
  if (feeText === undefined && !receipt && intent.metadata.manualCharge !== 'true') throw manualReview();
  if (!Number.isSafeInteger(fee) || fee < 0 || extra !== 0 || !Number.isSafeInteger(principal) || principal <= 0 ||
    receipts.some(r => r.principal !== principal || (r.fee != null && r.fee !== fee) || (r.extra != null && r.extra !== extra))) {
    throw manualReview();
  }
  const refunded = refunds.reduce((sum, refund) => sum + refund.amount, 0);
  if (refunded > charge.amount_captured) throw manualReview();
  // A partial refund on a fee-bearing charge has no processor-supplied allocation.
  if (fee > 0 && (refunds.length !== 1 || refunded !== charge.amount_captured)) {
    throw new RefundRequestError('A partial refund on a charge with a processing fee requires manual allocation.', 409);
  }
  return refunds.map(refund => ({
    processorRefundId: refund.id, processorPaymentId: intent.id, status: 'succeeded' as const, amountCents: refund.amount,
    principalCents: refund.amount - fee, feeCents: fee, createdAt: new Date(refund.created * 1000).toISOString(),
  }));
}

export async function getVedaCardRefundStatus(pool: Pool, stripeForAccount: (account?: string) => Stripe,
  userId: string, input: RefundLookup) {
  const { vedaOrganizationId, vedaPatientId, vedaInvoiceId, rivioInvoiceId, processorPaymentId } = input;
  // Before merchant routing was introduced, all Rivio charges used the platform account.
  const { rows: [invoice] } = await pool.query<InvoicePayment>(
    `SELECT i.stripe_payment_intent_id, i.stripe_checkout_session_id,
      to_jsonb(i)->>'veda_stripe_merchant' AS merchant,
      to_jsonb(m) ? 'stripe_platform_merchant' AS has_merchant_mapping,
      (to_jsonb(m)->>'merchant_verified_at') IS NOT NULL AS verified_mapping,
      COALESCE((to_jsonb(m)->>'stripe_platform_merchant')::boolean, false) AS mapped_platform,
      to_jsonb(m)->>'stripe_account_id' AS mapped_account,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('id',a.processor_payment_id, 'principal',a.amount_cents,
        'fee',a.metadata->'surchargeCents', 'extra',a.metadata->'additionalPaymentCents'))
        FROM public.payment_attempts a WHERE a.invoice_id = i.id AND a.payment_processor = 'stripe'
          AND a.status IN ('succeeded','refunded') AND a.processor_payment_id IS NOT NULL), '[]'::jsonb) AS payments
      FROM public.invoices i JOIN public.veda_organization_mappings m
        ON m.veda_organization_id=i.veda_organization_id AND m.user_id=i.user_id AND m.is_active AND m.deleted_at IS NULL
      WHERE i.id=$1 AND i.user_id=$2 AND i.veda_organization_id=$3
        AND i.veda_patient_id=$4 AND i.veda_invoice_id=$5`,
    [rivioInvoiceId, userId, vedaOrganizationId, vedaPatientId, vedaInvoiceId]);
  if (!invoice) throw new RefundRequestError('Original invoice not found for this patient.', 404);
  // Old deployments only had the authenticated platform workspace. After merchant routing
  // is installed, a missing invoice snapshot can only recover to its verified platform mapping.
  const platform = (invoice.merchant === null || invoice.merchant === 'platform') &&
    (!invoice.has_merchant_mapping || (invoice.verified_mapping && invoice.mapped_platform && !invoice.mapped_account));
  if (!platform && !(invoice.has_merchant_mapping && invoice.verified_mapping && !invoice.mapped_platform &&
    invoice.merchant && /^acct_[A-Za-z0-9]+$/.test(invoice.merchant) && invoice.merchant === invoice.mapped_account)) {
    throw manualReview();
  }
  const stripe = stripeForAccount(platform ? undefined : invoice.merchant!);

  const tracked = new Set([invoice.stripe_payment_intent_id, invoice.stripe_checkout_session_id, ...invoice.payments.map(r => r.id)]
    .filter((id): id is string => typeof id === 'string' && /^(cs|pi)_[a-zA-Z0-9_]+$/.test(id)));
  const missingPayment = () => new RefundRequestError('Original Stripe payment not found on this invoice.', 404);
  if (!tracked.size || (processorPaymentId?.startsWith('cs_') && !tracked.has(processorPaymentId))) throw missingPayment();

  // A receipt may identify the same original payment by Checkout Session or PaymentIntent.
  const candidates = processorPaymentId && tracked.has(processorPaymentId) ? [processorPaymentId] : tracked;
  const originals = new Map<string, OriginalCharge>();
  const aliases = new Map<string, string>();
  for (const id of candidates) {
    const payment = await verifiedCardCharge(stripe, rivioInvoiceId, id);
    if (processorPaymentId?.startsWith('pi_') && processorPaymentId !== payment.intent.id) continue;
    aliases.set(id, payment.intent.id);
    originals.set(payment.intent.id, payment);
  }
  if (!originals.size) throw missingPayment();
  const refunds = [];
  for (const [id, original] of originals) {
    const receipts = invoice.payments.filter(r => r.id === id || aliases.get(r.id) === id);
    refunds.push(...await verifiedRefunds(stripe, original, receipts));
  }
  return { vedaOrganizationId, vedaPatientId, vedaInvoiceId, rivioInvoiceId,
    processorPaymentId: originals.size === 1 ? originals.keys().next().value : undefined, refunds };
}
