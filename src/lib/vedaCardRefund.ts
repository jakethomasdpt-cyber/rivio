import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import type Stripe from 'stripe';
import { withLockedInvoice } from './invoicePaymentSafety.ts';

export class RefundRequestError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface RefundRequest {
  vedaOrganizationId: string;
  vedaPatientId: string;
  vedaInvoiceId: string;
  rivioInvoiceId: string;
  processorPaymentId: string;
  amountCents: number;
  idempotencyKey: string;
}

export type RefundLookup = Pick<RefundRequest, 'vedaOrganizationId' | 'vedaPatientId' | 'vedaInvoiceId' | 'rivioInvoiceId'> & { processorPaymentId?: string };

export function parseRefundLookup(body: unknown): RefundLookup {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RefundRequestError('Invalid refund request.', 400);
  const input = body as Record<string, unknown>;
  function id(field: string) {
    const value = input[field];
    if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > 200) {
      throw new RefundRequestError(`Invalid ${field}.`, 400);
    }
    return value;
  }
  const rivioInvoiceId = id('rivioInvoiceId');
  const processorPaymentId = input.processorPaymentId === undefined || input.processorPaymentId === null ? undefined : id('processorPaymentId');
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(rivioInvoiceId) ||
      (processorPaymentId !== undefined && !/^(pi|cs)_[A-Za-z0-9_]+$/.test(processorPaymentId))) {
    throw new RefundRequestError('Invalid original invoice or Stripe payment ID.', 400);
  }
  return { vedaOrganizationId: id('vedaOrganizationId'), vedaPatientId: id('vedaPatientId'),
    vedaInvoiceId: id('vedaInvoiceId'), rivioInvoiceId, processorPaymentId };
}

export function parseRefundRequest(body: unknown, key: string | null): RefundRequest {
  const identity = parseRefundLookup(body);
  const input = body as Record<string, unknown>;
  if (!key || !/^[\x21-\x7e]{1,200}$/.test(key) || input.idempotencyKey !== key) {
    throw new RefundRequestError('A matching signed idempotency key is required.', 400);
  }
  if (!identity.processorPaymentId) throw new RefundRequestError('Original Stripe payment ID is required.', 400);
  const amountCents = input.amountCents;
  if (typeof amountCents !== 'number' || !Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw new RefundRequestError('amountCents must be a positive integer.', 400);
  }
  return { ...identity, processorPaymentId: identity.processorPaymentId, amountCents, idempotencyKey: key };
}

function rejected(message: string) {
  return new RefundRequestError(message, 409, 'refund_rejected');
}

function stripeId(value: string | { id: string } | null) {
  return typeof value === 'string' ? value : value?.id;
}

export async function verifiedCardCharge(stripe: Stripe, rivioInvoiceId: string, processorPaymentId: string) {
  let intentId = processorPaymentId;
  if (intentId.startsWith('cs_')) {
    const session = await stripe.checkout.sessions.retrieve(intentId);
    const sessionIntent = stripeId(session.payment_intent);
    if (!sessionIntent || session.payment_status !== 'paid' ||
        (session.metadata?.invoice_id && session.metadata.invoice_id !== rivioInvoiceId)) {
      throw rejected('The original checkout does not identify a paid invoice.');
    }
    intentId = sessionIntent;
  }
  const intent = await stripe.paymentIntents.retrieve(intentId, { expand: ['latest_charge'] });
  const charge = intent.latest_charge;
  if (intent.status !== 'succeeded' || (intent.metadata.invoice_id && intent.metadata.invoice_id !== rivioInvoiceId) ||
      !charge || typeof charge === 'string' || stripeId(charge.payment_intent) !== intentId ||
      !charge.paid || !charge.captured || charge.currency !== 'usd' || charge.payment_method_details?.type !== 'card') {
    throw rejected('The original payment is not a settled USD card charge for this invoice.');
  }

  return { intent, charge };
}

