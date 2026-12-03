import { stripeForInvoice } from '@/lib/invoiceMerchant';
import { invoiceBalanceCents } from '@/lib/portalPaymentAmounts';
import { invoiceBranding } from '@/lib/integrationBranding';
import { createAuthServerClient } from '@/lib/auth-server';
import { createCheckoutForLockedInvoice, InvoicePaymentConflict } from '@/lib/invoicePaymentSafety';
import { getDatabasePool, createDatabaseClient } from '@/lib/database';
import { NextRequest, NextResponse } from 'next/server';
import Stripe from 'stripe';
import { randomBytes } from 'crypto';

async function getUser() {
  const dbClient = await createAuthServerClient();
  const { data: { user } } = await dbClient.auth.getUser();
  return user;
}

export async function POST(request: NextRequest) {
  try {
    const user = await getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await request.json();
    const { invoice_id } = body;

    if (!invoice_id) {
      return NextResponse.json(
        { error: 'Invoice ID is required' },
        { status: 400 }
      );
    }

    const dbClient = createDatabaseClient();

    // Get invoice with line items
    const { data: invoice, error: invoiceError } = await dbClient
      .from('invoices')
      .select('*')
      .eq('id', invoice_id)
      .eq('user_id', user.id)
      .single();

    if (invoiceError || !invoice) {
      return NextResponse.json(
        { error: 'Invoice not found' },
        { status: 404 }
      );
    }

    const { data: lineItems } = await dbClient
      .from('line_items')
      .select('*')
      .eq('invoice_id', invoice_id);

    const { data: workspace } = await dbClient.from('workspaces')
      .select('business_name').eq('user_id', invoice.user_id).single();
    const { items } = await invoiceBranding(dbClient, invoice, workspace, lineItems || []);

    // Generate or use existing portal token
    let portalToken = invoice.portal_token;
    if (!portalToken) {
      portalToken = randomBytes(32).toString('hex'); // 256-bit cryptographically secure token
    }

    // Initialize Stripe
    const { stripe } = await stripeForInvoice(invoice);

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';

    // Determine which payment methods to offer based on invoice settings
    const paymentMethods: Stripe.Checkout.SessionCreateParams.PaymentMethodType[] = [];
    if (invoice.accept_credit_card !== false) paymentMethods.push('card');
    if (invoice.accept_ach === true) paymentMethods.push('us_bank_account');
    if (paymentMethods.length === 0) paymentMethods.push('card'); // safe fallback

    // Create checkout session
    const session = await createCheckoutForLockedInvoice(getDatabasePool(), stripe, invoice_id,
      { userId: user.id, total: invoice.total, paidAmount: invoice.paid_amount }, {
      payment_method_types: paymentMethods,
      mode: 'payment',
      ...(invoice.accept_ach === true && {
        payment_method_options: {
          us_bank_account: {
            financial_connections: { permissions: ['payment_method'] },
          },
        },
      }),
      line_items: Number(invoice.paid_amount) > 0 ? [{
        price_data: { currency: 'usd', product_data: { name: 'Invoice balance' },
          unit_amount: invoiceBalanceCents(Number(invoice.total), Number(invoice.paid_amount)) },
        quantity: 1,
      }] : items.map((item) => ({
        price_data: {
          currency: 'usd',
          product_data: {
            name: item.service,
            description: item.provider ? `Provider: ${item.provider}` : undefined,
          },
          unit_amount: Math.round(item.rate * 100),
        },
        quantity: item.quantity,
      })),
      success_url: `${appUrl}/portal/${portalToken}?payment=success`,
      cancel_url: `${appUrl}/portal/${portalToken}`,
      metadata: {
        invoice_id,
        user_id: user.id,
        portal_token: portalToken,
      },
    }, { portalToken });

    return NextResponse.json({
      url: session.url,
    });
  } catch (err) {
    if (err instanceof InvoicePaymentConflict) return NextResponse.json({ error: err.message }, { status: 409 });
    console.error('POST /api/stripe/checkout error:', err);
    if (err instanceof Stripe.errors.StripeError) {
      return NextResponse.json(
        { error: err.message },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
