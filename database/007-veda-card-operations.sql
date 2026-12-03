BEGIN;
CREATE TABLE public.veda_card_operations (
  organization_id text NOT NULL,
  operation_id uuid NOT NULL,
  patient_id text NOT NULL,
  veda_invoice_id text NOT NULL,
  invoice_id uuid NOT NULL REFERENCES public.invoices(id),
  merchant_account_id text NOT NULL,
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  previous_paid_cents integer NOT NULL CHECK (previous_paid_cents >= 0),
  fingerprint text NOT NULL,
  invoice_number text NOT NULL,
  payment_method_token text,
  status text NOT NULL DEFAULT 'processing' CHECK (status IN ('processing','paid','payment_failed')),
  intent_id text,
  card_brand text,
  card_last4 text,
  paid_at timestamptz,
  webhook_delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, operation_id)
);
CREATE UNIQUE INDEX veda_one_open_card_operation ON public.veda_card_operations(invoice_id) WHERE status='processing';
CREATE UNIQUE INDEX veda_card_operation_intent ON public.veda_card_operations(merchant_account_id,intent_id) WHERE intent_id IS NOT NULL;
REVOKE ALL ON public.veda_card_operations FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE ON public.veda_card_operations TO rivio_app;
ALTER TABLE public.line_items DROP CONSTRAINT line_items_veda_source_type_check,
  ADD CONSTRAINT line_items_veda_source_type_check CHECK (veda_source_type IN ('cash_visit','insurance_claim','insurance_visit','custom'));
COMMIT;
