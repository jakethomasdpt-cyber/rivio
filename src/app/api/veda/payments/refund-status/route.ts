import { NextRequest, NextResponse } from 'next/server';
import Stripe from 'stripe';
import { getDatabasePool } from '@/lib/database';
import { parseRefundLookup, RefundRequestError } from '@/lib/vedaCardRefund';
import { getVedaCardRefundStatus } from '@/lib/vedaCardRefundStatus';
import { authenticateVedaRequest, resolveVedaMerchantTenant } from '@/lib/vedaIntegration';

export async function POST(request: NextRequest) {
  const auth = await authenticateVedaRequest(request);
  if (!auth.ok) return auth.response;
  try {
    const input = parseRefundLookup(auth.body);
    const tenant = await resolveVedaMerchantTenant(input.vedaOrganizationId,true);
    if (!tenant) return NextResponse.json({ error: 'Active Veda organization mapping required.' }, { status: 403 });
    const result = await getVedaCardRefundStatus(getDatabasePool(), stripeAccount =>
      new Stripe(process.env.STRIPE_SECRET_KEY!, { apiVersion: '2026-03-25.dahlia', stripeAccount }), tenant.user_id, input);
    return NextResponse.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    if (error instanceof RefundRequestError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error('[veda refund lookup] Could not verify refund status', { type: (error as Error)?.name });
    return NextResponse.json({ error: 'Could not verify refunds with the processor.' }, { status: 503 });
  }
}
