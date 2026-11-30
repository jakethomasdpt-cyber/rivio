'use client';

import { useState } from 'react';
import { formatCurrency } from '@/lib/utils';

interface AchPayButtonProps {
  portalToken: string;
  total: number;
  additionalPaymentCents: number;
  onProcessingChange: (processing: boolean) => void;
  hasSurcharge?: boolean;
}

export default function AchPayButton({ portalToken, total, additionalPaymentCents, onProcessingChange, hasSurcharge }: AchPayButtonProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handlePay() {
    setLoading(true);
    onProcessingChange(true);
    setError(null);

    try {
      const res = await fetch(`/api/portal/${portalToken}/checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ additional_payment_cents: additionalPaymentCents, payment_method: 'ach' }),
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
    <div className="rounded-xl border-2 border-emerald-200 bg-white p-4 shadow-sm sm:p-5 transition-shadow hover:shadow-md dark:border-emerald-800 dark:bg-slate-800">
      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-3 sm:flex sm:gap-4">
        <div className="flex size-9 shrink-0 sm:size-11 items-center justify-center rounded-xl bg-emerald-50 dark:bg-emerald-950">
          <svg className="h-5 w-5 text-emerald-600 dark:text-emerald-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 14v3m4-3v3m4-3v3M3 21h18M3 10h18M3 7l9-4 9 4M4 10h16v11H4V10z" />
          </svg>
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <p className="font-semibold text-slate-900 dark:text-slate-100">Bank Transfer (ACH)</p>
            {hasSurcharge && (
              <span className="inline-flex items-center whitespace-nowrap rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300">
                No fee
              </span>
            )}
          </div>
          <p className="mt-0.5 text-sm text-slate-500 dark:text-slate-400">
            Connect your bank account securely via Stripe
          </p>
          {hasSurcharge && (
            <p className="mt-1.5 text-xs text-emerald-600 dark:text-emerald-400 font-medium">
              Save money — no processing fee on bank transfers
            </p>
          )}
          {error && (
            <p className="mt-2 text-sm font-medium text-red-600 dark:text-red-400">{error}</p>
          )}
        </div>
        <button
          onClick={handlePay}
          disabled={loading}
          className="col-span-full inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-lg bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition-all hover:bg-emerald-700 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {loading ? (
            <>
              <svg className="h-4 w-4 animate-spin" fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
              </svg>
              Connecting…
            </>
          ) : (
            <>Pay {formatCurrency(total)}</>
          )}
        </button>
      </div>
    </div>
  );
}
