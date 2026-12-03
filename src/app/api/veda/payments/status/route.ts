import { NextRequest, NextResponse } from 'next/server';
import { authenticateVedaRequest } from '@/lib/vedaIntegration';
import { CardOperationError, cardStatus } from '@/lib/vedaCardCharge';

export async function POST(request: NextRequest) {
  const auth = await authenticateVedaRequest(request);
  if (!auth.ok) return auth.response;
  try {
    return NextResponse.json(await cardStatus(auth.body), { headers:{'Cache-Control':'private, no-store'} });
  } catch (error) {
    if (error instanceof CardOperationError) return NextResponse.json({error:error.message},{status:error.status});
    return NextResponse.json({error:'Could not confirm payment status.'},{status:503});
  }
}
