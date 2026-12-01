'use client';

import { useState } from 'react';
import { formatCurrency } from '@/lib/utils';

export interface SurchargeInfo {
  enabled: boolean;
  rate: number;
  label: string;
  amount: number;
}

interface StripePayButtonProps {
  portalToken: string;
  total: number;
  additionalPaymentCents: number;
  onProcessingChange: (processing: boolean) => void;
  surcharge?: SurchargeInfo;
  onEnterHsa?: (mode: 'new' | 'link') => void;
}

export default function StripePayButton({ portalToken, total, additionalPaymentCents, onProcessingChange, surcharge, onEnterHsa }: StripePayButtonProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const hsa = Boolean(onEnterHsa);
  const hasSurcharge = !hsa && surcharge?.enabled && surcharge.amount > 0;
  const totalWithSurcharge = hasSurcharge ? total + surcharge.amount : total;

  async function handlePay() {
    setLoading(true);
    onProcessingChange(true);
    setError(null);

    try {
      const res = await fetch(`/api/portal/${portalToken}/checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ additional_payment_cents: additionalPaymentCents, payment_method: 'card' }),
      });

      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to create checkout session');
      }

      const { url } = await res.json();
      if (!url) throw new Error('Checkout is unavailable. Please try again.');
      window.location.href = url;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'An error occurred. Please try again.');
      setLoading(false);
      onProcessingChange(false);
    }
  }

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5 transition-shadow hover:shadow-md dark:border-slate-700 dark:bg-slate-800">
      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-3 sm:flex sm:flex-wrap sm:gap-4">
        <div className="flex size-9 shrink-0 sm:size-11 items-center justify-center rounded-xl bg-blue-50 dark:bg-blue-950">
          <svg aria-hidden="true" className="h-5 w-5 text-blue-600 dark:text-blue-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={hsa
              ? 'M6 5h12a3 3 0 013 3v8a3 3 0 01-3 3H6a3 3 0 01-3-3V8a3 3 0 013-3z M8 12h3m-1.5-1.5v3 M14 11h3m-3 3h2'
              : 'M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z'} />
          </svg>
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <p className="font-semibold text-slate-900 dark:text-slate-100">{hsa ? 'Pay with HSA' : 'Credit / Debit Card'}</p>
            {hasSurcharge && (
              <span className="inline-flex items-center whitespace-nowrap rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-900/30 dark:text-amber-300">
                +{surcharge.rate}% fee
              </span>
            )}
          </div>
          <p className="mt-0.5 text-sm text-slate-500 dark:text-slate-400">
            {hsa ? 'Enter your HSA card details for eligible medical expenses. No processing fee.' : 'Visa, Mastercard, Amex — secured by Stripe'}
          </p>
          {hsa && additionalPaymentCents > 0 && (
            <p className="mt-1.5 text-xs text-slate-600 dark:text-slate-300">Remove the optional additional payment to use your HSA card.</p>
          )}
          {hasSurcharge && (
            <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
              {surcharge.label}: {formatCurrency(surcharge.amount)} · Total: {formatCurrency(totalWithSurcharge)}
            </p>
          )}
          {error && (
            <p className="mt-2 text-sm font-medium text-red-600 dark:text-red-400">{error}</p>
          )}
        </div>
        <button
          type="button"
          aria-label={hsa ? `Enter HSA card for ${formatCurrency(total)}` : undefined}
          onClick={onEnterHsa ? () => onEnterHsa('new') : handlePay}
          disabled={loading || (hsa && additionalPaymentCents > 0)}
          className="col-span-full inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition-all hover:bg-blue-700 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-blue-500"
        >
          {loading ? (
            <>
              <svg className="h-4 w-4 animate-spin" fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
              </svg>
              Processing…
            </>
          ) : (
            hsa ? 'Enter HSA card' : <>Pay {formatCurrency(hasSurcharge ? totalWithSurcharge : total)}</>
          )}
        </button>
        {onEnterHsa && (
          <button type="button" onClick={() => onEnterHsa('link')} disabled={additionalPaymentCents > 0}
            className="col-span-full min-h-11 rounded-lg border border-blue-600 px-4 text-sm font-semibold text-blue-700 disabled:opacity-50 dark:text-blue-300">
            Use or save an HSA card with Link
          </button>
        )}
      </div>
    </div>
  );
}
