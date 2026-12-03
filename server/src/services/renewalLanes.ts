import { annualFeeCentsFor } from "../utils/membershipFees.js";
import { duesCollectionYear, duesYearJuneHasPassed } from "../utils/juneBilling.js";

/**
 * Who belongs on the renewal lists.
 *
 * Active members have active oil status or active propane status. Oil status
 * is oilWorkbenchStatus, or workbenchMemberStatus when that oil field is blank.
 * Lifetime members in that group stay in the count and are not charged.
 *
 * Auto-renew is the slice the June 1 run will actually charge (card on file,
 * auto-renew on, card not expired, not paying by check). Everyone else in the
 * active book is the manual lane.
 *
 * April 1 opens "not paid current year" for the June 1 renewal two months
 * later. A paid or waived line for that year clears it. After that June 1,
 * auto-renew members who still have not paid are payment-failed.
 */

export type RenewalCycle = {
  currentBillingYear: number;
  priorBillingYear: number;
  nextRenewalYear: number;
};

export function renewalCycle(now = new Date()): RenewalCycle {
  const y = now.getUTCFullYear();
  const passed = now.getUTCMonth() > 5 || (now.getUTCMonth() === 5 && now.getUTCDate() >= 1);
  const currentBillingYear = passed ? y : y - 1;
  return {
    currentBillingYear,
    priorBillingYear: currentBillingYear - 1,
    nextRenewalYear: currentBillingYear + 1,
  };
}

export type LaneMember = {
  role?: string;
  status?: string;
  paymentMethod?: string;
  autoRenew?: boolean;
  lifetimeAnnualFeeWaived?: boolean;
  primaryMemberId?: unknown;
  authnetCustomerProfileId?: string;
  authnetPaymentProfileId?: string;
  authnetCardExpiry?: string;
  stripeCustomerId?: string;
  stripeDefaultPaymentMethodId?: string;
  createdAt?: Date | string | null;
  membershipPlan?: string;
  legacyProfile?: Record<string, unknown> | null;
};

export type RenewalClass = {
  activeService: boolean;
  lifetime: boolean;
  /** Card on file for the upcoming June 1. */
  autoRenew: boolean;
  manual: boolean;
  paidCurrent: boolean;
  /** Had a card going into the June 1 that already passed, and has not paid. */
  paymentFailed: boolean;
  /** Manual lane, and has not paid the June 1 that already passed. */
  onHold: boolean;
};

const CARD_METHOD = /AUTH|CREDIT|PAYPAL|CARD|VISA|MASTER/;

function text(v: unknown): string {
  return String(v ?? "").trim();
}

function yes(v: unknown): boolean {
  if (v === true) return true;
  const s = text(v).toLowerCase();
  return s === "y" || s === "yes" || s === "true" || s === "1" || s === "x";
}

function billingYear(v: unknown): number | null {
  const n = typeof v === "number" ? v : Number(text(v));
  if (!Number.isFinite(n) || n < 1990 || n > 2100) return null;
  return n;
}

function isCardMethod(method: unknown): boolean {
  const s = text(method).toUpperCase();
  return s.length > 0 && CARD_METHOD.test(s);
}

function paymentYears(lp: Record<string, unknown>, cardOnly: boolean): Set<number> {
  const rows = Array.isArray(lp.paymentsHistory) ? lp.paymentsHistory : [];
  const years = new Set<number>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const rec = row as { billingYear?: unknown; paymentMethod?: unknown };
    const year = billingYear(rec.billingYear);
    if (year == null) continue;
    if (cardOnly && !isCardMethod(rec.paymentMethod)) continue;
    years.add(year);
  }
  return years;
}

function hasVaultedCard(m: LaneMember): boolean {
  return Boolean(text(m.authnetPaymentProfileId) || text(m.stripeDefaultPaymentMethodId));
}

/** Authorize.Net stores expiry as "MMYY"; a card is good through the last day of that month. */
export function cardExpiredBy(expiry: string | null | undefined, on: Date): boolean {
  const digits = String(expiry || "").replace(/\D/g, "");
  if (digits.length !== 4) return false;
  const month = Number(digits.slice(0, 2));
  const year = 2000 + Number(digits.slice(2));
  if (!month || month > 12) return false;
  const firstOfNextMonth = Date.UTC(year, month, 1, 0, 0, 0);
  return on.getTime() >= firstOfNextMonth;
}

/**
 * Whether the renewal run (runAnnualRenewal in renewals.ts) would actually charge
 * this member's card on `asOf`. This is the single source of truth for "auto-renew":
 * the dashboard's auto-renew lane uses it so its count matches what Run a renewal
 * charges. Keep this in lock-step with the on-hold gate in renewals.ts — a member
 * charges iff they are NOT paying by check, have auto-renew on, hold a complete saved
 * card token, and that card is not expired.
 */
export function willAutoCharge(m: LaneMember, asOf: Date): boolean {
  if (text(m.paymentMethod).toLowerCase() === "check") return false;
  if (m.autoRenew !== true) return false;
  const hasAuthnetCard = Boolean(text(m.authnetCustomerProfileId) && text(m.authnetPaymentProfileId));
  const hasStripeCard = Boolean(text(m.stripeCustomerId) && text(m.stripeDefaultPaymentMethodId));
  if (!hasAuthnetCard && !hasStripeCard) return false;
  if (hasAuthnetCard && cardExpiredBy(m.authnetCardExpiry, asOf)) return false;
  return true;
}

