export type VedaTransferOptions = {
  zelle: { recipient: string; recipientName: string } | null;
  venmo: { handle: string; profileUrl: string; recipientName: string } | null;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown, limit: number) {
  return typeof value === 'string' && value.length <= limit && !/[\u0000-\u001f\u007f]/.test(value)
    ? value.trim() : '';
}

function matchingVenmoProfile(value: unknown, handle: string) {
  const canonical = `https://venmo.com/u/${handle.slice(1)}`;
  if (value === undefined || value === null || value === '') return canonical;
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && ['venmo.com', 'www.venmo.com'].includes(url.hostname)
      && !url.username && !url.password && !url.port && !url.search && !url.hash
      && url.pathname.replace(/\/$/, '').toLowerCase() === `/u/${handle.slice(1).toLowerCase()}`
      ? canonical : null;
  } catch {
    return null;
  }
}

export function readVedaInvoicePaymentOptions(value: unknown): VedaTransferOptions {
  const source = record(value);
  const zelle = record(source.zelle);
  const venmo = record(source.venmo);
  const recipient = text(zelle.recipient, 254);
  const zelleName = text(zelle.recipientName, 200);
  const venmoName = text(venmo.recipientName, 200);
  const handle = text(venmo.handle, 31);
  const validRecipient = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(recipient)
    || /^\+?1?[\s().-]*\d{3}[\s().-]*\d{3}[\s.-]*\d{4}$/.test(recipient);
  const profileUrl = /^@[A-Za-z0-9_-]{3,30}$/.test(handle) ? matchingVenmoProfile(venmo.profileUrl, handle) : null;
  return {
    zelle: zelle.enabled === true && zelleName && validRecipient ? { recipient, recipientName: zelleName } : null,
    venmo: venmo.enabled === true && venmoName && profileUrl ? { handle, profileUrl, recipientName: venmoName } : null,
  };
}

export function vedaTransferEmailHtml({ venmo, zelle }: VedaTransferOptions, invoiceNumber: string, escape: (value: string) => string) {
  if (!venmo && !zelle) return '';
  return [
    zelle && `<p><strong>Zelle</strong><br>Send to ${escape(zelle.recipient)}. Confirm recipient: ${escape(zelle.recipientName)}.</p>`,
    venmo && `<p><strong>Venmo</strong><br>Send to <a href="${escape(venmo.profileUrl)}">${escape(venmo.handle)}</a>. Confirm recipient: ${escape(venmo.recipientName)}.</p>`,
    `<p>Include invoice ${escape(invoiceNumber)} in the payment memo. Leave out medical information.</p>`,
  ].filter(Boolean).join('');
}
