import { getVedaInvoicePaymentOptions } from '@/lib/getVedaInvoicePaymentOptions';
import { invoiceBalanceCents, invoiceSurchargeCents } from '@/lib/portalPaymentAmounts';
import { invoiceBranding, brandInvoiceItems } from '@/lib/integrationBranding';
import { createDatabaseClient } from '@/lib/database';
import { NextRequest, NextResponse } from 'next/server';
import { emitVedaInvoiceEvent } from '@/lib/vedaIntegration';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  try {
    const { token: portalToken } = await params;
    const dbClient = createDatabaseClient();

    // Get invoice by portal token
    const { data: invoice, error } = await dbClient
      .from('invoices')
      .select('*, clients(name, email, phone, address, city, state, zip)')
      .eq('portal_token', portalToken)
      .single();

    if (error || !invoice) {
      return NextResponse.json(
        { error: 'Invoice not found' },
        { status: 404 }
      );
    }

    // Check portal token expiration
    if (invoice.portal_token_expires_at) {
      const expiresAt = new Date(invoice.portal_token_expires_at);
      if (expiresAt < new Date()) {
        return NextResponse.json(
          { error: 'This invoice link has expired. Please contact your provider for a new link.' },
          { status: 410 }
        );
      }
    }

    // Get workspace for the invoice's user
    const { data: rawWorkspace } = await dbClient
      .from('workspaces')
      .select('*')
      .eq('user_id', invoice.user_id)
      .single();
    const { workspace } = await invoiceBranding(dbClient, invoice, rawWorkspace);

    // Get line items
    const { data: lineItems } = await dbClient
      .from('line_items')
      .select('*')
      .eq('invoice_id', invoice.id);

    const now = new Date().toISOString();

    // Update status to viewed if sent
    if (invoice.status === 'sent') {
      await dbClient
        .from('invoices')
        .update({
          status: 'viewed',
          viewed_at: now,
        })
        .eq('id', invoice.id).eq('status', 'sent');

      // Create timeline event
      await dbClient.from('timeline_events').insert([
        {
          invoice_id: invoice.id,
          event_type: 'viewed',
          description: 'Client viewed invoice',
          created_at: now,
        },
      ]);

      await emitVedaInvoiceEvent({ eventType: 'invoice.viewed', invoiceId: invoice.id });
    }

    // Remove internal_notes from response
    const { internal_notes, ...invoiceData } = invoice;

    let receipt = null;
    if (invoice.status === 'paid' && invoice.stripe_payment_intent_id) {
      const { data: attempt, error: attemptError } = await dbClient.from('payment_attempts')
        .select('metadata')
        .eq('invoice_id', invoice.id)
        .eq('payment_processor', 'stripe')
        .eq('processor_payment_id', invoice.stripe_payment_intent_id)
        .eq('status', 'succeeded')
        .maybeSingle();
      if (attemptError) throw new Error(attemptError.message);
      const amounts = attempt?.metadata;
      if (Number.isSafeInteger(amounts?.chargedAmountCents)) {
        receipt = {
          additionalPaymentCents: amounts.additionalPaymentCents,
          surchargeCents: amounts.surchargeCents,
          chargedAmountCents: amounts.chargedAmountCents,
        };
      }
    }

    // Compute surcharge info for the portal UI
    const surchargeEnabled = workspace?.surcharge_enabled !== false;
    const surchargeRate = Number(workspace?.card_surcharge_rate) || 0;
    const surchargeLabel = workspace?.surcharge_label || 'Processing fee';
    const surchargeAmount = surchargeEnabled && surchargeRate > 0
      ? invoiceSurchargeCents(invoiceBalanceCents(Number(invoice.total), Number(invoice.paid_amount || 0)) / 100, surchargeRate) / 100
      : 0;

    // Get client's Stripe Customer ID to check for saved payment methods
    const client = Array.isArray(invoice.clients) ? invoice.clients[0] : invoice.clients;
    let savedPaymentMethods: { id: string; type: string; last4?: string; bank_name?: string }[] = [];

    if ((!invoice.veda_organization_id || invoice.veda_stripe_merchant === 'platform') && client?.stripe_customer_id && process.env.STRIPE_SECRET_KEY) {
      try {
        const Stripe = (await import('stripe')).default;
        const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
          apiVersion: '2026-03-25.dahlia' as any,
        });

        const methods = await stripe.paymentMethods.list({
          customer: client.stripe_customer_id,
          type: 'us_bank_account',
        });

        savedPaymentMethods = methods.data.map((pm) => ({
          id: pm.id,
          type: 'us_bank_account',
          last4: pm.us_bank_account?.last4 || undefined,
          bank_name: pm.us_bank_account?.bank_name || undefined,
        }));
      } catch (stripeErr) {
        console.error('Error fetching saved payment methods:', stripeErr);
      }
    }

    const vedaTransferOptions = invoice.veda_organization_id && !['paid', 'cancelled'].includes(invoice.status)
      ? await getVedaInvoicePaymentOptions(invoice, dbClient).catch(() => ({ zelle: null, venmo: null }))
      : undefined;
    return NextResponse.json({
      ...invoiceData,
      ...(invoice.veda_organization_id ? { veda_metadata: undefined, veda_stripe_merchant: undefined } : {}),
      vedaTransferOptions,
      receipt,
      client: client ?? null,
      line_items: brandInvoiceItems(invoice, workspace, lineItems || []),
      workspace: invoice.veda_organization_id && workspace
        ? { ...workspace, venmo_handle: undefined, zelle_phone: undefined }
        : workspace,
      surcharge: {
        enabled: surchargeEnabled && surchargeRate > 0,
        rate: surchargeRate,
        label: surchargeLabel,
        amount: surchargeAmount,
      },
      saved_payment_methods: savedPaymentMethods,
    });
  } catch (err) {
    console.error('GET /api/portal/[token] error:', err);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
