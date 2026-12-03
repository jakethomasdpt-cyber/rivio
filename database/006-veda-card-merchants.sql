BEGIN;
ALTER TABLE public.veda_organization_mappings
  ADD COLUMN stripe_account_id text CHECK (stripe_account_id ~ '^acct_[[:alnum:]]+$'),
  ADD COLUMN stripe_platform_merchant boolean NOT NULL DEFAULT false,
  ADD COLUMN merchant_verified_at timestamptz,
  ADD CONSTRAINT merchant_uses_one_account CHECK (NOT stripe_platform_merchant OR stripe_account_id IS NULL);

CREATE UNIQUE INDEX veda_unique_connected_account ON public.veda_organization_mappings(stripe_account_id)
  WHERE stripe_account_id IS NOT NULL;
CREATE UNIQUE INDEX veda_single_platform_merchant ON public.veda_organization_mappings(stripe_platform_merchant)
  WHERE stripe_platform_merchant;

-- Preserve the documented originating clinic only if its existing workspace owns historical EMR invoices.
UPDATE public.veda_organization_mappings m
SET stripe_platform_merchant = true, merchant_verified_at = now()
FROM public.workspaces w
WHERE m.veda_organization_id = 'b3214928-c763-4f8f-b7d7-10935b81e7a9'
  AND w.id = m.workspace_id AND w.user_id = m.user_id
  AND lower(trim(w.business_name)) IN ('physical therapy 365','physical therapy 365 llc','physical therapy 365, llc') AND m.is_active AND m.deleted_at IS NULL
  AND EXISTS (SELECT 1 FROM public.invoices i WHERE i.veda_organization_id=m.veda_organization_id
    AND i.user_id=m.user_id);

-- Legacy Stripe transactions and checkout sessions were created on the platform.
ALTER TABLE public.invoices ADD COLUMN veda_stripe_merchant text;
UPDATE public.invoices SET veda_stripe_merchant='platform' WHERE veda_organization_id IS NOT NULL;
CREATE FUNCTION public.stamp_veda_invoice_merchant() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.veda_organization_id IS NOT NULL THEN
    SELECT CASE WHEN m.stripe_platform_merchant THEN 'platform' ELSE m.stripe_account_id END
      INTO NEW.veda_stripe_merchant FROM public.veda_organization_mappings m
      WHERE m.veda_organization_id=NEW.veda_organization_id AND m.user_id=NEW.user_id
        AND m.merchant_verified_at IS NOT NULL AND m.is_active AND m.deleted_at IS NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER stamp_veda_invoice_merchant BEFORE INSERT ON public.invoices
FOR EACH ROW EXECUTE FUNCTION public.stamp_veda_invoice_merchant();

CREATE TABLE public.veda_workspace_pairing_codes (
  workspace_id uuid PRIMARY KEY REFERENCES public.workspaces(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL
);
REVOKE ALL ON public.veda_workspace_pairing_codes FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.veda_workspace_pairing_codes TO rivio_app;
COMMIT;
