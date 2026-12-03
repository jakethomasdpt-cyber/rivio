import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import Stripe from 'stripe';
import { getDatabasePool, createDatabaseClient } from './database';
import { generateInvoiceNumber, saveOrganizationName } from './integrationBranding';
import { InvoicePaymentConflict, retireHostedCheckoutForManualCharge, withLockedInvoice } from './invoicePaymentSafety';
import { emitVedaInvoiceEvent, resolveVedaMerchantTenant } from './vedaIntegration';
import { boundCardStatus } from './vedaCardSettlement';
import { getMerchantReadiness } from './vedaMerchantSetup';

export class CardOperationError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

type Identity = ReturnType<typeof chargeIdentity>;
type Operation = {
  organization_id: string; operation_id: string; patient_id: string; veda_invoice_id: string;
  merchant_account_id: string; invoice_id: string; amount_cents: number; previous_paid_cents: number;
  fingerprint: string; invoice_number: string; payment_method_token: string | null; status: 'processing' | 'paid' | 'payment_failed'; intent_id: string | null;
  webhook_delivered_at: Date | null; card_brand: string | null; card_last4: string | null; paid_at: Date | null;
};

function required(value: unknown, field: string) {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new CardOperationError('Invalid ' + field, 400);
  return value.trim();
}

export function chargeIdentity(body: Record<string, unknown>) {
  const operationId = required(body.operationId, 'operationId');
  const merchantAccountId = required(body.merchantAccountId, 'merchantAccountId');
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(operationId)
    || !(merchantAccountId === 'platform' || /^acct_[A-Za-z0-9]+$/.test(merchantAccountId))) {
    throw new CardOperationError('Invalid card payment identity.', 400);
  }
  return { operationId, merchantAccountId, vedaOrganizationId: required(body.vedaOrganizationId, 'vedaOrganizationId'),
    vedaPatientId: required(body.vedaPatientId, 'vedaPatientId'), vedaInvoiceId: required(body.vedaInvoiceId, 'vedaInvoiceId') };
}

export function stripeForMerchant(account: string) {
  return new Stripe(process.env.STRIPE_SECRET_KEY!, { apiVersion: '2026-03-25.dahlia',
    ...(account === 'platform' ? {} : { stripeAccount: account }) });
}

function assertIdentity(op: Operation, id: Identity) {
  if (op.organization_id !== id.vedaOrganizationId || op.patient_id !== id.vedaPatientId ||
      op.veda_invoice_id !== id.vedaInvoiceId || op.merchant_account_id !== id.merchantAccountId) {
    throw new CardOperationError('Payment operation belongs to different details.', 409);
  }
}

async function readOperation(id: Identity) {
  const { rows } = await getDatabasePool().query<Operation>(
    'SELECT * FROM public.veda_card_operations WHERE organization_id=$1 AND operation_id=$2', [id.vedaOrganizationId, id.operationId]);
  if (rows[0]) assertIdentity(rows[0], id);
  return rows[0];
}

function result(op: Operation) {
  return { operationId: op.operation_id, merchantAccountId: op.merchant_account_id, vedaPatientId: op.patient_id,
    vedaInvoiceId: op.veda_invoice_id, vedaOrganizationId: op.organization_id, rivioInvoiceId: op.invoice_id,
    amountCents: op.amount_cents, currency: 'USD', previousProviderPaidCents: op.previous_paid_cents,
    cumulativeProviderPaidCents: op.previous_paid_cents + (op.status === 'paid' ? op.amount_cents : 0),
    status: op.status, invoiceNumber: op.invoice_number, processorPaymentId: op.intent_id, rivioPaymentId: op.intent_id, paidAt: op.paid_at,
    cardBrand: op.card_brand, cardLast4: op.card_last4 };
}

type Line = { label: string; quantity: number; unitAmountCents: number; totalAmountCents: number; sourceType: string };
type Charge = { identity: Identity; amount: number; lines: Line[]; pm: string; existing: string | null; fingerprint: string;
  patientName: string; patientEmail: string; patientPhone: string | null };

