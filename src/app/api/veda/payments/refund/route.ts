import { NextRequest, NextResponse } from 'next/server';
import { stripeForMerchant } from '@/lib/vedaCardCharge';
import { getDatabasePool } from '@/lib/database';
import { InvoicePaymentConflict } from '@/lib/invoicePaymentSafety';
import { authenticateVedaRequest, resolveVedaMerchantTenant } from '@/lib/vedaIntegration';
import { parseRefundRequest, refundVedaCardPayment, RefundRequestError } from '@/lib/vedaCardRefund';

export async function POST(request: NextRequest) {
  const auth = await authenticateVedaRequest(request);
  if (!auth.ok) return auth.response;
  try {
    const input = parseRefundRequest(auth.body, request.headers.get('idempotency-key'));
    const tenant = await resolveVedaMerchantTenant(input.vedaOrganizationId,true);
    if (!tenant) return NextResponse.json({ error: 'Active Veda organization mapping required.' }, { status: 403 });
    const { rows } = await getDatabasePool().query(`SELECT user_id,veda_organization_id,veda_stripe_merchant FROM public.invoices
      WHERE id=$1 AND user_id=$2 AND veda_organization_id=$3 AND veda_patient_id=$4 AND veda_invoice_id=$5`,
      [input.rivioInvoiceId,tenant.user_id,input.vedaOrganizationId,input.vedaPatientId,input.vedaInvoiceId]);
    if (!rows.length) return NextResponse.json({ error:'Original invoice unavailable.' }, { status:404 });
    if (rows[0].veda_stripe_merchant !== tenant.merchantAccountId) {
      return NextResponse.json({error:'Original merchant account could not be verified.'},{status:409});
    }
    const stripe = stripeForMerchant(tenant.merchantAccountId);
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
