import { createHash } from 'node:crypto';
import Stripe from 'stripe';
import { getDatabasePool } from './database';

export class MerchantSetupError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function merchantMapping(organizationId: string) {
  const { rows } = await getDatabasePool().query<{
    stripe_account_id: string | null;
    stripe_platform_merchant: boolean;
    merchant_verified_at: Date | null;
    user_id: string;
    email: string;
    business_name: string;
    is_active: boolean;
    deleted_at: Date | null;
  }>(
    `SELECT m.stripe_account_id,m.stripe_platform_merchant,m.merchant_verified_at,m.is_active,m.deleted_at,m.user_id,w.email,w.business_name
     FROM veda_organization_mappings m JOIN workspaces w ON w.id=m.workspace_id AND w.user_id=m.user_id
     WHERE m.veda_organization_id=$1`,
    [organizationId],
  );
  const mapping = rows[0];
  if (mapping?.deleted_at) return undefined;
  if (mapping && !mapping.is_active)
    throw new MerchantSetupError('The Rivio connection is paused.', 409);
  return mapping;
}

async function claimWorkspace(organizationId: string, code: string) {
  const db = await getDatabasePool().connect();
  try {
    await db.query('BEGIN');
    const { rows } = await db.query(
      `DELETE FROM veda_workspace_pairing_codes WHERE token_hash=$1 AND expires_at>now() RETURNING workspace_id`,
      [createHash('sha256').update(code).digest('hex')],
    );
    if (!rows.length) throw new MerchantSetupError('The connection code expired or is incorrect.', 400);
    // Lock the workspace so concurrent pairing requests cannot share a Rivio patient namespace.
    await db.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE', [rows[0].workspace_id]);
    const result = await db.query(
      `INSERT INTO veda_organization_mappings(veda_organization_id,user_id,workspace_id,merchant_verified_at)
       SELECT $1,w.user_id,w.id,now() FROM workspaces w WHERE w.id=$2 AND NOT EXISTS
         (SELECT 1 FROM veda_organization_mappings m WHERE m.user_id=w.user_id AND m.veda_organization_id<>$1)
       ON CONFLICT (veda_organization_id) DO UPDATE SET merchant_verified_at=now(), is_active=true, deleted_at=NULL
       WHERE veda_organization_mappings.workspace_id=EXCLUDED.workspace_id AND veda_organization_mappings.user_id=EXCLUDED.user_id`,
      [organizationId, rows[0].workspace_id],
    );
    if (!result.rowCount)
      throw new MerchantSetupError(
        'This practice or Rivio workspace already has a different connection.',
        409,
      );
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

export async function getMerchantReadiness(organizationId: string) {
  const mapping = await merchantMapping(organizationId);
  if (!mapping?.merchant_verified_at) return { ready: false, needsPairing: true };
  const publishableKey = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
  if (!publishableKey || !process.env.STRIPE_SECRET_KEY)
    throw new MerchantSetupError('Stripe is unavailable for this workspace.', 503);
  if (mapping.stripe_platform_merchant) return { ready: true, publishableKey, merchantAccountId: 'platform' };
  if (!mapping.stripe_account_id) return { ready: false, needsPairing: false };
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  const account = await stripe.v2.core.accounts.retrieve(mapping.stripe_account_id, {
    include: ['configuration.merchant'],
  });
  if (account.configuration?.merchant?.capabilities?.card_payments?.status !== 'active')
    return { ready: false, needsPairing: false };
  return { ready: true, publishableKey, stripeAccount: account.id, merchantAccountId: account.id };
}

export async function onboardMerchant(organizationId: string, code?: string) {
  if (code) await claimWorkspace(organizationId, code);
  const mapping = await merchantMapping(organizationId);
  if (!mapping?.merchant_verified_at)
    throw new MerchantSetupError('Enter a connection code from your Rivio workspace.', 400);
  if (mapping.stripe_platform_merchant) return { ready: true };
  const returnUrl = new URL('/settings/invoice-payments', process.env.VEDA_WEBHOOK_BASE_URL).href;
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);
  let accountId = mapping.stripe_account_id;
  if (!accountId) {
    const account = await stripe.v2.core.accounts.create(
      {
        display_name: mapping.business_name,
        contact_email: mapping.email || undefined,
        dashboard: 'full',
        defaults: { responsibilities: { fees_collector: 'stripe', losses_collector: 'stripe' } },
        configuration: { merchant: { capabilities: { card_payments: { requested: true } } } },
        metadata: { vedaOrganizationId: organizationId },
      },
      { idempotencyKey: 'veda-merchant-' + organizationId },
    );
    const saved = await getDatabasePool().query(
      `UPDATE veda_organization_mappings SET stripe_account_id=COALESCE(stripe_account_id,$2)
       WHERE veda_organization_id=$1 AND is_active AND deleted_at IS NULL AND NOT stripe_platform_merchant
       RETURNING stripe_account_id`,
      [organizationId, account.id],
    );
    if (!saved.rowCount) throw new MerchantSetupError('The practice connection has changed.', 409);
    accountId = saved.rows[0].stripe_account_id;
  }
  const link = await stripe.v2.core.accountLinks.create({
    account: accountId!,
    use_case: {
      type: 'account_onboarding',
      account_onboarding: { configurations: ['merchant'], refresh_url: returnUrl, return_url: returnUrl },
    },
  });
  return { url: link.url };
}