function paymentTerms(body: Record<string, any>): Charge {
  const identity = chargeIdentity(body);
  const amount = body.amountCents;
  const pm = body.paymentMethod?.paymentMethodId;
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 99999999 || body.currency?.toUpperCase() !== 'USD'
    || typeof pm !== 'string' || !/^pm_[A-Za-z0-9_]+$/.test(pm)) throw new CardOperationError('Invalid amount, currency or card token.', 400);
  const existing = body.existingRivioInvoiceId ? required(body.existingRivioInvoiceId, 'existingRivioInvoiceId') : null;
  if (body.lines !== undefined && !Array.isArray(body.lines)) throw new CardOperationError('Invalid invoice lines.',400);
  const lines: Line[] = (body.lines?.length ? body.lines : [{ label: 'Card payment', quantity: 1, unitAmountCents: amount,
    totalAmountCents: amount, sourceType: 'custom' }]).map((line: Line) => {
    if (!line || !['cash_visit','insurance_claim','insurance_visit','custom'].includes(line.sourceType) ||
        !Number.isFinite(line.quantity) || line.quantity <= 0 || !Number.isSafeInteger(line.unitAmountCents) || line.unitAmountCents <= 0 ||
        !Number.isSafeInteger(line.totalAmountCents) || line.totalAmountCents <= 0) throw new CardOperationError('Invalid invoice line.', 400);
    return { label: required(line.label, 'line label'), quantity: line.quantity, unitAmountCents: line.unitAmountCents,
      totalAmountCents: line.totalAmountCents, sourceType: line.sourceType };
  });
  if (lines.reduce((sum, line) => sum + line.totalAmountCents, 0) !== amount) throw new CardOperationError('Line amounts must equal the charge.', 400);
  return { identity, amount, lines, pm, existing,
    fingerprint: createHash('sha256').update(JSON.stringify([identity,amount,lines,existing,pm])).digest('hex'),
    patientName: body.patient?.name || 'Patient', patientEmail: body.patient?.email || identity.vedaPatientId + '@veda.local',
    patientPhone: body.patient?.phone || null };
}

