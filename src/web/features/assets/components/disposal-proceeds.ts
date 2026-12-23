/**
 * Proceeds after choosing an invoice: its whole net amount, unless an amount was entered by hand (`own`). That one stays
 * even when it is more than the invoice; the dialog then says so instead of changing it silently.
 */
export const proceedsWithInvoice = (cents: number, own: boolean, invoiceNetCents: number) => (own && cents > 0 ? cents : invoiceNetCents);
