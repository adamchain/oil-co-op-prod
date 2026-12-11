import { isBlankContactEmail } from "../components/MemberFilterWidget";

/** Saved choice wins. Otherwise mail the invoice when the account has no email. */
export function mailInvoiceIsOn(
  email: unknown,
  legacyProfile: Record<string, unknown> | null | undefined
): boolean {
  const lp = legacyProfile ?? {};
  if (typeof lp.mailInvoice === "boolean") return lp.mailInvoice;
  const hasEmail = !isBlankContactEmail(email) || !isBlankContactEmail(lp.email2);
  return !hasEmail;
}