async function createInvoice(db: PoolClient, input: Charge, userId: string, providerName: string) {
  const id = input.identity;
  const customer = await db.query('SELECT client_id FROM public.veda_integration_customers WHERE veda_organization_id=$1 AND veda_patient_id=$2 AND user_id=$3',
    [id.vedaOrganizationId,id.vedaPatientId,userId]);
  let clientId = customer.rows[0]?.client_id;
  if (!clientId) {
    const created = await db.query('INSERT INTO public.clients(user_id,name,email,phone) VALUES ($1,$2,$3,$4) RETURNING id',
      [userId,input.patientName,input.patientEmail,input.patientPhone]);
    clientId = created.rows[0].id;
    await db.query(`INSERT INTO public.veda_integration_customers(veda_organization_id,veda_patient_id,rivio_customer_id,client_id,user_id,patient_name,patient_email)
      VALUES ($1,$2,$3,$3,$4,$5,$6)`, [id.vedaOrganizationId,id.vedaPatientId,clientId,userId,input.patientName,input.patientEmail]);
  }
  let invoice;
  for (let i=0; i<10 && !invoice; i++) {
    const inserted = await db.query(`INSERT INTO public.invoices(user_id,client_id,invoice_number,subtotal,total,due_date,reminder_enabled,
      accept_ach,accept_wallet,veda_organization_id,veda_patient_id,veda_invoice_id,veda_metadata)
      VALUES ($1,$2,$3,$4,$4,CURRENT_DATE,false,false,false,$5,$6,$7,'{"manualCharge":true}') ON CONFLICT(invoice_number) DO NOTHING RETURNING *`,
      [userId,clientId,generateInvoiceNumber(),input.amount/100,id.vedaOrganizationId,id.vedaPatientId,id.vedaInvoiceId]);
    invoice = inserted.rows[0];
  }
  if (!invoice) throw new Error('Could not allocate invoice number.');
  for (const [index,line] of input.lines.entries()) {
    await db.query(`INSERT INTO public.line_items(invoice_id,service,provider,rate,quantity,amount,sort_order,veda_source_type)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [invoice.id,line.label,providerName,line.unitAmountCents/100,line.quantity,line.totalAmountCents/100,index,line.sourceType]);
  }
  return invoice;
}

class RejectedCharge extends Error {}

async function lockCharge(db: PoolClient, id: Identity) {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['payment:' + id.vedaOrganizationId + ':' + id.operationId]);
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [id.vedaOrganizationId + ':' + id.vedaPatientId]);
}

async function savedRejection(id: Identity, fingerprint?: string, db: Pick<PoolClient, 'query'> = getDatabasePool()) {
  const { rows } = await db.query("SELECT response_body FROM public.idempotency_keys WHERE scope=$1 AND key=$2",
    ['veda.card.rejection:' + id.vedaOrganizationId, id.operationId]);
  const item = rows[0]?.response_body;
  if (!item) return null;
  if (item.result.vedaPatientId !== id.vedaPatientId || item.result.vedaInvoiceId !== id.vedaInvoiceId ||
      item.result.merchantAccountId !== id.merchantAccountId || (fingerprint && item.fingerprint && item.fingerprint !== fingerprint)) {
    throw new CardOperationError('Payment operation belongs to different details.', 409);
  }
  return item.result;
}

async function persistRejection(terms: { identity: Identity; fingerprint?: string; amount: number }, message: string) {
  const id = terms.identity;
  const db = await getDatabasePool().connect();
  try {
    await db.query('BEGIN');
    await lockCharge(db,id);
    const op = await db.query<Operation>('SELECT * FROM public.veda_card_operations WHERE organization_id=$1 AND operation_id=$2', [id.vedaOrganizationId,id.operationId]);
    if (op.rows[0]) {
      assertIdentity(op.rows[0],id);
      if ((terms.fingerprint && op.rows[0].fingerprint !== terms.fingerprint) || op.rows[0].amount_cents !== terms.amount) throw new CardOperationError('Operation changed.',409);
      await db.query('COMMIT');
      return result(op.rows[0]);
    }
    const outcome = { ...id, amountCents:terms.amount, currency:'USD', status:'payment_failed', error:message };
    await db.query(`INSERT INTO public.idempotency_keys(scope,key,response_status,response_body,completed_at)
      VALUES ($1,$2,402,$3,now()) ON CONFLICT(scope,key) DO NOTHING`, ['veda.card.rejection:' + id.vedaOrganizationId,id.operationId,
      { fingerprint:terms.fingerprint, result:outcome }]);
    const saved = await savedRejection(id,terms.fingerprint,db);
    if (saved.amountCents !== terms.amount) throw new CardOperationError('Operation changed.',409);
    await db.query('COMMIT');
    return saved;
  } catch (error) { await db.query('ROLLBACK'); throw error; } finally { db.release(); }
}

async function reserve(input: Charge, card: Stripe.PaymentMethod | undefined, tenant: NonNullable<Awaited<ReturnType<typeof resolveVedaMerchantTenant>>>, stripe: Stripe) {
  const id = input.identity;
  const db = await getDatabasePool().connect();
  try {
    await db.query('BEGIN');
    await lockCharge(db,id);
    const rejected = await savedRejection(id,input.fingerprint,db);
    if (rejected) throw new RejectedCharge(rejected.error);
    const previous = await db.query<Operation>('SELECT * FROM public.veda_card_operations WHERE organization_id=$1 AND operation_id=$2', [id.vedaOrganizationId,id.operationId]);
    if (previous.rows[0]) {
      assertIdentity(previous.rows[0], id);
      if (previous.rows[0].fingerprint !== input.fingerprint) throw new CardOperationError('Operation already used with different payment details.', 409);
      await db.query('COMMIT');
      return previous.rows[0];
    }
    const merchant = await db.query(`SELECT 1 FROM public.veda_organization_mappings m JOIN public.workspaces w
      ON w.id=m.workspace_id AND w.user_id=m.user_id WHERE m.veda_organization_id=$1 AND m.user_id=$2
      AND m.is_active AND m.deleted_at IS NULL AND m.merchant_verified_at IS NOT NULL
      AND (CASE WHEN m.stripe_platform_merchant THEN 'platform' ELSE m.stripe_account_id END)=$3 FOR SHARE OF m`,
      [id.vedaOrganizationId,tenant.user_id,id.merchantAccountId]);
    if (!merchant.rowCount) throw new RejectedCharge('Merchant setup changed before charging.');
    const existing = await db.query('SELECT * FROM public.invoices WHERE veda_organization_id=$1 AND veda_invoice_id=$2 FOR UPDATE',
      [id.vedaOrganizationId,id.vedaInvoiceId]);
    let invoice = existing.rows[0];
    if (input.existing && invoice?.id !== input.existing) throw new RejectedCharge('Original invoice is unavailable.');
    if (!invoice) invoice = await createInvoice(db, input, tenant.user_id, tenant.providerName);
    if (invoice.user_id !== tenant.user_id || invoice.veda_patient_id !== id.vedaPatientId || invoice.veda_stripe_merchant !== id.merchantAccountId ||
      ['paid','cancelled','refunded'].includes(invoice.status) || invoice.paid_date || invoice.veda_metadata?.paymentSafetyPending)
      throw new RejectedCharge('Invoice is no longer available for this charge.');
    const paid = Math.round(Number(invoice.paid_amount) * 100);
    if (input.amount > Math.round(Number(invoice.total)*100)-paid) throw new RejectedCharge('Payment exceeds the outstanding invoice balance.');
    const pending = await db.query(`SELECT 1 FROM public.veda_card_operations WHERE invoice_id=$1 AND status='processing'
      UNION ALL SELECT 1 FROM public.payment_attempts WHERE invoice_id=$1 AND status='pending' LIMIT 1`, [invoice.id]);
    if (pending.rowCount) throw new RejectedCharge('Another payment is processing for this invoice.');
    if (existing.rows.length) {
      const previous = await db.query<{ intent_id: string }>("SELECT intent_id FROM public.veda_card_operations WHERE invoice_id=$1 AND status='paid'", [invoice.id]);
      await retireHostedCheckoutForManualCharge(stripe,invoice,new Set(previous.rows.map(row => row.intent_id)));
    }
    const reserved = await db.query<Operation>(`INSERT INTO public.veda_card_operations(organization_id,operation_id,patient_id,veda_invoice_id,
      invoice_id,merchant_account_id,amount_cents,previous_paid_cents,fingerprint,invoice_number,payment_method_token,card_brand,card_last4)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`, [id.vedaOrganizationId,id.operationId,id.vedaPatientId,id.vedaInvoiceId,invoice.id,id.merchantAccountId,input.amount,paid,input.fingerprint,invoice.invoice_number,input.pm,card?.card?.brand,card?.card?.last4]);
    await db.query('COMMIT');
    return reserved.rows[0];
  } catch (error) { await db.query('ROLLBACK'); throw error; } finally { db.release(); }
}

async function verifiedTenant(id: Identity, includeInactive = false) {
  const tenant = await resolveVedaMerchantTenant(id.vedaOrganizationId,includeInactive);
  if (!tenant || tenant.merchantAccountId !== id.merchantAccountId) throw new CardOperationError('Merchant account is unavailable for this practice.', 409);
  return tenant;
}

async function applyIntent(op: Operation, intent: Stripe.PaymentIntent) {
  const status = boundCardStatus(op,intent);
  if (status === 'processing') return op;
  const paid = status === 'paid';
  const settled = await withLockedInvoice(getDatabasePool(),op.invoice_id, async (db, invoice) => {
    const locked = (await db.query<Operation>('SELECT * FROM public.veda_card_operations WHERE organization_id=$1 AND operation_id=$2 FOR UPDATE',
      [op.organization_id,op.operation_id])).rows[0];
    if (locked.status !== 'processing') return { op: locked, changed: false };
    if (invoice.veda_organization_id !== op.organization_id || invoice.veda_patient_id !== op.patient_id ||
        invoice.veda_invoice_id !== op.veda_invoice_id || invoice.veda_stripe_merchant !== op.merchant_account_id ||
        Math.round(Number(invoice.paid_amount)*100) !== op.previous_paid_cents) throw new Error('Invoice changed before settlement.');
    const cumulative = op.previous_paid_cents + op.amount_cents;
    if (paid) {
      await db.query(`UPDATE public.invoices SET paid_amount=$2::numeric/100, status=CASE WHEN $2::numeric=round(total*100) THEN 'paid' ELSE status END,
        paid_date=CASE WHEN $2::numeric=round(total*100) THEN CURRENT_DATE ELSE NULL END,
        payment_method='stripe',stripe_payment_intent_id=$3,latest_payment_failure=NULL,updated_at=now() WHERE id=$1`,
        [op.invoice_id,cumulative,intent.id]);
      await db.query(`INSERT INTO public.timeline_events(invoice_id,event_type,description,metadata) VALUES ($1,'paid','Staff-entered card payment',$2)`,
        [op.invoice_id, { amountCents: op.amount_cents, operationId: op.operation_id }]);
    }
    await db.query(`INSERT INTO public.payment_attempts(invoice_id,status,amount_cents,payment_method,payment_processor,processor_payment_id,metadata)
      VALUES ($1,$2,$3,'card','stripe',$4,$5)
      ON CONFLICT(payment_processor,processor_payment_id) WHERE payment_processor IS NOT NULL AND processor_payment_id IS NOT NULL
      DO UPDATE SET status=EXCLUDED.status, metadata=payment_attempts.metadata || EXCLUDED.metadata`,
      [op.invoice_id,paid?'succeeded':'failed',op.amount_cents,intent.id,{ operationId: op.operation_id, merchantAccountId: op.merchant_account_id, principalCents: op.amount_cents, surchargeCents: 0, chargedAmountCents: op.amount_cents }]);
    const saved = await db.query<Operation>(`UPDATE public.veda_card_operations SET status=$3,paid_at=CASE WHEN $3='paid' THEN now() END
      WHERE organization_id=$1 AND operation_id=$2 RETURNING *`, [op.organization_id,op.operation_id,paid?'paid':'payment_failed']);
    return { op: saved.rows[0], changed: true };
  });
  if (settled.changed) await notifyOperation(settled.op,false);
  return settled.op;
}

async function notifyOperation(op: Operation, requireDelivery: boolean) {
  if (op.status === 'processing' || op.webhook_delivered_at) return;
  const delivered = await emitVedaInvoiceEvent({
    eventType: op.status === 'paid' ? 'invoice.paid' : 'invoice.payment_failed',
    invoiceId: op.invoice_id, paymentProcessor: 'stripe', processorPaymentId: op.intent_id,
    paymentMethod:'card', metadata: result(op),
  });
  if (delivered) {
    await getDatabasePool().query(`UPDATE public.veda_card_operations SET webhook_delivered_at=now()
      WHERE organization_id=$1 AND operation_id=$2 AND webhook_delivered_at IS NULL`, [op.organization_id,op.operation_id]);
    op.webhook_delivered_at = new Date();
  } else if (requireDelivery) {
    throw new Error('Manual settlement webhook awaiting delivery.');
  }
}

async function advance(op: Operation, stripe: Stripe, confirm: boolean) {
  if (op.status !== 'processing') return op;
  if (!op.intent_id) {
    // Creating an unconfirmed intent moves no money. Persist its ID before the first
    // confirm, so even a lost response past Stripe's idempotency window cannot charge twice.
    let intent: Stripe.PaymentIntent;
    try {
      intent = await stripe.paymentIntents.create({ amount: op.amount_cents, currency:'usd',
      payment_method_types:['card'], payment_method:op.payment_method_token!, confirmation_method:'manual',
      metadata:{ manualCharge:'true', surcharge_amount:'0', operationId:op.operation_id, invoice_id:op.invoice_id, merchantAccountId:op.merchant_account_id,
        vedaOrganizationId:op.organization_id, vedaPatientId:op.patient_id, vedaInvoiceId:op.veda_invoice_id } },
      { idempotencyKey:'veda:intent:' + op.organization_id + ':' + op.operation_id });
    } catch (error) {
      if (!(error instanceof Stripe.errors.StripeInvalidRequestError) || error.statusCode !== 400) throw error;
      // Stripe refused creation of the unconfirmed intent. Serialize with another worker
      // recording a successful create response; only the stored intent can be confirmed.
      const rejected = await getDatabasePool().query<Operation>(`UPDATE public.veda_card_operations
        SET status='payment_failed', payment_method_token=NULL WHERE organization_id=$1 AND operation_id=$2
        AND status='processing' AND intent_id IS NULL RETURNING *`, [op.organization_id,op.operation_id]);
      if (rejected.rows.length) return rejected.rows[0];
      throw error;
    }
    op = (await getDatabasePool().query<Operation>(`UPDATE public.veda_card_operations SET intent_id=COALESCE(intent_id,$3),
      payment_method_token=NULL WHERE organization_id=$1 AND operation_id=$2 RETURNING *`,
      [op.organization_id,op.operation_id,intent.id])).rows[0];
  }
  if (op.status !== 'processing') return op;
  if (!op.intent_id) throw new Error('Payment intent was not reserved.');
  let intent = await stripe.paymentIntents.retrieve(op.intent_id);
  if (confirm && intent.status === 'requires_confirmation') {
    try {
      intent = await stripe.paymentIntents.confirm(intent.id, { error_on_requires_action: true },
        { idempotencyKey: 'veda:confirm:' + op.organization_id + ':' + op.operation_id });
    } catch (error) {
      if (!(error instanceof Stripe.errors.StripeCardError)) throw error;
      intent = await stripe.paymentIntents.retrieve(intent.id);
    }
  }
  // Cardholder authentication takes place on the patient checkout. Ensure no staff-entered
  // intent can later complete before authorizing another payment.
  if (intent.status === 'requires_action') intent = await stripe.paymentIntents.cancel(intent.id);
  return applyIntent(op,intent);
}

export async function chargeCard(body: Record<string, any>, key: string | null) {
  const terms = paymentTerms(body);
  if (!key || key.length > 255) throw new CardOperationError('An idempotency key is required.', 400);
  const { identity: id } = terms;
  const tenant = await verifiedTenant(id);
  const rejected = await savedRejection(id,terms.fingerprint);
  if (rejected) {
    if (rejected.amountCents !== terms.amount) throw new CardOperationError('Operation changed.',409);
    return rejected;
  }
  try {
    const stripe = stripeForMerchant(id.merchantAccountId);
    const existing = await readOperation(id);
    if (!existing) {
      if (terms.amount < 50) throw new RejectedCharge('Enter a card payment of at least $0.50.');
      const readiness = await getMerchantReadiness(id.vedaOrganizationId);
      if (!readiness.ready || readiness.merchantAccountId !== id.merchantAccountId) throw new RejectedCharge('Merchant is not ready for this payment.');
    }
    // Retrieve the browser token on precisely the same account used for settlement.
    let card: Stripe.PaymentMethod | undefined;
    if (!existing) {
      try { card = await stripe.paymentMethods.retrieve(terms.pm); }
      catch (error) {
        if (error instanceof Stripe.errors.StripeInvalidRequestError) throw new RejectedCharge('This card token cannot be used by this practice.');
        throw error;
      }
      if (card.type !== 'card' || card.customer) throw new RejectedCharge('Enter a new card for this payment.');
    }
    if (!existing) tenant.providerName = await saveOrganizationName(createDatabaseClient(), tenant, body.vedaOrganizationName);
    let op = await reserve(terms,card,tenant,stripe);
    if (op.status !== 'processing') return result(op);
    op = await advance(op,stripe,true);
    return result(op);
  } catch (error) {
    if (error instanceof RejectedCharge || error instanceof InvoicePaymentConflict) return persistRejection(terms,error.message);
    throw error;
  }
}

export async function cardStatus(body: Record<string, unknown>) {
  const id = chargeIdentity(body);
  await verifiedTenant(id,true);
  const op = await readOperation(id);
  if (!op) {
    if (body.expireIfAbsent === true) {
      if (typeof body.amountCents !== 'number' || !Number.isSafeInteger(body.amountCents) || body.amountCents <= 0 ||
          body.currency !== 'USD') throw new CardOperationError('Original amount and currency required to expire this operation.',400);
      return persistRejection({ identity:id, amount:body.amountCents },'This card operation expired before it reached the processor.');
    }
    return await savedRejection(id) ?? { ...id, status:'not_found' };
  }
  return result(await advance(op,stripeForMerchant(op.merchant_account_id),true));
}

export async function manualCardWebhook(account: string, intent: Stripe.PaymentIntent) {
  const { rows } = await getDatabasePool().query<Operation>('SELECT * FROM public.veda_card_operations WHERE merchant_account_id=$1 AND intent_id=$2', [account,intent.id]);
  if (!rows[0]) return false;
  // Re-fetch from the original account to resolve out-of-order failure/success events.
  const op = await advance(rows[0],stripeForMerchant(account),false);
  await notifyOperation(op,true);
  return true;
}
