import { NextRequest, NextResponse } from 'next/server';
import { authenticateVedaRequest } from '@/lib/vedaIntegration';
import { chargeCard, CardOperationError } from '@/lib/vedaCardCharge';
import { InvoicePaymentConflict } from '@/lib/invoicePaymentSafety';

export async function POST(request: NextRequest) {
  const auth = await authenticateVedaRequest(request);
  if (!auth.ok) return auth.response;
  try {
    const outcome = await chargeCard(auth.body,request.headers.get('idempotency-key'));
    return NextResponse.json(outcome, { status: outcome.status === 'processing' ? 202 : outcome.status === 'payment_failed' ? 402 : 200 });
  } catch (error) {
    if (error instanceof CardOperationError || error instanceof InvoicePaymentConflict) {
      return NextResponse.json({ error:error.message }, { status:error instanceof CardOperationError ? error.status : 409 });
    }
    console.error('[veda card] outcome unconfirmed', { name: (error as Error)?.name });
    return NextResponse.json({ error:'Payment outcome unconfirmed. Check this operation again.', status:'processing' }, { status:503 });
  }
}