/** June 1 (midday UTC) of the given year — the day the upcoming renewal charges. */
function juneFirstOf(year: number): Date {
  return new Date(Date.UTC(year, 5, 1, 12, 0, 0));
}

/** A saved card with auto-renew turned off is an opt-out. Imported records default autoRenew to false and have no vault, so that default is not an opt-out. */
function optedOutOfAutoRenew(m: LaneMember): boolean {
  return m.autoRenew === false && hasVaultedCard(m);
}

function isLifetime(m: LaneMember, lp: Record<string, unknown>): boolean {
  return Boolean(m.lifetimeAnnualFeeWaived || yes(lp.waiveFeeLifetime) || m.primaryMemberId);
}

/** Oil status shown in the workbench: the oil field, or member status when oil is blank. */
function oilStatus(lp: Record<string, unknown>): string {
  const oil = text(lp.oilWorkbenchStatus).toUpperCase();
  if (oil) return oil;
  return text(lp.workbenchMemberStatus).toUpperCase();
}

/**
 * Active oil or propane members owe the membership year that opened April 1,
 * unless they are lifetime, an additional property, holding a referral waiver,
 * not due until a later June, or already paid or waived for that year.
 */
export function owesCurrentYearDues(
  m: LaneMember & {
    status?: string;
    nextAnnualBillingDate?: Date | string | null;
    referralWaiveCredits?: number | null;
  },
  extraPaidYears?: Iterable<number>,
  now = new Date()
): boolean {
  if (m.status && m.status !== "active") return false;
  if (!isActiveServiceMember(m)) return false;
  const lp = (m.legacyProfile || {}) as Record<string, unknown>;
  if (isLifetime(m, lp)) return false;
  if ((m.referralWaiveCredits || 0) > 0) return false;
  const year = duesCollectionYear(now);
  const payYears = paymentYears(lp, false);
  if (extraPaidYears) {
    for (const paidYear of extraPaidYears) {
      if (typeof paidYear === "number" && paidYear >= 1990 && paidYear <= 2100) payYears.add(paidYear);
    }
  }
  if (payYears.has(year)) return false;
  if (m.nextAnnualBillingDate) {
    const nextYear = new Date(m.nextAnnualBillingDate).getUTCFullYear();
    if (Number.isFinite(nextYear) && nextYear > year) return false;
  }
  return true;
}

export function isActiveServiceMember(m: LaneMember): boolean {
  if (m.role && m.role !== "member") return false;
  const lp = (m.legacyProfile || {}) as Record<string, unknown>;
  const oilActive = oilStatus(lp) === "ACTIVE";
  const propaneActive = text(lp.propaneStatus).toUpperCase() === "ACTIVE";
  return oilActive || propaneActive;
}

export function classifyRenewalMember(
  m: LaneMember,
  cycle: RenewalCycle = renewalCycle(),
  extraPaidYears?: Iterable<number>
): RenewalClass {
  const empty: RenewalClass = {
    activeService: false,
    lifetime: false,
    autoRenew: false,
    manual: false,
    paidCurrent: false,
    paymentFailed: false,
    onHold: false,
  };
  if (!isActiveServiceMember(m)) return empty;

  const lp = (m.legacyProfile || {}) as Record<string, unknown>;
  const lifetime = isLifetime(m, lp);
  if (lifetime) return { ...empty, activeService: true, lifetime: true };

  const cardYears = paymentYears(lp, true);
  const payYears = paymentYears(lp, false);
  if (extraPaidYears) {
    for (const year of extraPaidYears) {
      if (typeof year === "number" && year >= 1990 && year <= 2100) payYears.add(year);
    }
  }
  const optedOut = optedOutOfAutoRenew(m);
  // Auto-renew lane = exactly who the run will charge on the upcoming June 1, so the
  // dashboard count matches "Will charge card". Members who historically paid by card
  // but have no saved token (the migration backlog) fall to the manual lane.
  const willCharge = willAutoCharge(m, juneFirstOf(cycle.nextRenewalYear));
  const wasAuto = !optedOut && (hasVaultedCard(m) || cardYears.has(cycle.priorBillingYear));
  // April 1 switches "paid this year" to the upcoming June. Before that, it is
  // still the June that already passed.
  const paidCurrent = payYears.has(duesCollectionYear());
  const failedThisSeason = duesYearJuneHasPassed() && !paidCurrent && wasAuto;

  return {
    activeService: true,
    lifetime: false,
    autoRenew: willCharge,
    manual: !willCharge,
    paidCurrent,
    paymentFailed: failedThisSeason,
    onHold: !paidCurrent && !wasAuto,
  };
}

export function renewalAmountCents(m: LaneMember): number {
  const lp = { ...((m.legacyProfile || {}) as Record<string, unknown>) };
  if (lp.seniorMember !== true && (yes(lp.seniorFlag) || yes(lp.SENIOR))) lp.seniorMember = true;
  if (lp.lowVolume !== true && yes(lp.lowVolume)) lp.lowVolume = true;
  return annualFeeCentsFor({ membershipPlan: m.membershipPlan, legacyProfile: lp });
}
