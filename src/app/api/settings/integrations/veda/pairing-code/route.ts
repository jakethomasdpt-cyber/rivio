import { createHash, randomBytes } from 'node:crypto';
import { createAuthServerClient } from '@/lib/auth-server';
import { getDatabasePool } from '@/lib/database';

export async function POST(request: Request) {
  if (request.headers.get('origin') !== new URL(request.url).origin) {
    return Response.json({ error: 'Open Rivio settings to create a connection code.' }, { status: 403 });
  }
  const auth = await createAuthServerClient();
  const {
    data: { user },
  } = await auth.auth.getUser();
  if (!user) return Response.json({ error: 'Sign in to your Rivio workspace.' }, { status: 401 });
  const code = randomBytes(24).toString('base64url');
  const result = await getDatabasePool().query(
    `INSERT INTO veda_workspace_pairing_codes(workspace_id,token_hash,expires_at)
     SELECT id,$2,now()+interval '10 minutes' FROM workspaces WHERE user_id=$1
     ON CONFLICT (workspace_id) DO UPDATE SET token_hash=EXCLUDED.token_hash,expires_at=EXCLUDED.expires_at`,
    [user.id, createHash('sha256').update(code).digest('hex')],
  );
  if (result.rowCount !== 1) return Response.json({ error: 'Workspace unavailable.' }, { status: 409 });
  return Response.json({ code }, { headers: { 'Cache-Control': 'private, no-store' } });
}
