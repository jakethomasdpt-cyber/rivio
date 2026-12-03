import { NextRequest } from 'next/server';
import { authenticateVedaRequest } from '@/lib/vedaIntegration';
import { MerchantSetupError, getMerchantReadiness } from '@/lib/vedaMerchantSetup';

export async function POST(request: NextRequest) {
  const auth = await authenticateVedaRequest(request);
  if (!auth.ok) return auth.response;
  const body = auth.body;
  const org = body?.vedaOrganizationId;
  if (
    body?.purpose !== 'card-merchant-status' ||
    typeof org !== 'string' ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(org)
  )
    return Response.json({ error: 'Invalid organization.' }, { status: 400 });
  try {
    return Response.json(await getMerchantReadiness(org), {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    if (error instanceof MerchantSetupError)
      return Response.json({ error: error.message }, { status: error.status });
    return Response.json({ error: 'The merchant connection is currently unavailable.' }, { status: 503 });
  }
}