async function refundOriginalCharge(stripe: Stripe, request: RefundRequest, operationId: string, previousRefundId?: string) {
  const { charge } = await verifiedCardCharge(stripe, request.rivioInvoiceId, request.processorPaymentId);
  // A lost local commit can outlive Stripe's idempotency window. The opaque operation ID
  // on the refund remains available on the original charge after that window expires.
  let refund: Stripe.Refund | undefined;
  if (previousRefundId) {
    refund = await stripe.refunds.retrieve(previousRefundId);
  } else {
    for await (const item of stripe.refunds.list({ charge: charge.id, limit: 100 })) {
      if (item.metadata?.veda_refund_operation === operationId) { refund = item; break; }
    }
  }
  if (!refund) {
    if (request.amountCents > charge.amount_captured - charge.amount_refunded) {
      throw rejected('The amount exceeds the remaining refundable card payment.');
    }
    try {
      refund = await stripe.refunds.create({
        charge: charge.id, amount: request.amountCents, metadata: { veda_refund_operation: operationId },
      }, { idempotencyKey: `veda-refund:${operationId}` });
    } catch (error) {
      // A Dashboard refund can consume the remainder between retrieval and creation.
      const code = (error as { code?: string }).code;
      if (code === 'charge_already_refunded' || code === 'amount_too_large' || code === 'charge_disputed') {
        throw rejected('Stripe cannot refund this amount from the original charge.');
      }
      throw error;
    }
  }
  if (stripeId(refund.charge) !== charge.id || refund.currency !== 'usd' ||
      refund.amount !== request.amountCents || refund.metadata?.veda_refund_operation !== operationId) {
    throw new Error('Unexpected processor refund identity.');
  }
  const status = refund.status === 'succeeded' ? 'succeeded'
    : refund.status === 'failed' || refund.status === 'canceled' ? 'failed' : 'pending';
  return { status, processorRefundId: refund.id, processorPaymentId: request.processorPaymentId,
    rivioInvoiceId: request.rivioInvoiceId, amountCents: request.amountCents };
}

export async function refundVedaCardPayment(pool: Pool, stripe: Stripe, userId: string, request: RefundRequest) {
  const { rivioInvoiceId, processorPaymentId, idempotencyKey } = request;
  const scope = `veda.payment.refund:${request.vedaOrganizationId}`;
  const fingerprint = createHash('sha256').update(JSON.stringify([
    request.vedaOrganizationId, request.vedaPatientId, request.vedaInvoiceId, rivioInvoiceId, processorPaymentId, request.amountCents,
  ])).digest('hex');

  // Commit the operation ID before contacting Stripe. Reuse the same operation even
  // after a process crash, lost response, deployment, or database transaction rollback.
  const reservation = await withLockedInvoice(pool, rivioInvoiceId, async (db, invoice) => {
    if (invoice.user_id !== userId || invoice.veda_organization_id !== request.vedaOrganizationId ||
        invoice.veda_patient_id !== request.vedaPatientId || invoice.veda_invoice_id !== request.vedaInvoiceId) {
      throw new RefundRequestError('Original invoice not found for this patient.', 404);
    }
    if (processorPaymentId !== invoice.stripe_payment_intent_id && processorPaymentId !== invoice.stripe_checkout_session_id) {
      const attempt = await db.query(`SELECT 1 FROM public.payment_attempts WHERE invoice_id=$1
        AND processor_payment_id=$2 AND payment_processor='stripe' AND status IN ('succeeded','refunded')`,
      [rivioInvoiceId, processorPaymentId]);
      if (!attempt.rowCount) throw new RefundRequestError('Original payment not found on this invoice.', 404);
    }
    const result = await db.query(`INSERT INTO public.idempotency_keys(scope,key,response_body)
      VALUES ($1,$2,jsonb_build_object('fingerprint',$3::text))
      ON CONFLICT(scope,key) DO UPDATE SET key=EXCLUDED.key RETURNING id,response_body`, [scope, idempotencyKey, fingerprint]);
    const row = result.rows[0];
    if (row.response_body?.fingerprint !== fingerprint) throw new RefundRequestError('Refund key already used with different details.', 409);
    return row.id as string;
  });

  const result = await withLockedInvoice(pool, rivioInvoiceId, async db => {
    const { rows } = await db.query('SELECT response_body FROM public.idempotency_keys WHERE id=$1 FOR UPDATE', [reservation]);
    const stored = rows[0].response_body;
    if (stored.rejection) return { rejection: stored.rejection as string };
    try {
      const outcome = await refundOriginalCharge(stripe, request, reservation, stored.outcome?.processorRefundId);
      await db.query(`UPDATE public.idempotency_keys SET response_body=$2, response_status=200, completed_at=now() WHERE id=$1`,
        [reservation, { fingerprint, outcome }]);
      if (outcome.status !== stored.outcome?.status) {
        await db.query(`INSERT INTO public.invoice_events(invoice_id,event_type,payload) VALUES ($1,'card_refund',$2)`, [rivioInvoiceId, outcome]);
      }
      return { outcome };
    } catch (error) {
      if (!(error instanceof RefundRequestError) || error.code !== 'refund_rejected') throw error;
      if (stored.outcome?.processorRefundId) throw new Error('Could not verify previously recorded refund.');
      await db.query(`UPDATE public.idempotency_keys SET response_body=$2, response_status=409, completed_at=now() WHERE id=$1`,
        [reservation, { fingerprint, rejection: error.message }]);
      return { rejection: error.message };
    }
  });
  if (result.rejection) throw rejected(result.rejection);
  return result.outcome!;
}
