'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { loadStripe } from '@stripe/stripe-js/pure';
import type { StripeCheckoutLoadActionsResult, StripeCheckoutSession, StripePaymentElement } from '@stripe/stripe-js';
import { formatCurrency } from '@/lib/utils';

type CheckoutActions = Extract<StripeCheckoutLoadActionsResult, { type: 'success' }>['actions'];

function matchesInvoice(session: StripeCheckoutSession, amountCents: number) {
  return session.status.type === 'open' && session.currency.toLowerCase() === 'usd'
    && session.total.total.minorUnitsAmount === amountCents;
}

export default function HsaCardForm({ portalToken, amountCents, useLink, onEnterNew, onCancel }: {
  portalToken: string;
  amountCents: number;
  useLink: boolean;
  onEnterNew: () => void;
  onCancel: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const actions = useRef<CheckoutActions | null>(null);
  const confirming = useRef(false);
  const [attempt, setAttempt] = useState(0);
  const [entryFailed, setEntryFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const [complete, setComplete] = useState(false);
  const [reviewedCard, setReviewedCard] = useState(false);
  const [needsEmail, setNeedsEmail] = useState(false);
  const [email, setEmail] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [checkStatus, setCheckStatus] = useState(false);
  const portalPath = `/portal/${encodeURIComponent(portalToken)}`;

  useEffect(() => {
    const controller = new AbortController();
    let element: StripePaymentElement | undefined;

    const timeout = window.setTimeout(() => failEntry('Secure card entry took too long to load.'), 20000);
    function dispose() {
      controller.abort();
      window.clearTimeout(timeout);
      actions.current = null;
      element?.destroy();
      element = undefined;
    }
    function failEntry(message: string) {
      if (controller.signal.aborted || confirming.current) return;
      dispose();
      setReady(false);
      setComplete(false);
      setReviewedCard(false);
      setEntryFailed(true);
      setError(message);
    }

    async function initialize() {
      const key = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
      if (!key) throw new Error('HSA or FSA card entry is unavailable. Please try again later.');
      const stripe = await loadStripe(key);
      if (controller.signal.aborted) return;
      if (!stripe) throw new Error('Secure card entry could not load. Please try again.');
      const response = await fetch(`/api${portalPath}/checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(useLink ? { hsa_wallet: 'link' } : {}),
          payment_method: 'hsa', ui_mode: 'elements', expected_total_cents: amountCents, additional_payment_cents: 0,
        }),
        signal: controller.signal,
      });
      const body = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) throw new Error(body.error || 'HSA or FSA card entry is unavailable.');
      if (typeof body.clientSecret !== 'string' || !body.clientSecret || body.amountCents !== amountCents) {
        throw new Error('The checkout total changed. Refresh your invoice before paying.');
      }
      const checkout = stripe.initCheckoutElementsSdk({
        clientSecret: body.clientSecret,
        elementsOptions: { savedPaymentMethod: { enableRedisplay: 'never', enableSave: 'never' } },
      });
      const result = await checkout.loadActions();
      if (controller.signal.aborted || !container.current) return;
      if (result.type === 'error') throw new Error('Secure card entry could not load. Please try again.');
      const session = result.actions.getSession();
      if (!matchesInvoice(session, amountCents)) throw new Error('Refresh your invoice to review the current balance.');
      setNeedsEmail(!session.email);
      actions.current = result.actions;
      element = checkout.createPaymentElement({ wallets: { applePay: 'never', googlePay: 'never', link: useLink ? 'auto' : 'never' } });
      element.on('ready', () => {
        if (controller.signal.aborted) return;
        window.clearTimeout(timeout);
        setReady(true);
      });
      element.on('change', event => {
        if (controller.signal.aborted) return;
        setReviewedCard(false);
        setComplete(event.complete && event.value.type === 'card' && (useLink || !event.value.payment_method));
      });
      element.on('loaderror', () => failEntry('Secure card entry could not load.'));
      element.mount(container.current);
    }

    void initialize().catch((cause: unknown) => {
      failEntry(cause instanceof Error ? cause.message : 'Unable to open HSA or FSA card entry.');
    });
    return dispose;
  }, [amountCents, portalPath, attempt, useLink]);

  function retryEntry() {
    setError('');
    setEntryFailed(false);
    setNeedsEmail(false);
    setAttempt(value => value + 1);
  }

  async function pay(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const checkout = actions.current;
    if (!checkout || !complete || (useLink && !reviewedCard) || confirming.current) return;
    if (!matchesInvoice(checkout.getSession(), amountCents)) {
      setError('Refresh your invoice to review the current balance.');
      setCheckStatus(true);
      return;
    }
    confirming.current = true;
    setSubmitting(true);
    setError('');
    try {
      const result = await checkout.confirm({ redirect: 'if_required', ...(needsEmail ? { email: email.trim() } : {}) });
      if (result.type === 'error') {
        setError(result.error.message || 'Your HSA or FSA card payment could not be completed.');
        setReviewedCard(false);
        confirming.current = false;
        setSubmitting(false);
        return;
      }
      const status = result.session.status;
      window.location.replace(portalPath + (status.type === 'complete' && status.paymentStatus === 'paid' ? '?payment=success' : ''));
    } catch {
      setError('We could not verify the payment result. Check your invoice before trying again.');
      setCheckStatus(true);
    }
  }

  return (
    <form onSubmit={pay} className="space-y-4 rounded-xl border border-slate-200 p-5 dark:border-slate-700">
      <h2 className="text-xl font-bold">{useLink ? 'Choose your HSA or FSA card' : 'Enter your HSA or FSA card'}</h2>
      <p className="text-sm">Invoice total {formatCurrency(amountCents / 100)}. No processing fee.</p>
      {useLink && <p className="text-sm">Use a card saved in Stripe Link or enter your HSA or FSA card details. You can save your card in Link for future payments.</p>}
      {needsEmail && <label className="block text-sm font-medium">Email for this payment
        <input type="email" required autoComplete="email" value={email} disabled={submitting}
          onChange={event => setEmail(event.target.value)} className="mt-1 block w-full rounded border p-2" />
      </label>}
      <div ref={container} inert={submitting || checkStatus || (useLink && reviewedCard)} />
      {!ready && !error && <p role="status">Loading secure card entry…</p>}
      {useLink && ready && !entryFailed && !checkStatus && (
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" checked={reviewedCard} required disabled={!complete || submitting}
            onChange={event => setReviewedCard(event.target.checked)} className="mt-0.5 size-4 shrink-0" />
          I checked the last four digits shown in Stripe and confirm this is my HSA or FSA card.
        </label>
      )}
      {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>}
      {checkStatus ? <a href={portalPath} className="font-semibold underline">Check invoice status</a> : (
        <div className="flex flex-wrap items-center gap-4">
          {entryFailed ? <button type="button" onClick={retryEntry}
            className="min-h-11 rounded-lg bg-blue-600 px-5 py-2 font-semibold text-white">Retry card entry</button> : (
          <button type="submit" disabled={!ready || !complete || (useLink && !reviewedCard) || submitting}
            className="min-h-11 rounded-lg bg-blue-600 px-5 py-2 font-semibold text-white disabled:opacity-50">
            {submitting ? 'Processing…' : `Pay ${formatCurrency(amountCents / 100)} with this card`}
          </button>)}
          {useLink && <button type="button" onClick={onEnterNew} disabled={submitting} className="min-h-11 underline">
            Enter card without Link
          </button>}
          <button type="button" onClick={onCancel} disabled={submitting} className="min-h-11 underline">Back to payment options</button>
        </div>
      )}
    </form>
  );
}
