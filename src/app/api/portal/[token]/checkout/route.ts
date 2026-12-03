import { stripeForInvoice } from '@/lib/invoiceMerchant';
import { invoiceBalanceCents, invoiceSurchargeCents, MAX_CHECKOUT_CENTS } from '@/lib/portalPaymentAmounts';
import { invoiceBranding, brandInvoiceItems } from '@/lib/integrationBranding';
import { createCheckoutForLockedInvoice, InvoicePaymentConflict } from '@/lib/invoicePaymentSafety';
import { getDatabasePool, createDatabaseClient } from '@/lib/database';
import { NextRequest, NextResponse } from 'next/server';
import Stripe from 'stripe';

/**
 * Public Stripe checkout endpoint — authenticated by portal token, not user session.
 * Called by the client-facing payment portal (no login required).
 *
 * Supports:
 *  - Credit card surcharge (configurable per workspace)
 *  - Stripe Customer creation/reuse for saved payment methods
 *  - ACH with automatic bank account saving via Financial Connections
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  try {
    const { token: portalToken } = await params;
    const body = await request.json();
    const { payment_method } = body;
    const useHsa = payment_method === 'hsa';

    const useElements = body.ui_mode === 'elements';
    if (useHsa && useElements && body.hsa_wallet === 'link') {
      return NextResponse.json({ error: 'Refresh the invoice to enter your HSA or FSA card directly.' }, { status: 409 });
    }
    if (body.hsa_wallet !== undefined) {
      return NextResponse.json({ error: 'Unsupported HSA wallet selection.' }, { status: 400 });
    }
    if (body.ui_mode !== undefined && (!useElements || (!useHsa && payment_method !== 'wallet'))) {
      return NextResponse.json({ error: 'Unsupported checkout mode.' }, { status: 400 });
    }

    const additionalCents = body.additional_payment_cents === undefined ? 0 : body.additional_payment_cents;
    if (!Number.isSafeInteger(additionalCents) || additionalCents < 0 || additionalCents > MAX_CHECKOUT_CENTS) {
      return NextResponse.json({ error: 'Additional payment must be a nonnegative amount in whole cents.' }, { status: 400 });
    }

    if (useHsa && additionalCents > 0) {
      return NextResponse.json({ error: 'HSA checkout only accepts the invoice balance. Remove the optional additional payment.' }, { status: 400 });
    }
    if (useHsa && !useElements) {
      return NextResponse.json({ error: 'Refresh the invoice to enter your HSA card.' }, { status: 409 });
    }

    const dbClient = createDatabaseClient();

    // Look up invoice by portal token — no user session needed
    const { data: invoice, error: invoiceError } = await dbClient
      .from('invoices')
      .select('*, clients(id, name, email, stripe_customer_id)')
      .eq('portal_token', portalToken)
      .single();

    if (invoiceError || !invoice) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    // Check token expiration
    if (invoice.portal_token_expires_at) {
      const expiresAt = new Date(invoice.portal_token_expires_at);
      if (expiresAt < new Date()) {
        return NextResponse.json(
          { error: 'This invoice link has expired. Please contact your provider.' },
          { status: 410 }
        );
      }
    }

    // Must not already be paid or cancelled
    if (invoice.status === 'paid' || invoice.status === 'cancelled') {
      return NextResponse.json(
        { error: 'This invoice cannot be paid.' },
        { status: 400 }
      );
    }

    if (useHsa && invoice.accept_credit_card === false) {
      return NextResponse.json({ error: 'HSA card payments are unavailable for this invoice.' }, { status: 400 });
    }
    if (payment_method === 'wallet' && invoice.accept_wallet !== true) {
      return NextResponse.json({ error: 'Wallet payments are unavailable for this invoice.' }, { status: 400 });
    }

    // Get line items
    const { data: lineItems } = await dbClient
      .from('line_items')
      .select('*')
      .eq('invoice_id', invoice.id);

    if (!lineItems || lineItems.length === 0) {
      return NextResponse.json(
        { error: 'Invoice has no line items' },
        { status: 400 }
      );
    }

    // Get workspace settings for surcharge config
    const { data: rawWorkspace } = await dbClient
      .from('workspaces')
      .select('business_name, card_surcharge_rate, surcharge_enabled, surcharge_label')
      .eq('user_id', invoice.user_id)
      .single();
    const { workspace } = await invoiceBranding(dbClient, invoice, rawWorkspace);

    const { stripe, stripeAccount } = await stripeForInvoice(invoice);

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';

    // Determine payment method types
    const useAch = payment_method === 'ach';
    if (useAch && invoice.accept_ach !== true) {
      return NextResponse.json({ error: 'Bank transfer is unavailable for this invoice.' }, { status: 400 });
    }

    const paymentMethods: Stripe.Checkout.SessionCreateParams.PaymentMethodType[] = useAch
      ? ['us_bank_account']
      : ['card'];

    const surchargeRate = Number(workspace?.card_surcharge_rate) || 0;
    const surchargeLabel = workspace?.surcharge_label || 'Processing fee';
    const balanceCents = invoiceBalanceCents(Number(invoice.total), Number(invoice.paid_amount || 0));
    const surchargeCents = !useAch && !useHsa && workspace?.surcharge_enabled !== false && surchargeRate > 0
      ? invoiceSurchargeCents(balanceCents / 100, surchargeRate) : 0;
    const surchargeAmount = surchargeCents / 100;
    if (balanceCents + surchargeCents + additionalCents > MAX_CHECKOUT_CENTS) {
      return NextResponse.json({ error: 'The checkout total exceeds the maximum payment amount.' }, { status: 400 });
    }

    const amountCents = balanceCents + surchargeCents + additionalCents;
    if (useElements && (!Number.isSafeInteger(body.expected_total_cents) || body.expected_total_cents <= 0)) {
      return NextResponse.json({ error: 'An expected payment total in whole cents is required.' }, { status: 400 });
    }
    if (useElements && body.expected_total_cents !== amountCents) {
      return NextResponse.json({ error: 'The payment total changed. Refresh the invoice before paying.' }, { status: 409 });
    }

    // ── Stripe Customer (get or create) ──────────────────────────────────
    // Reuse existing Stripe Customer for returning clients, or create one.
    // This enables saved payment methods for future invoices.
    const client = Array.isArray(invoice.clients) ? invoice.clients[0] : invoice.clients;
    let stripeCustomerId = stripeAccount ? null : client?.stripe_customer_id || null;

    if (!useHsa && !stripeCustomerId && client) {
      // Create a new Stripe Customer
      const customer = await stripe.customers.create({
        name: client.name || undefined,
        email: client.email || undefined,
        metadata: {
          pt365_client_id: client.id,
          invoice_user_id: invoice.user_id,
        },
      }, { idempotencyKey: `portal-customer:${invoice.user_id}:${client.id}` });
      stripeCustomerId = customer.id;

      // Save Stripe Customer ID back to client record
      if (!stripeAccount) await dbClient
        .from('clients')
        .update({ stripe_customer_id: customer.id })
        .eq('id', client.id);
    }

    // ── Build Stripe line items ──────────────────────────────────────────
    const invoiceItems = brandInvoiceItems(invoice, workspace, lineItems).map((item) => ({
      price_data: {
        currency: 'usd',
        product_data: {
          name: item.service,
          description: item.provider ? `Provider: ${item.provider}` : undefined,
        },
        unit_amount: Math.round(Number(item.rate) * 100),
      },
      quantity: Number(item.quantity),
    }));

    // Taxes, discounts, or fractional quantities can make the stored balance
    // differ from Stripe's integer-quantity line items. Charge the displayed balance.
    const itemTotal = invoiceItems.reduce((sum, item) => sum + item.price_data.unit_amount * item.quantity, 0);
    const canItemize = itemTotal === balanceCents && invoiceItems.every(item =>
      Number.isSafeInteger(item.quantity) && item.quantity > 0 && item.price_data.unit_amount >= 0);
    const stripeLineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = canItemize ? invoiceItems : [{
      price_data: { currency: 'usd', product_data: { name: 'Invoice balance' }, unit_amount: balanceCents },
      quantity: 1,
    }];

    if (surchargeAmount > 0) {
      stripeLineItems.push({
        price_data: {
          currency: 'usd',
          product_data: {
            name: surchargeLabel,
            description: `${surchargeRate}% card processing fee`,
          },
          unit_amount: surchargeCents,
        },
        quantity: 1,
      });
    }

    if (additionalCents > 0) {
      stripeLineItems.push({
        price_data: {
          currency: 'usd',
          product_data: { name: 'Additional payment (optional)' },
          unit_amount: additionalCents,
        },
        quantity: 1,
      });
    }

    const paymentMetadata = {
      invoice_id: invoice.id,
      ...(useHsa ? { selected_payment_method: 'hsa' } : {}),
      portal_token: portalToken,
      surcharge_amount: String(surchargeAmount),
      additional_payment_cents: String(additionalCents),
    };
    // ── Create Stripe Checkout Session ───────────────────────────────────
    const sessionParams: Stripe.Checkout.SessionCreateParams = {
      payment_method_types: paymentMethods,
      mode: 'payment',
      ...(useHsa ? {
        customer_email: client?.email || undefined,
        wallet_options: { link: { display: 'never' } },
      } : { customer: stripeCustomerId || undefined }),
      line_items: stripeLineItems,
      ...(useElements ? {
        ui_mode: 'elements',
        return_url: `${appUrl}/portal/${portalToken}?payment=success`,
      } : {
        success_url: `${appUrl}/portal/${portalToken}?payment=success`,
        cancel_url: `${appUrl}/portal/${portalToken}`,
      }),
      metadata: { ...paymentMetadata, user_id: invoice.user_id },
      payment_intent_data: { metadata: paymentMetadata },
    };

    // ACH-specific options: save bank account for future use
    if (useAch) {
      sessionParams.payment_method_options = {
        us_bank_account: {
          financial_connections: { permissions: ['payment_method'] },
        },
      };
    }

    const session = await createCheckoutForLockedInvoice(getDatabasePool(), stripe, invoice.id,
      { portalToken, total: invoice.total, paidAmount: invoice.paid_amount, wallet: payment_method === 'wallet', hsa: useHsa }, sessionParams, { surchargeAmount });

    if (useElements && (!session.client_secret || session.amount_total !== amountCents)) {
      throw new InvoicePaymentConflict('Stripe could not confirm the reviewed payment total. Refresh the invoice.');
    }
    return NextResponse.json(useElements ? { clientSecret: session.client_secret, amountCents, stripeAccount } : { url: session.url },
      { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (err) {
    if (err instanceof InvoicePaymentConflict) return NextResponse.json({ error: err.message }, { status: 409 });
    console.error('POST /api/portal/[token]/checkout error:', err);
    if (err instanceof Stripe.errors.StripeError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
