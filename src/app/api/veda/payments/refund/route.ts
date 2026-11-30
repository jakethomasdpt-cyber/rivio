import { NextRequest, NextResponse } from 'next/server';
import Stripe from 'stripe';
import { getDatabasePool } from '@/lib/database';
import { InvoicePaymentConflict } from '@/lib/invoicePaymentSafety';
import { authenticateVedaRequest, resolveVedaTenant } from '@/lib/vedaIntegration';
import { parseRefundRequest, refundVedaCardPayment, RefundRequestError } from '@/lib/vedaCardRefund';

export async function POST(request: NextRequest) {
  const auth = await authenticateVedaRequest(request);
  if (!auth.ok) return auth.response;
  try {
    const input = parseRefundRequest(auth.body, request.headers.get('idempotency-key'));
    const tenant = await resolveVedaTenant(input.vedaOrganizationId);
    if (!tenant) return NextResponse.json({ error: 'Active Veda organization mapping required.' }, { status: 403 });
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, { apiVersion: '2026-03-25.dahlia' });
    return NextResponse.json(await refundVedaCardPayment(getDatabasePool(), stripe, tenant.user_id, input));
  } catch (error) {
    if (error instanceof RefundRequestError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    if (error instanceof InvoicePaymentConflict) return NextResponse.json({ error: 'Original invoice not found.' }, { status: 404 });
    console.error('[veda refund] Could not confirm processor outcome', { type: (error as { name?: string })?.name });
    return NextResponse.json({ error: 'Refund outcome unconfirmed. Retry the same operation.' }, { status: 503 });
  }
}
