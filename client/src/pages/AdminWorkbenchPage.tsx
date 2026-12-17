import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../api";
import { useAuth } from "../authContext";
import DeliveryHistoryModal from "../components/DeliveryHistoryModal";
import PaymentHistoryView from "../components/PaymentHistoryView";
import {
  MemberFilterWidget,
  buildFilterFields,
  decodeFilters,
  encodeFilters,
  evaluateFilter,
  isBlankContactEmail,
  serverHandlesFilter,
  type MemberFilter,
} from "../components/MemberFilterWidget";
import { memberRecordMatchesQuery } from "../utils/memberSearch";
import { formatPhoneValue } from "../utils/phone";
import { hydrateLegacyProfile } from "../utils/legacyProfile";
import { mailInvoiceIsOn } from "../utils/mailInvoice";
import { oilCompanyNameForCode } from "../utils/oilCompanyCodes";
import { MEMBERSHIP_PLAN_META, duesCollectionYear, formatUsdFromCents, resolveMembershipPlan } from "../utils/membershipFees";
import PaymentFindModal from "../components/PaymentFindModal";
import InvoiceCopyEditor from "../components/InvoiceCopyEditor";
import {
  type InvoiceCopy,
  type InvoiceMember,
  INVOICE_COPY_STORAGE_KEY,
  membershipSeasonChoices,
  membershipSeasonLabel,
  currentMembershipSeasonStart,
  invoiceCopyForSeason,
  readStoredInvoiceCopy,
} from "../utils/invoice";
import { downloadMembershipInvoicePdf } from "../utils/invoicePdf";
import { LETTER_ORG, plainTextToEmailMiddle, previewPopupDocument, wrapEmailPreview, wrapLetterPreview, letterContextFromMember } from "../utils/emailPreview";
import RichEmailEditor, { htmlToPlainText } from "../components/RichEmailEditor";
import {
  applyTemplateVariables,
  orderedTemplateKeys,
  parseOilCompanyNotes,
  type EmailTemplateInfo,
} from "../utils/emailTemplateUtils";

const tabs = [
  "Data Entry",
  "Worksheet",
  "PAYMENT HISTORY",
  "MAILINGS",
  "PRINT FULL RECORD",
  "RUN BACKUP",
  "OIL CO FORM",
  "REFERRALS BY MEMBER",
  "MEMBERS LIST",
  "MEMBER STATUS RPT",
  "REFUND LETTER",
  "START DATE LETTER",
  "Multiple Referral Letter",
  "Renewal Mailing",
  "Prospective Mailing",
] as const;
type TabName = (typeof tabs)[number];

type Member = {
  _id: string;
  memberNumber?: string;
  firstName: string;
  lastName: string;
  email: string;
  phone?: string;
  addressLine1?: string;
  addressLine2?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  status: "active" | "expired" | "cancelled";
  notes?: string;
  notesHistory?: NoteEntry[];
  createdAt?: string;
  oilCompanyId?: { _id: string; name: string } | null;
  /** When set, this record is an additional (free/lifetime) property under a primary membership. */
  primaryMemberId?: string | null;
  lifetimeAnnualFeeWaived?: boolean;
  legacyProfile?: Record<string, unknown>;
  referralCount?: number;
  /** Set by the slim member list: at least one delivery-history row is stored. */
  deliveryHistoryHasRows?: boolean;
  authnetCardLast4?: string;
  authnetPaymentProfileId?: string;
  authnetCardExpiry?: string;
  nextAnnualBillingDate?: string;
  referralWaiveCredits?: number;
  membershipPlan?: string;
  renewalOnHold?: boolean;
  renewalHoldReason?: string;
};

type MembershipFlagKey = "standardMembership" | "seniorMember" | "lowVolume" | "waiveFeeLifetime";

type SameNameRecord = {
  _id: string;
  memberNumber: string;
  firstName: string;
  lastName: string;
  addressLine1: string;
  city: string;
  state: string;
  postalCode: string;
  linkedPropertyCount: number;
};

type PropertyGroupItem = {
  _id: string;
  memberNumber: string;
  firstName: string;
  lastName: string;
  addressLine1: string;
  city: string;
  state: string;
  postalCode: string;
  isPrimary: boolean;
  lifetime: boolean;
  paymentNotes: string;
};

type OilCompany = { _id: string; name: string; contactEmail?: string; contactPhone?: string; notes?: string; active?: boolean };
type PropaneCompany = { name: string; count?: number };
/** Renewal fields the server returns after a payment line changes them (e.g. a referral credit). */
type RenewalSummary = {
  nextAnnualBillingDate?: string | null;
  referralWaiveCredits?: number;
  renewalOnHold?: boolean;
  renewalHoldReason?: string;
  notPaidCurrentYr?: boolean;
};

type BillingEvent = {
  _id: string;
  kind: string;
  status: string;
  amountCents: number;
  billingYear?: number;
  createdAt: string;
  manualEntry?: boolean;
  paymentMethod?: string;
  checkNumber?: string;
  entryType?: string;
  paidDate?: string | null;
};
type Comm = { _id: string; channel: string; subject?: string; status: string; createdAt: string };
type ReferralPerson = {
  _id?: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  memberNumber?: string;
  legacyProfile?: { legacyId?: string };
};

/**
 * Show just the Approach ID (e.g. "15857"), stripping a company prefix like
 * "IVES-15857". OC-###### is this system's own number and is left intact so it
 * cannot be mistaken for an Approach ID.
 */
export const displayMemberId = (raw?: string | null): string => {
  const s = (raw || "").trim();
  if (!s) return "—";
  // OC-###### is assigned by this system. Stripping it made OC-001005 look like
  // Approach member 1005, who is a different person.
  if (/^OC-/i.test(s)) return s;
  const m = s.match(/^[A-Za-z]+[-\s_]?(\d+)$/);
  return m ? m[1] : s;
};

function savedToastMessage(f: WorkbenchFormState, isLinkedProperty: boolean): string {
  const street = (f.addressLine1 || "").trim();
  if (isLinkedProperty && street) {
    return `Address saved: ${street}${f.city ? `, ${f.city}` : ""}`;
  }
  if (isLinkedProperty) return "Property saved";
  return "Saved";
}

function propertyOrdinalLabel(n: number): string {
  const abs = Math.abs(n);
  const mod100 = abs % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (abs % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

/** Member ID shown in the referral panel — matches the top-left ID field. */
const referralPersonId = (p?: ReferralPerson | null): string =>
  displayMemberId(p?.memberNumber || p?.legacyProfile?.legacyId || "");
type Referral = { referrerMemberId?: ReferralPerson; creditedAt?: string };
type ReferralMade = { _id: string; creditedAt?: string; newMemberId?: ReferralPerson };
type NoteEntry = { _id?: string; text: string; createdAt: string; createdBy: string };
type DeliveryHistoryRow = {
  _id?: string;
  dateDelivered: string;
  deliveryYear: number;
  fuelType: "OIL" | "PROPANE";
  gallons: number;
  source?: "manual" | "import" | "legacy";
  oilCompany?: string;
  propaneCompany?: string;
};

function earliestDeliveryDay(rows: { dateDelivered: string }[]): string {
  let first = "";
  for (const row of rows) {
    const day = String(row.dateDelivered || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    if (!first || day < first) first = day;
  }
  return first;
}

type BackupHistoryEntry = {
  id: string;
  at: string;
  type: "manual" | "scheduled";
  location: string;
  sizeBytes: number;
};

function defaultWorkbenchMemberStatus(m: Member): string {
  const lp = (m.legacyProfile || {}) as Record<string, unknown>;
  const stored = lp.workbenchMemberStatus;
  if (typeof stored === "string" && stored.length > 0) return stored;
  if (m.status === "expired") return "INACTIVE";
  if (m.status === "cancelled") return "CANCELLED";
  if ((m.notes || "").toLowerCase().includes("prospect")) return "PROSPECTIVE";
  return "ACTIVE";
}

function workbenchStatusToApiStatus(ws: string): Member["status"] {
  if (ws === "INACTIVE") return "expired";
  if (ws === "CANCELLED") return "cancelled";
  return "active";
}

const WB_OIL_STATUS = ["ACTIVE", "INACTIVE", "PROSPECTIVE", "RESIDENT", "NO OIL", "UNKNOWN"] as const;
const WB_PROPANE_STATUS = ["ACTIVE", "INACTIVE", "PROSPECTIVE", "RESIDENT", "NO PROPANE", "UNKNOWN"] as const;
const ELECTRIC_STATUS = ["ELECTRIC", "PENDING", "INTERESTED", "UNKNOWN", "DROPPED"] as const;
const PHONE_TYPE = ["HOME", "WORK", "CELL"] as const;
const HOW_JOINED = ["WEB", "PHONE", "EVENT", "MAIL"] as const;
const REFERRAL_SOURCE = ["CCAG", "MEMBER", "OTHER"] as const;

function csvCell(v: unknown): string {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, "\"\"")}"` : s;
}

function fileNameStamp(now: Date = new Date()): string {
  return now.toISOString().replace(/[:.]/g, "-");
}

function escHtml(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}



export type WorkbenchFormState = {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  addressLine1: string;
  addressLine2: string;
  city: string;
  state: string;
  postalCode: string;
  notes: string;
  oilCompanyId: string;
  legacyProfile: Record<string, unknown>;
};

function sortLegacyProfileKeys(lp: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(lp).sort()) out[k] = lp[k];
  return out;
}

function serializeWorkbenchForm(f: WorkbenchFormState): string {
  return JSON.stringify({
    firstName: f.firstName,
    lastName: f.lastName,
    email: f.email,
    phone: f.phone,
    addressLine1: f.addressLine1,
    addressLine2: f.addressLine2,
    city: f.city,
    state: f.state,
    postalCode: f.postalCode,
    notes: f.notes,
    oilCompanyId: f.oilCompanyId,
    legacyProfile: sortLegacyProfileKeys(f.legacyProfile || {}),
  });
}

function buildWorkbenchPatchBody(form: WorkbenchFormState) {
  const ws = String(form.legacyProfile.workbenchMemberStatus ?? "ACTIVE");
  const status = workbenchStatusToApiStatus(ws);
  const legacyProfile = { ...form.legacyProfile } as Record<string, unknown>;
  const newMemberDt = String(legacyProfile.newMemberDt ?? "").trim();
  if (newMemberDt) legacyProfile.oilStartDate = newMemberDt;
  return { ...form, legacyProfile, status };
}

function memberFromApiPatch(prev: Member, raw: Record<string, unknown>, oilCos: OilCompany[]): Member {
  const next: Member = {
    ...prev,
    _id: String(raw._id ?? prev._id),
    memberNumber: (raw.memberNumber as string | undefined) ?? prev.memberNumber,
    firstName: (raw.firstName as string) ?? prev.firstName,
    lastName: (raw.lastName as string) ?? prev.lastName,
    email: (raw.email as string) ?? prev.email,
    phone: (raw.phone as string | undefined) ?? prev.phone,
    addressLine1: (raw.addressLine1 as string | undefined) ?? prev.addressLine1,
    addressLine2: (raw.addressLine2 as string | undefined) ?? prev.addressLine2,
    city: (raw.city as string | undefined) ?? prev.city,
    state: (raw.state as string | undefined) ?? prev.state,
    postalCode: (raw.postalCode as string | undefined) ?? prev.postalCode,
    status: (raw.status as Member["status"]) ?? prev.status,
    notes: (raw.notes as string | undefined) ?? prev.notes,
    notesHistory: (raw.notesHistory as NoteEntry[] | undefined) ?? prev.notesHistory,
    createdAt: (raw.createdAt as string | undefined) ?? prev.createdAt,
    primaryMemberId:
      raw.primaryMemberId === undefined
        ? prev.primaryMemberId
        : raw.primaryMemberId
          ? String(raw.primaryMemberId)
          : null,
    legacyProfile: hydrateLegacyProfile({
      ...(((raw.legacyProfile as Record<string, unknown> | undefined) ?? prev.legacyProfile) || {}),
    }),
    authnetCardLast4: (raw.authnetCardLast4 as string | undefined) ?? prev.authnetCardLast4,
    authnetPaymentProfileId: (raw.authnetPaymentProfileId as string | undefined) ?? prev.authnetPaymentProfileId,
    authnetCardExpiry: (raw.authnetCardExpiry as string | undefined) ?? prev.authnetCardExpiry,
    nextAnnualBillingDate: (raw.nextAnnualBillingDate as string | undefined) ?? prev.nextAnnualBillingDate,
    membershipPlan: (raw.membershipPlan as string | undefined) ?? prev.membershipPlan,
    renewalOnHold: (raw.renewalOnHold as boolean | undefined) ?? prev.renewalOnHold,
    renewalHoldReason: (raw.renewalHoldReason as string | undefined) ?? prev.renewalHoldReason,
  };
  const oid = raw.oilCompanyId;
  if (oid == null || oid === "") next.oilCompanyId = null;
  else if (typeof oid === "string") {
    const oc = oilCos.find((o) => o._id === oid);
    next.oilCompanyId = oc ? { _id: oc._id, name: oc.name } : { _id: oid, name: prev.oilCompanyId?.name || "—" };
  } else if (typeof oid === "object" && oid && "name" in oid) {
    next.oilCompanyId = oid as { _id: string; name: string };
  }
  return next;
}

const WORKBENCH_AUTOSAVE_MS = 2200;

function oilCoCode(notes?: string): string {
  if (!notes) return "";
  const match = notes.split("|").map((p) => p.trim()).find((p) => p.startsWith("Code: "));
  return match ? match.slice(6).trim() : "";
}

const COLLAPSED_PANELS_KEY = "wb.collapsedPanels.v1";

function loadCollapsedPanels(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(COLLAPSED_PANELS_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) {
      const ids = arr.filter((v) => typeof v === "string") as string[];
      return new Set(ids);
    }
  } catch {
    // ignore corrupted storage
  }
  return new Set();
}

type WorksheetColumn = {
  key: string;
  label: string;
  group: string;
  get: (m: Member) => string;
};

const lpStr = (m: Member, key: string): string => {
  const v = (m.legacyProfile as Record<string, unknown> | undefined)?.[key];
  if (v === undefined || v === null || v === "") return "";
  if (typeof v === "boolean") return v ? "Yes" : "";
  return String(v);
};

const WORKSHEET_COLUMNS: WorksheetColumn[] = [
  { key: "memberNumber", label: "Member #", group: "Identity", get: (m) => m.memberNumber || "" },
  { key: "firstName", label: "First Name", group: "Identity", get: (m) => m.firstName || "" },
  { key: "lastName", label: "Last Name", group: "Identity", get: (m) => m.lastName || "" },
  { key: "name", label: "Full Name", group: "Identity", get: (m) => `${m.firstName || ""} ${m.lastName || ""}`.trim() },
  { key: "midName1", label: "Mid Name", group: "Identity", get: (m) => lpStr(m, "midName1") },
  { key: "suffix1", label: "Suffix", group: "Identity", get: (m) => lpStr(m, "suffix1") },
  { key: "firstName2", label: "Second First Name", group: "Identity", get: (m) => lpStr(m, "firstName2") },
  { key: "lastName2", label: "Second Last Name", group: "Identity", get: (m) => lpStr(m, "lastName2") },
  { key: "newMemberDt", label: "New Member Date", group: "Identity", get: (m) => lpStr(m, "newMemberDt") },
  { key: "originalStartDate", label: "Original Start Date", group: "Identity", get: (m) => lpStr(m, "originalStartDate") },
  { key: "standardMembership", label: "Standard Member", group: "Identity", get: (m) => lpStr(m, "standardMembership") },
  { key: "seniorMember", label: "Senior Member", group: "Identity", get: (m) => lpStr(m, "seniorMember") },
  { key: "lowVolume", label: "Low Volume", group: "Identity", get: (m) => lpStr(m, "lowVolume") },
  { key: "waiveFeeLifetime", label: "Lifetime Member", group: "Identity", get: (m) => lpStr(m, "waiveFeeLifetime") },

  { key: "address", label: "Address", group: "Address", get: (m) => [m.addressLine1, m.addressLine2].filter(Boolean).join(", ") },
  { key: "addressLine1", label: "Address 1", group: "Address", get: (m) => m.addressLine1 || "" },
  { key: "aptNo1", label: "Apt #", group: "Address", get: (m) => lpStr(m, "aptNo1") },
  { key: "mailAddr", label: "Mailing Address", group: "Address", get: (m) => lpStr(m, "mailAddr") },
  { key: "city", label: "City", group: "Address", get: (m) => m.city || "" },
  { key: "state", label: "State", group: "Address", get: (m) => m.state || "" },
  { key: "postalCode", label: "Zip", group: "Address", get: (m) => m.postalCode || "" },

  { key: "phone", label: "Phone 1", group: "Contact", get: (m) => m.phone || "" },
  { key: "phone2", label: "Phone 2", group: "Contact", get: (m) => lpStr(m, "phone2") },
  { key: "phone3", label: "Phone 3", group: "Contact", get: (m) => lpStr(m, "phone3") },
  { key: "email", label: "Email", group: "Contact", get: (m) => (isBlankContactEmail(m.email) ? "" : m.email || "") },
  { key: "email2", label: "Email 2", group: "Contact", get: (m) => lpStr(m, "email2") },
  { key: "emailOptOut", label: "Opted Out", group: "Contact", get: (m) => lpStr(m, "emailOptOut") },
  {
    key: "mailInvoice",
    label: "Mail Invoice",
    group: "Contact",
    get: (m) => (mailInvoiceIsOn(m.email, m.legacyProfile as Record<string, unknown> | undefined) ? "Yes" : ""),
  },

  { key: "howJoined", label: "How Joined", group: "Status", get: (m) => lpStr(m, "howJoined") },
  { key: "referralSource", label: "Referral Source", group: "Status", get: (m) => lpStr(m, "referralSource") },
  { key: "referredById", label: "Referred By ID", group: "Status", get: (m) => lpStr(m, "referredById") },
  { key: "referralCount", label: "Total Referred", group: "Status", get: (m) => String(m.referralCount ?? 0) },
  { key: "dateReferred", label: "Date Referred", group: "Status", get: (m) => lpStr(m, "dateReferred") },
  { key: "callBack", label: "Call Back", group: "Status", get: (m) => lpStr(m, "callBack") },
  { key: "callBackDate", label: "Call Back Date", group: "Status", get: (m) => lpStr(m, "callBackDate") },
  { key: "status", label: "Status", group: "Status", get: (m) => m.status || "" },

  { key: "oilCompany", label: "Oil Company", group: "Oil", get: (m) => m.oilCompanyId?.name || "" },
  { key: "oilId", label: "Oil ID", group: "Oil", get: (m) => lpStr(m, "oilId") },
  { key: "oilStartDate", label: "Oil Start Date", group: "Oil", get: (m) => lpStr(m, "oilStartDate") },
  { key: "oilWorkbenchStatus", label: "Oil Status", group: "Oil", get: (m) => lpStr(m, "oilWorkbenchStatus") },
  { key: "nrdOil", label: "NRD-Oil", group: "Oil", get: (m) => lpStr(m, "nrdOil") },

  { key: "propaneCompanyName", label: "Propane Company", group: "Propane", get: (m) => lpStr(m, "propaneCompanyName") },
  { key: "propaneId", label: "Propane ID", group: "Propane", get: (m) => lpStr(m, "propaneId") },
  { key: "propaneStartDate", label: "Propane Start Date", group: "Propane", get: (m) => lpStr(m, "propaneStartDate") },
  { key: "propaneStatus", label: "Propane Status", group: "Propane", get: (m) => lpStr(m, "propaneStatus") },
  { key: "nrdProp", label: "NRD-Prop", group: "Propane", get: (m) => lpStr(m, "nrdProp") },

  { key: "electricStatus", label: "Electric Status", group: "Electric", get: (m) => lpStr(m, "electricStatus") },
  { key: "electricSignUpDate", label: "Electric Sign Up Date", group: "Electric", get: (m) => lpStr(m, "electricSignUpDate") },
  { key: "electricStartDate", label: "Electric Start Date", group: "Electric", get: (m) => lpStr(m, "electricStartDate") },
  { key: "electricAccountNumber", label: "Electric Account #", group: "Electric", get: (m) => lpStr(m, "electricAccountNumber") },
  { key: "droppedDate", label: "Electric Dropped Date", group: "Electric", get: (m) => lpStr(m, "droppedDate") },
  { key: "delinquent", label: "Delinquent", group: "Electric", get: (m) => lpStr(m, "delinquent") },
  { key: "notPaidCurrentYr", label: "Not Paid Current Yr", group: "Electric", get: (m) => lpStr(m, "notPaidCurrentYr") },

  { key: "notes", label: "Notes", group: "Misc", get: (m) => m.notes || "" },
];

const BULK_AUDIENCE_KEY = "workbenchBulkAudience";

type BulkAudienceMeta = {
  label: string;
  withEmail: number;
  ensurePaymentLink?: boolean;
  templateKey?: string;
};

function loadBulkAudience(): { ids: string[] | null; meta: BulkAudienceMeta | null } {
  try {
    const raw = sessionStorage.getItem(BULK_AUDIENCE_KEY);
    if (!raw) return { ids: null, meta: null };
    const parsed = JSON.parse(raw) as {
      label?: unknown;
      ids?: unknown;
      withEmail?: unknown;
      ensurePaymentLink?: unknown;
      templateKey?: unknown;
    };
    const ids = Array.isArray(parsed.ids)
      ? parsed.ids.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    if (!ids.length) return { ids: null, meta: null };
    return {
      ids,
      meta: {
        label: typeof parsed.label === "string" && parsed.label.trim() ? parsed.label : "Selected list",
        withEmail: typeof parsed.withEmail === "number" ? parsed.withEmail : 0,
        ensurePaymentLink: parsed.ensurePaymentLink === true,
        templateKey: typeof parsed.templateKey === "string" ? parsed.templateKey : undefined,
      },
    };
  } catch {
    return { ids: null, meta: null };
  }
}

const WORKSHEET_COLUMN_KEYS = WORKSHEET_COLUMNS.map((c) => c.key);
const WORKSHEET_COLS_STORAGE_KEY = "workbench.worksheetColumns";

function loadWorksheetVisibleColumns(): string[] {
  try {
    const raw = localStorage.getItem(WORKSHEET_COLS_STORAGE_KEY);
    if (!raw) return WORKSHEET_COLUMN_KEYS;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return WORKSHEET_COLUMN_KEYS;
    const known = new Set(WORKSHEET_COLUMN_KEYS);
    const filtered = (parsed as unknown[]).filter((k): k is string => typeof k === "string" && known.has(k));
    return filtered.length > 0 ? filtered : WORKSHEET_COLUMN_KEYS;
  } catch {
    return WORKSHEET_COLUMN_KEYS;
  }
}

export default function AdminWorkbenchPage() {
  const { token } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const [storedAudience] = useState(loadBulkAudience);
  const memberParam = searchParams.get("member") ?? "";
  const missingMemberFetchAttempt = useRef<string | null>(null);
  // Set when filters are cleared programmatically to reveal a `?member=` record;
  // suppresses the one index-reset that would otherwise clobber the selection.
  const suppressIndexResetRef = useRef(false);
  const [activeTab, setActiveTab] = useState<TabName>(
    searchParams.get("tab") === "MAILINGS" || storedAudience.ids ? "MAILINGS" : "Data Entry"
  );
  const [members, setMembers] = useState<Member[]>([]);

  function applyRenewalSummary(memberId: string, summary?: RenewalSummary) {
    if (!summary) return;
    setMembers((prev) =>
      prev.map((m) =>
        m._id === memberId
          ? {
              ...m,
              nextAnnualBillingDate: summary.nextAnnualBillingDate ?? m.nextAnnualBillingDate,
              renewalOnHold: summary.renewalOnHold ?? m.renewalOnHold,
              renewalHoldReason: summary.renewalHoldReason ?? m.renewalHoldReason,
              legacyProfile:
                summary.notPaidCurrentYr === undefined
                  ? m.legacyProfile
                  : {
                      ...(m.legacyProfile || {}),
                      notPaidCurrentYr: summary.notPaidCurrentYr,
                      notPaidCurrentYrManual: false,
                    },
            }
          : m
      )
    );
    if (summary.notPaidCurrentYr === undefined) return;
    setForm((f) => {
      if (formAppliesToMemberIdRef.current !== memberId) return f;
      const next = {
        ...f,
        legacyProfile: {
          ...f.legacyProfile,
          notPaidCurrentYr: summary.notPaidCurrentYr,
          notPaidCurrentYrManual: false,
        },
      };
      baselineSerializedRef.current = serializeWorkbenchForm(next);
      formRef.current = next;
      return next;
    });
  }
  const [filters, setFilters] = useState<MemberFilter[]>(() => decodeFilters(searchParams.get("filters") || ""));
  const [quickSearch, setQuickSearch] = useState<string>(() => searchParams.get("q") || "");
  const [worksheetSort, setWorksheetSort] = useState<{ key: string; dir: "asc" | "desc" }>({
    key: "name",
    dir: "asc",
  });
  const [worksheetVisibleColumns, setWorksheetVisibleColumns] = useState<string[]>(() => loadWorksheetVisibleColumns());
  const [worksheetColumnPickerOpen, setWorksheetColumnPickerOpen] = useState(false);
  const [worksheetPage, setWorksheetPage] = useState(1);

  useEffect(() => {
    try {
      localStorage.setItem(WORKSHEET_COLS_STORAGE_KEY, JSON.stringify(worksheetVisibleColumns));
    } catch {
      /* ignore quota errors */
    }
  }, [worksheetVisibleColumns]);

  const activeWorksheetColumns = useMemo(() => {
    const visible = new Set(worksheetVisibleColumns);
    return WORKSHEET_COLUMNS.filter((c) => visible.has(c.key));
  }, [worksheetVisibleColumns]);
  const [index, setIndex] = useState(0);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [totalMemberCount, setTotalMemberCount] = useState<number | null>(null);
  // Plain browse is the newest 200. Last-record moves this window to the end.
  const [browseSkip, setBrowseSkip] = useState(0);
  const selectAfterLoadRef = useRef<"first" | "last" | null>(null);
  const memberLoadSeq = useRef(0);
  const memberLoadAbort = useRef<AbortController | null>(null);
  const [oilCompanies, setOilCompanies] = useState<OilCompany[]>([]);
  const [referralSources, setReferralSources] = useState<string[]>([...REFERRAL_SOURCE]);
  const [referralCustom, setReferralCustom] = useState("");
  const [referralCustomOpen, setReferralCustomOpen] = useState(false);
  const [propaneCompanies, setPropaneCompanies] = useState<PropaneCompany[]>([]);
  const [billing, setBilling] = useState<BillingEvent[]>([]);
  const [communications, setCommunications] = useState<Comm[]>([]);
  const [referral, setReferral] = useState<Referral | null>(null);
  const [referralsMade, setReferralsMade] = useState<ReferralMade[]>([]);
  const [referrerEditing, setReferrerEditing] = useState(false);
  const [referrerQuery, setReferrerQuery] = useState("");
  const [referrerSaving, setReferrerSaving] = useState(false);
  const [referrerError, setReferrerError] = useState("");
  // "Members they referred" admin edit controls.
  // Collapsed by default: the section shows just the total; click the bar to reveal the list.
  const [referralsListOpen, setReferralsListOpen] = useState(false);
  const [referralAddOpen, setReferralAddOpen] = useState(false);
  const [referralAddQuery, setReferralAddQuery] = useState("");
  const [referralsMadeSaving, setReferralsMadeSaving] = useState(false);
  const [referralsMadeError, setReferralsMadeError] = useState("");

  // Oil Company editing state
  const [editingOilCo, setEditingOilCo] = useState<OilCompany | null>(null);
  const [oilCoForm, setOilCoForm] = useState({ name: "", contactEmail: "", contactPhone: "", notes: "" });
  const [showAddOilCo, setShowAddOilCo] = useState(false);

  // Notes state
  const [newNote, setNewNote] = useState("");
  const [actionMessage, setActionMessage] = useState("");
  const [backupHistory, setBackupHistory] = useState<BackupHistoryEntry[]>([]);
  const [mailTemplateKey, setMailTemplateKey] = useState<string>(
    storedAudience.meta?.templateKey || "oilCompanyAssigned"
  );
  const [mailSubject, setMailSubject] = useState<string>("");
  const [mailHtml, setMailHtml] = useState<string>("");
  const [mailText, setMailText] = useState<string>("");
  const [emailTemplates, setEmailTemplates] = useState<Record<string, EmailTemplateInfo> | null>(null);
  const [mailTemplatesLoading, setMailTemplatesLoading] = useState(false);
  // Only enabled templates are offered for a manual send (disabled = retired).
  const enabledMailTemplateKeys = useMemo(
    () => (emailTemplates ? orderedTemplateKeys(emailTemplates).filter((k) => emailTemplates[k]?.enabled !== false) : []),
    [emailTemplates]
  );
  const [emailMergeData, setEmailMergeData] = useState<Record<string, unknown> | null>(null);
  const [mailToEmail, setMailToEmail] = useState("");
  const [mailSending, setMailSending] = useState(false);
  const [bulkSending, setBulkSending] = useState(false);
  const [paymentFindOpen, setPaymentFindOpen] = useState(false);
  const [invoiceSeasonStart, setInvoiceSeasonStart] = useState(() => currentMembershipSeasonStart());
  const [invoiceCopy, setInvoiceCopy] = useState<InvoiceCopy>(() =>
    readStoredInvoiceCopy(membershipSeasonLabel(currentMembershipSeasonStart()))
  );
  // When set (from a renewal list or Payment Find), bulk email targets these members instead of the current filter.
  const [bulkAudienceIds, setBulkAudienceIds] = useState<string[] | null>(storedAudience.ids);
  const [bulkAudienceMeta, setBulkAudienceMeta] = useState<BulkAudienceMeta | null>(storedAudience.meta);
  const [deliveryHistoryOpen, setDeliveryHistoryOpen] = useState(false);
  const [lazyDeliveryRows, setLazyDeliveryRows] = useState<DeliveryHistoryRow[] | null>(null);
  const [propertyGroup, setPropertyGroup] = useState<PropertyGroupItem[]>([]);
  const [sameNameRecords, setSameNameRecords] = useState<SameNameRecord[]>([]);
  const [sameNameFinderOpen, setSameNameFinderOpen] = useState(false);
  /** Membership checkbox change waiting on the staff confirm modal. */
  const [pendingMembershipChange, setPendingMembershipChange] = useState<{
    key: MembershipFlagKey;
    checked: boolean;
    title: string;
    message: string;
  } | null>(null);
  const [sameNameGroups, setSameNameGroups] = useState<Array<{ name: string; records: SameNameRecord[] }>>([]);
  const [sameNameFinderLoading, setSameNameFinderLoading] = useState(false);
  const [sameNameFinderError, setSameNameFinderError] = useState("");
  const [addingProperty, setAddingProperty] = useState(false);
  const [showAddProperty, setShowAddProperty] = useState(false);
  const emptyPropAddress = { addressLine1: "", addressLine2: "", city: "", state: "", postalCode: "" };
  const [newPropAddress, setNewPropAddress] = useState(emptyPropAddress);
  const [adoptPropertyQuery, setAdoptPropertyQuery] = useState("");
  const [adoptingProperty, setAdoptingProperty] = useState(false);
  const [adoptPropertyError, setAdoptPropertyError] = useState("");
  const [adoptMatches, setAdoptMatches] = useState<Member[]>([]);
  const [adoptSearchLoading, setAdoptSearchLoading] = useState(false);
  const [grabberFocus, setGrabberFocus] = useState(false);
  const pendingAddressFocusRef = useRef(false);
  const address1Ref = useRef<HTMLInputElement>(null);

  const [collapsedPanels, setCollapsedPanels] = useState<Set<string>>(loadCollapsedPanels);

  useEffect(() => {
    try {
      window.localStorage.setItem(COLLAPSED_PANELS_KEY, JSON.stringify(Array.from(collapsedPanels)));
    } catch {
      // ignore quota errors
    }
  }, [collapsedPanels]);

  function togglePanel(id: string) {
    setCollapsedPanels((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function panelHeader(id: string, title: string) {
    const collapsed = collapsedPanels.has(id);
    return (
      <button
        type="button"
        className="admin-wb-panel-title admin-wb-panel-toggle"
        aria-expanded={!collapsed}
        onClick={() => togglePanel(id)}
      >
        <span>{title}</span>
        <span className="admin-wb-collapse-chevron" aria-hidden="true">{collapsed ? "+" : "−"}</span>
      </button>
    );
  }

  // Shared "Referrals by member" block: view + full admin CRUD over the referral
  // relationships. Rendered both on the Data Entry tab and the dedicated tab.
  function renderReferralsByMember() {
    const referrerName = referral?.referrerMemberId
      ? `${referral.referrerMemberId.firstName || ""} ${referral.referrerMemberId.lastName || ""}`.trim() || "None"
      : "None";
    const referredIds = new Set(
      referralsMade.map((r) => r.newMemberId?._id).filter(Boolean) as string[]
    );
    return (
      <>
        <div className="admin-card admin-workbench-section">
          <div className="admin-toolbar" style={{ justifyContent: "space-between", marginBottom: "0.75rem" }}>
            <h2 style={{ margin: 0 }}>Referred by</h2>
            {!referrerEditing && (
              <div style={{ display: "flex", gap: "0.5rem" }}>
                <button type="button" className="admin-btn" onClick={() => { setReferrerEditing(true); setReferrerError(""); }}>
                  {referral?.referrerMemberId ? "Change" : "Set referrer"}
                </button>
                {referral?.referrerMemberId && (
                  <button type="button" className="admin-btn" disabled={referrerSaving} onClick={() => void saveReferrer(null)}>
                    Clear
                  </button>
                )}
              </div>
            )}
          </div>
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead><tr><th>Referrer</th><th>Member ID</th><th>Date Referred</th></tr></thead>
              <tbody>
                <tr>
                  <td>{referrerName}</td>
                  <td>{referral?.referrerMemberId ? referralPersonId(referral.referrerMemberId) : "—"}</td>
                  <td>
                    {referral?.referrerMemberId && referral?.creditedAt
                      ? new Date(referral.creditedAt).toISOString().slice(0, 10)
                      : "—"}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          {referrerError && <p className="admin-error" style={{ marginTop: "0.5rem" }}>{referrerError}</p>}
          {referrerEditing && (
            <div style={{ marginTop: "0.75rem" }}>
              <div className="admin-toolbar" style={{ marginBottom: "0.5rem" }}>
                <input
                  className="admin-input"
                  autoFocus
                  placeholder="Search members by name, member #, or email…"
                  value={referrerQuery}
                  onChange={(e) => setReferrerQuery(e.target.value)}
                  style={{ flex: 1 }}
                />
                <button type="button" className="admin-btn" onClick={() => { setReferrerEditing(false); setReferrerQuery(""); }}>
                  Cancel
                </button>
              </div>
              {referrerQuery.trim().length >= 2 && (
                <div className="admin-table-wrap" style={{ maxHeight: "260px", overflowY: "auto" }}>
                  <table className="admin-table">
                    <tbody>
                      {(() => {
                        const needle = referrerQuery.trim().toLowerCase();
                        const matches = members
                          .filter((m) => m._id !== current?._id)
                          .filter((m) => {
                            const hay = `${m.firstName} ${m.lastName} ${m.memberNumber || ""} ${m.email}`.toLowerCase();
                            return hay.includes(needle);
                          })
                          .slice(0, 25);
                        if (matches.length === 0) {
                          return <tr><td className="admin-meta">No matches</td></tr>;
                        }
                        return matches.map((m) => (
                          <tr key={m._id} style={{ cursor: "pointer" }} onClick={() => { if (!referrerSaving) void saveReferrer(m._id); }}>
                            <td>{`${m.firstName || ""} ${m.lastName || ""}`.trim() || "—"}</td>
                            <td>{m.memberNumber || "—"}</td>
                            <td>{m.email}</td>
                          </tr>
                        ));
                      })()}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="admin-card admin-workbench-section">
          <div className="admin-toolbar" style={{ justifyContent: "space-between", marginBottom: referralsListOpen ? "0.75rem" : 0 }}>
            <button
              type="button"
              onClick={() => setReferralsListOpen((o) => !o)}
              aria-expanded={referralsListOpen}
              title={referralsListOpen ? "Hide list" : "Show list"}
              style={{ display: "flex", alignItems: "center", gap: "0.5rem", background: "none", border: "none", cursor: "pointer", font: "inherit", padding: 0, color: "inherit" }}
            >
              <span aria-hidden style={{ display: "inline-block", transition: "transform 0.15s", transform: referralsListOpen ? "rotate(90deg)" : "none", fontSize: "0.8rem" }}>▶</span>
              <h2 style={{ margin: 0 }}>Members they referred ({referralsMade.length})</h2>
            </button>
            {referralsListOpen && !referralAddOpen && (
              <button
                type="button"
                className="admin-btn"
                disabled={referralsMadeSaving}
                onClick={() => { setReferralAddOpen(true); setReferralsMadeError(""); setReferralAddQuery(""); }}
              >
                + Add referral
              </button>
            )}
          </div>
          {referralsListOpen && (<>
          {referralsMadeError && <p className="admin-error" style={{ marginBottom: "0.5rem" }}>{referralsMadeError}</p>}
          {referralAddOpen && (
            <div style={{ marginBottom: "0.75rem" }}>
              <div className="admin-toolbar" style={{ marginBottom: "0.5rem" }}>
                <input
                  className="admin-input"
                  autoFocus
                  placeholder="Search members to credit as referred by this member…"
                  value={referralAddQuery}
                  onChange={(e) => setReferralAddQuery(e.target.value)}
                  style={{ flex: 1 }}
                />
                <button type="button" className="admin-btn" onClick={() => { setReferralAddOpen(false); setReferralAddQuery(""); }}>
                  Cancel
                </button>
              </div>
              {referralAddQuery.trim().length >= 2 && (
                <div className="admin-table-wrap" style={{ maxHeight: "260px", overflowY: "auto" }}>
                  <table className="admin-table">
                    <tbody>
                      {(() => {
                        const needle = referralAddQuery.trim().toLowerCase();
                        const matches = members
                          .filter((m) => m._id !== current?._id && !referredIds.has(m._id))
                          .filter((m) => {
                            const hay = `${m.firstName} ${m.lastName} ${m.memberNumber || ""} ${m.email}`.toLowerCase();
                            return hay.includes(needle);
                          })
                          .slice(0, 25);
                        if (matches.length === 0) {
                          return <tr><td className="admin-meta">No matches</td></tr>;
                        }
                        return matches.map((m) => (
                          <tr key={m._id} style={{ cursor: "pointer" }} onClick={() => { if (!referralsMadeSaving) void setReferralMade(m._id, true); }}>
                            <td>{`${m.firstName || ""} ${m.lastName || ""}`.trim() || "—"}</td>
                            <td>{m.memberNumber || "—"}</td>
                            <td>{m.email}</td>
                          </tr>
                        ));
                      })()}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead><tr><th>Member</th><th>Member ID</th><th>Date Referred</th><th></th></tr></thead>
              <tbody>
                {referralsMade.length === 0 ? (
                  <tr><td colSpan={4} className="admin-meta">No referrals yet</td></tr>
                ) : (
                  referralsMade.map((r) => (
                    <tr key={r._id}>
                      <td>{r.newMemberId ? `${r.newMemberId.firstName || ""} ${r.newMemberId.lastName || ""}`.trim() || "—" : "—"}</td>
                      <td>{r.newMemberId ? referralPersonId(r.newMemberId) : "—"}</td>
                      <td>
                        <input
                          className="admin-input"
                          type="date"
                          style={{ width: "150px" }}
                          disabled={referralsMadeSaving}
                          value={r.creditedAt ? new Date(r.creditedAt).toISOString().slice(0, 10) : ""}
                          onChange={(e) => { if (e.target.value) void saveReferralDate(r._id, e.target.value); }}
                        />
                      </td>
                      <td>
                        <button
                          type="button"
                          className="admin-btn admin-btn-ghost"
                          disabled={referralsMadeSaving || !r.newMemberId?._id}
                          onClick={() => {
                            const name = r.newMemberId ? `${r.newMemberId.firstName || ""} ${r.newMemberId.lastName || ""}`.trim() : "this member";
                            if (r.newMemberId?._id && window.confirm(`Remove ${name || "this member"} from referrals made by this member?`)) {
                              void setReferralMade(r.newMemberId._id, false);
                            }
                          }}
                        >
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          </>)}
        </div>
      </>
    );
  }

  const [form, setForm] = useState<WorkbenchFormState>({
    firstName: "",
    lastName: "",
    email: "",
    phone: "",
    addressLine1: "",
    addressLine2: "",
    city: "",
    state: "",
    postalCode: "",
    notes: "",
    oilCompanyId: "",
    legacyProfile: {},
  });
  const formRef = useRef(form);
  formRef.current = form;
  const baselineSerializedRef = useRef("");
  const formAppliesToMemberIdRef = useRef<string | null>(null);
  const saveInFlightRef = useRef(false);
  const [saveToast, setSaveToast] = useState<{ message: string; ok: boolean } | null>(null);
  const saveToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [saveTick, setSaveTick] = useState(0);

  async function loadMembers() {
    if (!token) return;
    // A renewal category or Find list owns the browser until it is cleared.
    if (bulkAudienceIds?.length) return;
    const seq = ++memberLoadSeq.current;
    memberLoadAbort.current?.abort();
    const abort = new AbortController();
    memberLoadAbort.current = abort;
    setLoading(true);
    setListError(null);
    try {
      const q = quickSearch.trim();
      const params = new URLSearchParams({ slim: "1" });
      // Browse, search, and filters include every member, active or not.
      if (q) params.set("q", q);
      // Last-record loads the oldest page. Search and filters always start at 0.
      if (!q && filters.length === 0 && browseSkip > 0) params.set("skip", String(browseSkip));
      // Every structured filter is applied in Mongo so the result is the full
      // match set, not the 200 most recently loaded records.
      const enc = encodeFilters(filters);
      if (enc) params.set("filters", enc);
      const needsFullScan = filters.some((f) => !serverHandlesFilter(f));
      if ((needsFullScan || filters.length > 0) && !q) params.set("all", "1");
      const { members: rows, total } = await api<{ members: Member[]; total?: number }>(
        `/api/admin/members?${params}`,
        { token, signal: abort.signal }
      );
      if (seq !== memberLoadSeq.current) return;
      let nextRows = rows;
      const wanted = memberParam.trim();
      if (wanted && !nextRows.some((m) => m._id === wanted)) {
        try {
          const extra = await api<{ member: Member }>(`/api/admin/members/${wanted}`, { token });
          if (seq !== memberLoadSeq.current) return;
          if (extra?.member?._id) nextRows = [extra.member, ...nextRows];
        } catch {
          /* member may have been deleted */
        }
      }
      if (seq !== memberLoadSeq.current) return;
      setMembers((prev) => {
        // Completing "virgini" → "virginia" used to refetch as a state-only query
        // and replace name hits with []. Keep the current list when the server
        // returns nothing but those records still match as a person/address.
        if (nextRows.length === 0 && q && prev.some((m) => memberRecordMatchesQuery(m, q))) {
          return prev;
        }
        return nextRows.map((m) => ({
          ...m,
          legacyProfile: hydrateLegacyProfile({ ...(m.legacyProfile || {}) } as Record<string, unknown>),
        }));
      });
      if (wanted) {
        const idx = nextRows.findIndex((m) => m._id === wanted);
        if (idx >= 0) {
          suppressIndexResetRef.current = true;
          setIndex(idx);
        }
      }
      const navIntent = selectAfterLoadRef.current;
      if (navIntent) {
        selectAfterLoadRef.current = null;
        setIndex(navIntent === "last" ? Math.max(0, nextRows.length - 1) : 0);
      }
      if (total != null) setTotalMemberCount(total);
    } catch (e) {
      if (seq !== memberLoadSeq.current) return;
      if (e instanceof DOMException && e.name === "AbortError") return;
      setListError(e instanceof Error ? e.message : "Could not load members");
    } finally {
      if (seq === memberLoadSeq.current) setLoading(false);
    }
  }

  async function loadOilCompanies() {
    if (!token) return;
    const { oilCompanies: rows } = await api<{ oilCompanies: OilCompany[] }>(
      "/api/admin/oil-companies?includeInactive=1",
      { token }
    );
    setOilCompanies(rows);
  }

  async function loadReferralSources() {
    if (!token) return;
    try {
      const { referralSources: rows } = await api<{ referralSources: string[] }>(
        "/api/admin/referral-sources",
        { token }
      );
      if (rows.length) setReferralSources(rows);
    } catch {
      // Non-fatal: fall back to the built-in defaults.
    }
  }

  // Persist a new referral option to the global list, then return its
  // canonical value (existing options are reused case-insensitively).
  async function addReferralSource(raw: string): Promise<string | null> {
    const value = raw.trim();
    if (!token || !value) return null;
    try {
      const { value: saved } = await api<{ value: string }>("/api/admin/referral-sources", {
        method: "POST",
        token,
        body: JSON.stringify({ value }),
      });
      await loadReferralSources();
      return saved;
    } catch {
      return null;
    }
  }

  // Admin correction: set / change / clear who referred the current member.
  async function saveReferrer(referrerMemberId: string | null) {
    if (!token || !current) return;
    setReferrerSaving(true);
    setReferrerError("");
    try {
      const r = await api<{ referral: Referral | null; referralsMade: ReferralMade[] }>(
        `/api/admin/members/${current._id}/referrer`,
        { method: "PUT", token, body: JSON.stringify({ referrerMemberId }) }
      );
      setReferral(r.referral || null);
      setReferralsMade(r.referralsMade || []);
      setReferrerEditing(false);
      setReferrerQuery("");
    } catch (e) {
      setReferrerError(e instanceof Error ? e.message : "Update failed");
    } finally {
      setReferrerSaving(false);
    }
  }

  // Reload the current member's referral data (used after editing "referrals made").
  async function reloadCurrentReferrals() {
    if (!token || !current) return;
    const r = await api<{ referral: Referral | null; referralsMade?: ReferralMade[] }>(
      `/api/admin/members/${current._id}`,
      { token }
    );
    setReferral(r.referral || null);
    setReferralsMade(r.referralsMade || []);
  }

  // Admin correction: manually add a member to the current member's "referrals made" list,
  // or remove one (referrerMemberId=null on that member).
  async function setReferralMade(newMemberId: string, add: boolean) {
    if (!token || !current) return;
    setReferralsMadeSaving(true);
    setReferralsMadeError("");
    try {
      await api(
        `/api/admin/members/${newMemberId}/referrer`,
        { method: "PUT", token, body: JSON.stringify({ referrerMemberId: add ? current._id : null }) }
      );
      await reloadCurrentReferrals();
      setReferralAddOpen(false);
      setReferralAddQuery("");
    } catch (e) {
      setReferralsMadeError(e instanceof Error ? e.message : "Update failed");
    } finally {
      setReferralsMadeSaving(false);
    }
  }

  // Admin correction: edit an existing referral's credited date.
  async function saveReferralDate(referralId: string, creditedAt: string) {
    if (!token || !creditedAt) return;
    setReferralsMadeSaving(true);
    setReferralsMadeError("");
    try {
      const r = await api<{ referralsMade?: ReferralMade[] }>(
        `/api/admin/referrals/${referralId}`,
        { method: "PATCH", token, body: JSON.stringify({ creditedAt }) }
      );
      if (r.referralsMade) setReferralsMade(r.referralsMade);
      else await reloadCurrentReferrals();
    } catch (e) {
      setReferralsMadeError(e instanceof Error ? e.message : "Update failed");
    } finally {
      setReferralsMadeSaving(false);
    }
  }

  async function loadPropaneCompanies() {
    if (!token) return;
    try {
      const { propaneCompanies: rows } = await api<{ propaneCompanies: PropaneCompany[] }>(
        "/api/admin/propane-companies",
        { token }
      );
      setPropaneCompanies(rows);
    } catch {
      // Non-fatal: filter dropdown will just be empty.
    }
  }

  useEffect(() => {
    const nextFiltersEnc = searchParams.get("filters") || "";
    const nextQ = searchParams.get("q") || "";
    setFilters((prev) => (encodeFilters(prev) === nextFiltersEnc ? prev : decodeFilters(nextFiltersEnc)));
    setQuickSearch((prev) => (prev === nextQ ? prev : nextQ));
  }, [searchParams]);

  function applyFilters(next: MemberFilter[]) {
    setFilters(next);
    setSearchParams((prev) => {
      const np = new URLSearchParams(prev);
      const enc = encodeFilters(next);
      if (enc) np.set("filters", enc);
      else np.delete("filters");
      return np;
    });
  }

  function applyQuickSearch(value: string) {
    setQuickSearch(value);
    setSearchParams((prev) => {
      const np = new URLSearchParams(prev);
      const trimmed = value.trim();
      if (trimmed) np.set("q", trimmed);
      else np.delete("q");
      return np;
    });
  }

  function selectMemberById(id: string) {
    const filteredIdx = filteredMembers.findIndex((m) => m._id === id);
    if (filteredIdx >= 0) setIndex(filteredIdx);
    setSearchParams((prev) => {
      const np = new URLSearchParams(prev);
      np.set("member", id);
      return np;
    }, { replace: true });
  }

  useEffect(() => {
    void loadOilCompanies();
    void loadPropaneCompanies();
    void loadReferralSources();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  useEffect(() => {
    if (!showAddProperty || !token) return;
    const q = adoptPropertyQuery.trim();
    if (q.length < 2) {
      setAdoptMatches([]);
      setAdoptSearchLoading(false);
      return;
    }
    let cancelled = false;
    setAdoptSearchLoading(true);
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const params = new URLSearchParams({ slim: "1", q });
          const { members: rows } = await api<{ members: Member[] }>(`/api/admin/members?${params}`, { token });
          if (!cancelled) setAdoptMatches(rows || []);
        } catch {
          if (!cancelled) setAdoptMatches([]);
        } finally {
          if (!cancelled) setAdoptSearchLoading(false);
        }
      })();
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [adoptPropertyQuery, showAddProperty, token]);

  useEffect(() => {
    if (!token) return;
    function onFocus() {
      void loadOilCompanies();
      void loadPropaneCompanies();
      void loadReferralSources();
    }
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  // Debounced server-side member fetch. Empty query + no filters → 200 most recent of every member,
  // or the oldest 200 when the last-record arrow has moved the window.
  // Any structured filter is applied in Mongo so the match set is complete.
  // Non-empty search uses a 350 ms debounce and covers active and inactive members.
  // A selected mailing audience replaces that browse set entirely.
  useEffect(() => {
    if (!token) return;
    if (bulkAudienceIds?.length) return;
    const q = quickSearch.trim();
    const browsing = !q && filters.length === 0;
    if (!browsing && browseSkip !== 0) {
      setBrowseSkip(0);
      return;
    }
    const delay = q ? 350 : 0;
    const timer = setTimeout(() => { void loadMembers(); }, delay);
    return () => clearTimeout(timer);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quickSearch, token, filters, bulkAudienceIds, browseSkip]);

  useEffect(() => {
    if (!token || !bulkAudienceIds?.length) return;
    memberLoadAbort.current?.abort();
    const seq = ++memberLoadSeq.current;
    const ids = bulkAudienceIds;
    let cancelled = false;
    setMembers([]);
    setLoading(true);
    setListError(null);
    void (async () => {
      try {
        const collected: Member[] = [];
        for (let i = 0; i < ids.length; i += 2000) {
          const { members: rows } = await api<{ members: Member[] }>("/api/admin/members/by-ids", {
            method: "POST",
            token,
            body: JSON.stringify({ ids: ids.slice(i, i + 2000) }),
          });
          if (cancelled || seq !== memberLoadSeq.current) return;
          collected.push(...(rows || []));
        }
        if (cancelled || seq !== memberLoadSeq.current) return;
        const byId = new Map(
          collected.map((m) => [
            m._id,
            {
              ...m,
              legacyProfile: hydrateLegacyProfile({ ...(m.legacyProfile || {}) } as Record<string, unknown>),
            },
          ])
        );
        const nextRows = ids.flatMap((id) => {
          const row = byId.get(id);
          return row ? [row] : [];
        });
        setMembers(nextRows);
        setTotalMemberCount(nextRows.length);
        setIndex(0);
      } catch (e) {
        if (cancelled || seq !== memberLoadSeq.current) return;
        setListError(e instanceof Error ? e.message : "Could not load the mailing list");
      } finally {
        if (!cancelled && seq === memberLoadSeq.current) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, bulkAudienceIds]);

  useEffect(() => {
    missingMemberFetchAttempt.current = null;
  }, [memberParam]);

  const filterFields = useMemo(
    () => buildFilterFields(oilCompanies),
    [oilCompanies]
  );

  const filteredMembers = useMemo(() => {
    const q = quickSearch.trim().toLowerCase();
    return members.filter((m) => {
      if (filters.length > 0) {
        const allFiltersMatch = filters.every((f) => {
          const def = filterFields.find((x) => x.key === f.field);
          return evaluateFilter(m as unknown as Record<string, unknown>, f, def);
        });
        if (!allFiltersMatch) return false;
      }
      if (q) {
        if (!memberRecordMatchesQuery(m, q)) return false;
      }
      return true;
    });
  }, [members, filters, filterFields, quickSearch]);

  /** Select member from `?member=` or load that record if it is outside the current result set. */
  useEffect(() => {
    if (!token || !memberParam) return;
    // Check filteredMembers and members even while loading — only block the
    // individual API fetch below, which would race with the bulk loadMembers.
    const filteredIdx = filteredMembers.findIndex((m) => m._id === memberParam);
    if (filteredIdx >= 0) {
      setIndex(filteredIdx);
      missingMemberFetchAttempt.current = null;
      return;
    }
    if (members.some((m) => m._id === memberParam)) {
      // Wait until the filtered list has actually loaded. Clearing now would
      // cancel that request and leave the previous 200-record page in place.
      if (loading) return;
      // The record exists but is filtered out — clear filters to reveal it, and
      // suppress the index-reset that the filter change triggers so reconciliation
      // (which re-runs and lands on this member) isn't clobbered back to 0.
      suppressIndexResetRef.current = true;
      applyFilters([]);
      applyQuickSearch("");
      missingMemberFetchAttempt.current = null;
      return;
    }
    // Don't start an individual fetch while the bulk load is in flight — the
    // member will likely arrive in that batch.
    if (loading) return;
    if (missingMemberFetchAttempt.current === memberParam) return;
    missingMemberFetchAttempt.current = memberParam;
    let cancelled = false;
    api<{ member: Member }>(`/api/admin/members/${memberParam}`, { token })
      .then((r) => {
        if (cancelled || !r?.member) return;
        missingMemberFetchAttempt.current = null;
        setMembers((prev) => {
          if (prev.some((m) => m._id === r.member._id)) return prev;
          return [{
            ...r.member,
            legacyProfile: hydrateLegacyProfile({ ...(r.member.legacyProfile || {}) }),
          }, ...prev];
        });
        setIndex(0);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, memberParam, loading, members, filteredMembers]);

  useEffect(() => {
    try {
      const raw = localStorage.getItem("workbench.backupHistory");
      const parsed = raw ? (JSON.parse(raw) as BackupHistoryEntry[]) : [];
      setBackupHistory(Array.isArray(parsed) ? parsed : []);
    } catch {
      setBackupHistory([]);
    }
  }, []);

  const current = filteredMembers[index] || null;

  // Lazy-load delivery rows when the modal opens (member list is slim and omits them).
  useEffect(() => {
    if (!deliveryHistoryOpen || !current || !token) return;
    setLazyDeliveryRows(null);
    api<{ rows: DeliveryHistoryRow[] }>(`/api/admin/deliveries/members/${current._id}`, { token })
      .then((r) => setLazyDeliveryRows(r.rows || []))
      .catch(() => setLazyDeliveryRows([]));
  }, [deliveryHistoryOpen, current?._id]);

  // Reset lazy rows when the member changes so a stale member's rows don't flash.
  useEffect(() => {
    setLazyDeliveryRows(null);
  }, [current?._id]);

  useEffect(() => {
    if (!token || !current) {
      setSameNameRecords([]);
      setBilling([]);
      setCommunications([]);
      setReferral(null);
      setEmailMergeData(null);
      formAppliesToMemberIdRef.current = null;
      baselineSerializedRef.current = "";
      return;
    }
    const lp = hydrateLegacyProfile({ ...(current.legacyProfile || {}) } as Record<string, unknown>);
    if (typeof lp.workbenchMemberStatus !== "string" || !lp.workbenchMemberStatus) {
      lp.workbenchMemberStatus = defaultWorkbenchMemberStatus({ ...current, legacyProfile: lp });
    }
    const storedDeliveryHistory = lp.deliveryHistory === true;
    const storedDeliveryRows = Array.isArray(lp.deliveryHistoryRows) ? lp.deliveryHistoryRows.length : 0;
    const hasDeliveryRows = Boolean(current.deliveryHistoryHasRows) || storedDeliveryRows >= 1;
    if (hasDeliveryRows) lp.deliveryHistory = true;
    if (typeof lp.phone2 === "string" && lp.phone2) lp.phone2 = formatPhoneValue(lp.phone2);
    if (typeof lp.phone3 === "string" && lp.phone3) lp.phone3 = formatPhoneValue(lp.phone3);
    const nextForm: WorkbenchFormState = {
      firstName: current.firstName || "",
      lastName: current.lastName || "",
      email: isBlankContactEmail(current.email) ? "" : current.email || "",
      phone: formatPhoneValue(current.phone || ""),
      addressLine1: current.addressLine1 || "",
      addressLine2: current.addressLine2 || "",
      city: current.city || "",
      state: current.state || "",
      postalCode: current.postalCode || "",
      notes: current.notes || "",
      oilCompanyId: current.oilCompanyId?._id || "",
      legacyProfile: lp,
    };
    formAppliesToMemberIdRef.current = current._id;
    baselineSerializedRef.current = serializeWorkbenchForm(nextForm);
    formRef.current = nextForm;
    setForm(nextForm);
    setSaveTick((t) => t + 1);
    if (hasDeliveryRows && !storedDeliveryHistory) {
      const memberId = current._id;
      setMembers((prev) =>
        prev.map((m) =>
          m._id === memberId
            ? {
                ...m,
                deliveryHistoryHasRows: true,
                legacyProfile: { ...(m.legacyProfile || {}), deliveryHistory: true },
              }
            : m
        )
      );
      void api(`/api/admin/members/${memberId}`, {
        method: "PATCH",
        token,
        body: JSON.stringify({ legacyProfile: { deliveryHistory: true } }),
      }).catch(() => {
        /* The box stays checked for this visit even if the save does not land. */
      });
    }
    if (pendingAddressFocusRef.current) {
      pendingAddressFocusRef.current = false;
      window.setTimeout(() => address1Ref.current?.focus(), 80);
    }
    const billingMemberId = current._id;
    api<{ member?: Member; billing: BillingEvent[]; communications: Comm[]; referral: Referral | null; referralsMade?: ReferralMade[]; merge?: Record<string, unknown> }>(
      `/api/admin/members/${billingMemberId}`,
      { token }
    ).then((r) => {
      setBilling(r.billing || []);
      setCommunications(r.communications || []);
      setReferral(r.referral || null);
      setReferralsMade(r.referralsMade || []);
      setReferrerEditing(false);
      setReferrerQuery("");
      setReferrerError("");
      if (r.member) {
        setMembers((prev) =>
          prev.map((m) =>
            m._id === r.member!._id
              ? {
                  ...m,
                  notes: r.member!.notes ?? m.notes,
                  notesHistory: r.member!.notesHistory ?? m.notesHistory,
                  referralWaiveCredits: r.member!.referralWaiveCredits ?? m.referralWaiveCredits,
                  nextAnnualBillingDate: r.member!.nextAnnualBillingDate ?? m.nextAnnualBillingDate,
                  lifetimeAnnualFeeWaived: r.member!.lifetimeAnnualFeeWaived ?? m.lifetimeAnnualFeeWaived,
                  primaryMemberId: r.member!.primaryMemberId ?? m.primaryMemberId,
                }
              : m
          )
        );
      }
    });
    api<{ merge: Record<string, unknown> }>(`/api/admin/members/${current._id}/email-merge-data`, { token })
      .then((r) => setEmailMergeData(r.merge || null))
      .catch(() => setEmailMergeData(null));
    api<{ properties: PropertyGroupItem[] }>(`/api/admin/members/${current._id}/property-group`, { token })
      .then((r) => setPropertyGroup(r.properties || []))
      .catch(() => setPropertyGroup([]));
    api<{ records: SameNameRecord[] }>(`/api/admin/members/${current._id}/same-name-addresses`, { token })
      .then((r) => setSameNameRecords(r.records || []))
      .catch(() => setSameNameRecords([]));
  }, [current?._id, token]);

  const stats = useMemo(() => {
    const active = members.filter((m) => m.status === "active").length;
    const inactive = members.filter((m) => m.status !== "active").length;
    return { active, inactive, total: members.length };
  }, [members]);

  useEffect(() => {
    if (!token) return;
    setMailTemplatesLoading(true);
    api<{ templates: EmailTemplateInfo[] }>("/api/admin/email-templates", { token })
      .then((res) => {
        const byKey = res.templates.reduce(
          (acc, t) => {
            acc[t.key] = t;
            return acc;
          },
          {} as Record<string, EmailTemplateInfo>
        );
        setEmailTemplates(byKey);
        const keys = orderedTemplateKeys(byKey);
        if (keys.length && !byKey[mailTemplateKey]) {
          setMailTemplateKey(keys[0]);
        }
      })
      .catch(() => setEmailTemplates(null))
      .finally(() => setMailTemplatesLoading(false));
  }, [token]);

  useEffect(() => {
    const tpl = emailTemplates?.[mailTemplateKey];
    if (!tpl) return;
    setMailSubject(tpl.subject);
    setMailHtml(tpl.html);
    setMailText(tpl.text);
  }, [mailTemplateKey, emailTemplates]);

  useEffect(() => {
    if (!storedAudience.ids?.length || !storedAudience.meta) return;
    setActionMessage(
      `Loaded ${storedAudience.ids.length.toLocaleString()} members from ${storedAudience.meta.label}. Pick a template, edit the message if you need to, then send.`
    );
  }, [storedAudience]);

  useEffect(() => {
    setMailToEmail(isBlankContactEmail(current?.email) ? "" : current?.email || "");
  }, [current?.email]);

  useEffect(() => {
    if (!current) {
      setDeliveryHistoryOpen(false);
    }
  }, [current?._id]);

  const worksheetMembers = useMemo(() => {
    const sortCol = WORKSHEET_COLUMNS.find((c) => c.key === worksheetSort.key);
    const out = [...filteredMembers];
    if (sortCol) {
      out.sort((a, b) => {
        const av = sortCol.get(a).toLowerCase();
        const bv = sortCol.get(b).toLowerCase();
        const cmp = av.localeCompare(bv, undefined, { numeric: true, sensitivity: "base" });
        return worksheetSort.dir === "asc" ? cmp : -cmp;
      });
    }
    return out;
  }, [filteredMembers, worksheetSort]);

  const worksheetPageSize = 50;
  const worksheetTotalPages = Math.max(1, Math.ceil(worksheetMembers.length / worksheetPageSize));
  const worksheetPageRows = useMemo(() => {
    const safePage = Math.min(Math.max(1, worksheetPage), worksheetTotalPages);
    const start = (safePage - 1) * worksheetPageSize;
    return worksheetMembers.slice(start, start + worksheetPageSize);
  }, [worksheetMembers, worksheetPage, worksheetTotalPages]);

  useEffect(() => {
    setWorksheetPage(1);
  }, [filters, quickSearch, worksheetSort]);

  useEffect(() => {
    if (suppressIndexResetRef.current) {
      suppressIndexResetRef.current = false;
      return;
    }
    // Deep-links (?member= from Callbacks, search results, etc.) own the
    // selected index. Resetting to 0 here was landing staff on the wrong record.
    if (memberParam) return;
    setIndex(0);
  }, [filters, quickSearch, memberParam]);

  useEffect(() => {
    if (filteredMembers.length > 0 && index >= filteredMembers.length) {
      setIndex(filteredMembers.length - 1);
    }
  }, [filteredMembers.length, index]);

  useEffect(() => {
    setWorksheetPage((p) => Math.min(p, worksheetTotalPages));
  }, [worksheetTotalPages]);

  function toggleWorksheetSort(key: string) {
    setWorksheetSort((prev) => (prev.key === key ? { key, dir: prev.dir === "asc" ? "desc" : "asc" } : { key, dir: "asc" }));
  }

  function oilCoDisplayCode(oc: OilCompany) {
    const n = oc.name.trim();
    if (n.length <= 5) return n.toUpperCase();
    return n
      .split(/\s+/)
      .map((w) => w[0])
      .join("")
      .toUpperCase()
      .slice(0, 5);
  }

  const browsingWindow = !quickSearch.trim() && filters.length === 0 && !bulkAudienceIds?.length;
  const recordCount = `${filteredMembers.length
    ? (browsingWindow ? browseSkip : 0) + Math.min(index + 1, filteredMembers.length)
    : 0}`;

  const selectedOilCompanyRecord = useMemo(
    () => oilCompanies.find((oc) => oc._id === form.oilCompanyId) || null,
    [oilCompanies, form.oilCompanyId]
  );
  const selectedOilCompanyName = selectedOilCompanyRecord?.name || current?.oilCompanyId?.name || "";

  /** Full oil-company catalog for workbench code dropdowns (sorted for scanning). */
  const workbenchOilCompanyRows = useMemo(
    () =>
      [...oilCompanies]
        .map((oc) => ({ oc, code: oilCoCode(oc.notes).trim() }))
        .sort((a, b) => {
          const ak = (a.code || a.oc.name).toLowerCase();
          const bk = (b.code || b.oc.name).toLowerCase();
          const c = ak.localeCompare(bk, undefined, { sensitivity: "base", numeric: true });
          return c !== 0 ? c : a.oc.name.localeCompare(b.oc.name, undefined, { sensitivity: "base" });
        }),
    [oilCompanies]
  );

  /** Oil Co Code follows the linked company, or the Approach code (Ives → Ives Brothers) when the link was never saved. */
  const oilCoSelectCompanyId = useMemo(() => {
    if (form.oilCompanyId && workbenchOilCompanyRows.some(({ oc }) => oc._id === form.oilCompanyId)) {
      return form.oilCompanyId;
    }
    const lp = form.legacyProfile || {};
    const raw = String(lp.oilCoCode || lp.oilCoRaw || "").trim().toLowerCase();
    const named = oilCompanyNameForCode(String(lp.oilCompanyName || lp.oilCoRaw || "")).trim().toLowerCase();
    if (!raw && !named) return "";
    for (const { oc, code } of workbenchOilCompanyRows) {
      if (raw && code.toLowerCase() === raw) return oc._id;
    }
    for (const { oc } of workbenchOilCompanyRows) {
      if (named && oc.name.trim().toLowerCase() === named) return oc._id;
    }
    return "";
  }, [form.oilCompanyId, form.legacyProfile, workbenchOilCompanyRows]);

  /** Prop co dropdown value is oil company id; legacy still stores short code + company name. */
  const propCoSelectCompanyId = useMemo(() => {
    const lp = form.legacyProfile || {};
    const pc = String(lp.propCoCode ?? "").trim();
    const pname = String(lp.propaneCompanyName ?? "").trim().toLowerCase();
    if (!pc && !pname) return "";
    for (const { oc, code } of workbenchOilCompanyRows) {
      if (code && code === pc) return oc._id;
    }
    for (const { oc } of workbenchOilCompanyRows) {
      if (pname && oc.name.trim().toLowerCase() === pname) return oc._id;
    }
    return "";
  }, [form.legacyProfile, workbenchOilCompanyRows]);

  const propCoLegacyUnmatched = useMemo(() => {
    const pc = String(form.legacyProfile?.propCoCode ?? "").trim();
    return Boolean(pc) && !propCoSelectCompanyId;
  }, [form.legacyProfile, propCoSelectCompanyId]);

  const deliveryModalMember = useMemo(
    () => ({
      memberNumber: current?.memberNumber || String(form.legacyProfile.legacyId || ""),
      newMemberDt: String(form.legacyProfile.newMemberDt || ""),
      firstName: form.firstName,
      lastName: form.lastName,
      oilCoCode: oilCoCode(selectedOilCompanyRecord?.notes) || String(form.legacyProfile.oilCoCode || form.legacyProfile.oilCoRaw || ""),
      oilCompanyName:
        selectedOilCompanyName ||
        oilCompanyNameForCode(String(form.legacyProfile.oilCompanyName || form.legacyProfile.oilCoRaw || "")),
      oilId: String(form.legacyProfile.oilId || ""),
      oilStatus: String(form.legacyProfile.oilWorkbenchStatus || form.legacyProfile.workbenchMemberStatus || "UNKNOWN"),
      propCoCode: String(form.legacyProfile.propCoCode || form.legacyProfile.propaneCoRaw || ""),
      propaneCompanyName: oilCompanyNameForCode(
        String(form.legacyProfile.propaneCompanyName || form.legacyProfile.propaneCoRaw || form.legacyProfile.propCoCode || "")
      ),
      propaneId: String(form.legacyProfile.propaneId || ""),
      propaneStatus: String(form.legacyProfile.propaneStatus || "UNKNOWN"),
      deliveryHistory: Boolean(form.legacyProfile.deliveryHistory),
      delinquent: Boolean(form.legacyProfile.delinquent),
      notPaidCurrentYr: Boolean(form.legacyProfile.notPaidCurrentYr),
      nrdOil: Boolean(form.legacyProfile.nrdOil),
      nrdProp: Boolean(form.legacyProfile.nrdProp),
    }),
    [current?.memberNumber, form, selectedOilCompanyRecord?.notes, selectedOilCompanyName]
  );

  const formIsDirty = useMemo(
    () =>
      Boolean(current) &&
      formAppliesToMemberIdRef.current === current?._id &&
      Boolean(baselineSerializedRef.current) &&
      serializeWorkbenchForm(form) !== baselineSerializedRef.current,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [form, current?._id, saveTick]
  );

  const visibleNotesHistory = useMemo(() => {
    const history = current?.notesHistory || [];
    const legacyKey = (current?.notes || "")
      .toLowerCase()
      .replace(/^\[[^\]]+\]\s*/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!legacyKey) return history;
    return history.filter((n) => {
      const key = (n.text || "")
        .toLowerCase()
        .replace(/^\[[^\]]+\]\s*/, "")
        .replace(/\s+/g, " ")
        .trim();
      return key !== legacyKey;
    });
  }, [current?.notes, current?.notesHistory]);

  const downloadText = (filename: string, content: string, mime = "text/plain;charset=utf-8") => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const downloadCsv = (filename: string, headers: string[], rows: Array<Array<unknown>>) => {
    const body = [headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\n");
    downloadText(filename, body, "text/csv;charset=utf-8");
  };

  const openPrintPreview = (
    title: string,
    body: string,
    triggerPrint = false,
    blackAndWhite = false,
    kind: "email" | "letter" | "document" = "document"
  ) => {
    const w = window.open("", "_blank", "width=960,height=720");
    if (!w) {
      setActionMessage("Popup blocked. Please allow popups for print preview.");
      return;
    }
    const html = previewPopupDocument(title, body, kind, blackAndWhite);
    try {
      w.document.open();
      w.document.write(html);
      w.document.close();
    } catch {
      w.location.href = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
    }
    if (triggerPrint) {
      w.focus();
      w.print();
    }
  };

  const brandedShell = (title: string, content: string, options?: { brandTitle?: string; brandSubtitle?: string }) => `
    <div style="max-width:900px;margin:0 auto">
      <header style="border-bottom:2px solid #c2410c;padding-bottom:10px;margin-bottom:18px">
        <div style="font-size:22px;font-weight:700;color:#1f2937">${escHtml(options?.brandTitle || "Oil Co-op Administrative Office")}</div>
        <div style="font-size:12px;color:#6b7280;margin-top:4px">${escHtml(options?.brandSubtitle || "Member Services Workbench")}</div>
      </header>
      <h1 style="margin:0 0 12px;font-size:20px;color:#111827">${escHtml(title)}</h1>
      ${content}
      <footer style="margin-top:22px;padding-top:10px;border-top:1px solid #e5e7eb;font-size:11px;color:#6b7280">
        Generated ${new Date().toLocaleString()}
      </footer>
    </div>
  `;

  const previewLetterHtml = (
    bodyText: string,
    recipient: { firstName?: string; lastName?: string; address?: string; cityStateZip?: string }
  ) =>
    wrapLetterPreview(
      plainTextToEmailMiddle(bodyText),
      letterContextFromMember(recipient)
    );

  const nav = (kind: "first" | "prev" | "next" | "last") => {
    if (!filteredMembers.length && kind !== "first" && kind !== "last") return;
    // A ?member= link would pull that record back to the front after the page loads.
    const dropMemberDeepLink = () => {
      setSearchParams((prev) => {
        if (!prev.get("member")) return prev;
        suppressIndexResetRef.current = true;
        const np = new URLSearchParams(prev);
        np.delete("member");
        return np;
      }, { replace: true });
    };
    const browsing = !quickSearch.trim() && filters.length === 0 && !bulkAudienceIds?.length;
    const total = totalMemberCount ?? filteredMembers.length;
    if (kind === "first") {
      dropMemberDeepLink();
      if (browsing && browseSkip > 0) {
        selectAfterLoadRef.current = "first";
        setBrowseSkip(0);
        return;
      }
      setIndex(0);
      return;
    }
    if (kind === "last") {
      dropMemberDeepLink();
      if (browsing && total > filteredMembers.length) {
        const skip = Math.max(0, total - 200);
        if (skip !== browseSkip) {
          selectAfterLoadRef.current = "last";
          setBrowseSkip(skip);
          return;
        }
      }
      setIndex(Math.max(0, filteredMembers.length - 1));
      return;
    }
    if (kind === "prev") setIndex((i) => Math.max(0, i - 1));
    if (kind === "next") setIndex((i) => Math.min(filteredMembers.length - 1, i + 1));
  };

  const flashSaveToast = useCallback((message: string, ok: boolean, ms = 3800) => {
    if (saveToastTimerRef.current) clearTimeout(saveToastTimerRef.current);
    setSaveToast({ message, ok });
    saveToastTimerRef.current = setTimeout(() => {
      setSaveToast(null);
      saveToastTimerRef.current = null;
    }, ms);
  }, []);

  const persistWorkbench = useCallback(
    async (f: WorkbenchFormState, memberId: string) => {
      if (!token) return false;
      if (saveInFlightRef.current) return false;
      const body = buildWorkbenchPatchBody(f);
      saveInFlightRef.current = true;
      setIsSaving(true);
      try {
        const { member: raw } = await api<{ member: Record<string, unknown> }>(`/api/admin/members/${memberId}`, {
          method: "PATCH",
          token,
          body: JSON.stringify(body),
        });
        setMembers((prev) =>
          prev.map((m) => (m._id === memberId ? memberFromApiPatch(m, raw, oilCompanies) : m))
        );
        setPropertyGroup((prev) =>
          prev.map((p) =>
            p._id === memberId
              ? {
                  ...p,
                  addressLine1: f.addressLine1,
                  city: f.city,
                  state: f.state,
                  postalCode: f.postalCode,
                }
              : p
          )
        );
        baselineSerializedRef.current = serializeWorkbenchForm({
          ...f,
          legacyProfile: sortLegacyProfileKeys(body.legacyProfile as Record<string, unknown>),
        });
        setSaveTick((t) => t + 1);
        return true;
      } catch {
        return false;
      } finally {
        saveInFlightRef.current = false;
        setIsSaving(false);
      }
    },
    [token, oilCompanies]
  );

  const saveCurrent = async () => {
    if (!token || !current) return;
    const ok = await persistWorkbench(form, current._id);
    if (ok) flashSaveToast(savedToastMessage(form, Boolean(current.primaryMemberId)), true, 5000);
    else flashSaveToast("Save failed", false);
  };

  /**
   * Replace the delivery rows in the in-memory form after a CRUD op against
   * /api/admin/deliveries. Re-baseline so the unrelated workbench Save button
   * doesn't think the form is dirty just because rows changed on the server.
   */
  const applyDeliveryRows = useCallback((rows: DeliveryHistoryRow[]) => {
    setLazyDeliveryRows(rows);
    setForm((prev) => {
      const lp = { ...(prev.legacyProfile || {}) } as Record<string, unknown>;
      lp.deliveryHistoryRows = rows;
      if (rows.length >= 1) lp.deliveryHistory = true;
      const next = { ...prev, legacyProfile: lp };
      const memberId = formAppliesToMemberIdRef.current;
      if (rows.length >= 1 && memberId) {
        setMembers((list) =>
          list.map((m) =>
            m._id === memberId
              ? {
                  ...m,
                  deliveryHistoryHasRows: true,
                  legacyProfile: { ...(m.legacyProfile || {}), deliveryHistory: true },
                }
              : m
          )
        );
      }
      formRef.current = next;
      baselineSerializedRef.current = serializeWorkbenchForm(next);
      return next;
    });
    setSaveTick((t) => t + 1);
  }, []);

  useEffect(() => {
    if (!token || !current) return;
    if (formAppliesToMemberIdRef.current !== current._id) return;
    if (!baselineSerializedRef.current) return;
    if (serializeWorkbenchForm(formRef.current) === baselineSerializedRef.current) return;
    const memberId = current._id;
    const t = window.setTimeout(() => {
      void (async () => {
        if (formAppliesToMemberIdRef.current !== memberId) return;
        const f = formRef.current;
        if (serializeWorkbenchForm(f) === baselineSerializedRef.current) return;
        if (saveInFlightRef.current) return;
        const ok = await persistWorkbench(f, memberId);
        if (ok) flashSaveToast(savedToastMessage(f, Boolean(current.primaryMemberId)), true, 5000);
        else flashSaveToast("Save failed", false);
      })();
    }, WORKBENCH_AUTOSAVE_MS);
    return () => clearTimeout(t);
  }, [form, current?._id, token, persistWorkbench, flashSaveToast]);

  const setLegacy = (key: string, value: string | boolean) =>
    setForm((f) => {
      const nextLegacy = { ...f.legacyProfile, [key]: value } as Record<string, unknown>;
      if (key === "newMemberDt") {
        nextLegacy.oilStartDate = String(value ?? "");
      }
      if (key === "oilWorkbenchStatus" && value === "NO OIL") {
        nextLegacy.oilStartDate = "";
      }
      if (value === true && (key === "standardMembership" || key === "seniorMember" || key === "lowVolume")) {
        nextLegacy.standardMembership = key === "standardMembership";
        nextLegacy.seniorMember = key === "seniorMember";
        nextLegacy.lowVolume = key === "lowVolume";
        nextLegacy.membershipPlan =
          key === "seniorMember" ? "senior" : key === "lowVolume" ? "lowVolume" : "standard";
      }
      return { ...f, legacyProfile: nextLegacy };
    });

  // New Member Date follows the earliest delivery. Opening the history, or
  // adding and removing a row, writes that day back onto the member.
  useEffect(() => {
    if (!deliveryHistoryOpen || !current || !lazyDeliveryRows?.length) return;
    if (formAppliesToMemberIdRef.current !== current._id) return;
    const first = earliestDeliveryDay(lazyDeliveryRows);
    if (!first) return;
    const stored = String(formRef.current.legacyProfile.newMemberDt || "").slice(0, 10);
    if (stored === first) return;
    setLegacy("newMemberDt", first);
  }, [deliveryHistoryOpen, lazyDeliveryRows, current?._id]);

  // Toggling Call Back persists immediately rather than waiting for the
  // debounced autosave — otherwise navigating to the Callbacks page or
  // refreshing before the timer fires drops the change.
  const toggleCallBack = (checked: boolean) => {
    const next = {
      ...formRef.current,
      legacyProfile: { ...formRef.current.legacyProfile, callBack: checked },
    };
    setForm(next);
    if (current) {
      void persistWorkbench(next, current._id).then((ok) =>
        flashSaveToast(ok ? "Saved" : "Save failed", ok)
      );
    }
  };

  const legacyValue = (key: string) => String(form.legacyProfile[key] ?? "");

  const legacyBool = (key: string) => Boolean(form.legacyProfile[key]);
  const mailInvoiceOn = mailInvoiceIsOn(form.email, form.legacyProfile);
  const membershipCheckboxStyle = (checked: boolean) => ({
    appearance: "none" as const,
    WebkitAppearance: "none" as const,
    width: "12px",
    height: "12px",
    margin: 0,
    border: "1px solid #94a3b8",
    borderRadius: "3px",
    background: checked ? "var(--wb-accent)" : "transparent",
    boxShadow: checked ? "inset 0 0 0 2px #ffffff" : "none",
    cursor: "pointer",
  });

  // Changing the plan or lifetime flag changes what the member is billed, so ask first.
  const requestMembershipChange = (key: MembershipFlagKey, checked: boolean) => {
    const name = `${form.firstName || current?.firstName || ""} ${form.lastName || current?.lastName || ""}`.trim() || "this member";
    const currentPlan = MEMBERSHIP_PLAN_META[resolveMembershipPlan({ membershipPlan: current?.membershipPlan, legacyProfile: form.legacyProfile })];
    const nextRenewal = current?.nextAnnualBillingDate
      ? new Date(current.nextAnnualBillingDate).toLocaleDateString(undefined, { timeZone: "UTC" })
      : "their next June 1 renewal";
    let title = "";
    let message = "";
    if (key === "waiveFeeLifetime") {
      title = checked ? "Make lifetime member?" : "Remove lifetime membership?";
      message = checked
        ? `${name} will no longer be charged annual dues. Each year's renewal is recorded as a $0 line.`
        : `${name} will be billed ${formatUsdFromCents(currentPlan.annualCents)} (${currentPlan.label}) starting at their next renewal on ${nextRenewal}.`;
    } else {
      const plan = MEMBERSHIP_PLAN_META[key === "seniorMember" ? "senior" : key === "lowVolume" ? "lowVolume" : "standard"];
      if (checked) {
        title = `Switch to ${plan.label}?`;
        message = isLifetime
          ? `${name} moves from ${currentPlan.label} to ${plan.label}. They are a lifetime member, so they still won't be charged.`
          : `${name} moves from ${currentPlan.label} (${formatUsdFromCents(currentPlan.annualCents)}/yr) to ${plan.label} (${formatUsdFromCents(plan.annualCents)}/yr). Their renewal on ${nextRenewal} will be billed ${formatUsdFromCents(plan.annualCents)}.`;
      } else {
        title = `Uncheck ${plan.label}?`;
        message = `With no plan checked, ${name} is billed at the Standard rate (${formatUsdFromCents(MEMBERSHIP_PLAN_META.standard.annualCents)}/yr). To change plans, check the new plan instead.`;
      }
    }
    setPendingMembershipChange({ key, checked, title, message });
  };

  const confirmMembershipChange = () => {
    if (!pendingMembershipChange) return;
    setLegacy(pendingMembershipChange.key, pendingMembershipChange.checked);
    setPendingMembershipChange(null);
  };

  useEffect(() => {
    if (!pendingMembershipChange) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPendingMembershipChange(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pendingMembershipChange]);

  const isSenior = legacyBool("seniorMember");
  const isLifetime = legacyBool("waiveFeeLifetime") || Boolean(current?.lifetimeAnnualFeeWaived) || Boolean(current?.primaryMemberId);
  const duesYear = duesCollectionYear();
  const notPaidCurrentYear = legacyBool("notPaidCurrentYr");
  const setNotPaidManually = (checked: boolean) => {
    setForm((f) => ({
      ...f,
      legacyProfile: { ...f.legacyProfile, notPaidCurrentYr: checked, notPaidCurrentYrManual: true },
    }));
  };
  const isWaived = legacyBool("waiveFeeSenior") || String(legacyValue("registrationPaymentStatus")).toLowerCase() === "waived";
  const isLowVolume = legacyBool("lowVolume");
  const currentPropertyNumber = propertyGroup.findIndex((p) => p._id === current?._id) + 1;

  const addMember = async (prospect: boolean) => {
    if (!token) return;
    const stamp = Date.now().toString().slice(-5);
    await api("/api/admin/members", {
      method: "POST",
      token,
      body: JSON.stringify({
        firstName: prospect ? "Prospective" : "New",
        lastName: stamp,
        notes: prospect ? "Created from workbench" : "Created from workbench",
        status: "active",
      }),
    });
    await loadMembers();
    setIndex(0);
  };

  /**
   * Additional property under this membership: free/lifetime, linked to the primary
   * paid record — one annual renewal on the primary even with multiple properties.
   */
  // Open the Add Property form (owner shown read-only + a fresh address).
  const openSameNameFinder = async () => {
    if (!token) return;
    setSameNameFinderOpen(true);
    setSameNameFinderLoading(true);
    setSameNameFinderError("");
    try {
      const res = await api<{ groups: Array<{ name: string; records: SameNameRecord[] }> }>(
        "/api/admin/members/same-name-addresses",
        { token }
      );
      setSameNameGroups(res.groups || []);
    } catch (e) {
      setSameNameGroups([]);
      setSameNameFinderError(e instanceof Error ? e.message : "Could not load matching accounts");
    } finally {
      setSameNameFinderLoading(false);
    }
  };

  const openAddProperty = (opts?: { grabber?: boolean }) => {
    if (!current) return;
    setNewPropAddress(emptyPropAddress);
    setAdoptPropertyQuery("");
    setAdoptMatches([]);
    setAdoptPropertyError("");
    setGrabberFocus(Boolean(opts?.grabber));
    setActionMessage("");
    setShowAddProperty(true);
  };

  /**
   * The membership owner whose contact details a new property carries over.
   * For a linked property that's the primary record (which holds the email);
   * for a primary record it's the record itself.
   */
  const addPropertyOwner = useMemo(() => {
    if (!current) return null;
    const owner = current.primaryMemberId ? members.find((m) => m._id === current.primaryMemberId) : current;
    return owner ?? current;
  }, [current, members]);

  const submitAddProperty = async (address: typeof emptyPropAddress) => {
    if (!token || !current) return;
    setAddingProperty(true);
    setActionMessage("");
    try {
      const res = await api<{ member: Member }>(`/api/admin/members/${current._id}/properties`, {
        method: "POST",
        token,
        body: JSON.stringify(address),
      });
      const created = res.member;
      const id = created?._id ? String(created._id) : "";
      if (created && id) {
        const row: Member = {
          ...created,
          _id: id,
          primaryMemberId: created.primaryMemberId ? String(created.primaryMemberId) : current.primaryMemberId || current._id,
          oilCompanyId: null,
        };
        setMembers((prev) => (prev.some((m) => m._id === id) ? prev : [row, ...prev]));
        setPropertyGroup((prev) =>
          prev.some((p) => p._id === id)
            ? prev
            : [
                ...prev,
                {
                  _id: id,
                  memberNumber: row.memberNumber || "",
                  firstName: row.firstName,
                  lastName: row.lastName,
                  addressLine1: address.addressLine1 || "",
                  city: address.city || "",
                  state: address.state || "",
                  postalCode: address.postalCode || "",
                  isPrimary: false,
                  lifetime: true,
                  paymentNotes: "",
                },
              ]
        );
        // Only jump the cursor to the address field when none was entered up front.
        pendingAddressFocusRef.current = !address.addressLine1.trim();
        selectMemberById(id);
      }
      setShowAddProperty(false);
      const hadAddress = Boolean(address.addressLine1.trim());
      setActionMessage(
        hadAddress ? "New property added." : "New property opened — enter the street address below, then save."
      );
      flashSaveToast(
        hadAddress ? "New property added" : "New property added — enter the address, then save",
        true,
        5000
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Could not add property";
      setActionMessage(msg);
      flashSaveToast(msg, false);
    } finally {
      setAddingProperty(false);
    }
  };

  const unlinkProperty = async () => {
    if (!token || !current?.primaryMemberId) return;
    if (
      !confirm(
        "Unlink this property? It becomes its own membership again: it comes off lifetime and will be billed its own annual dues."
      )
    ) {
      return;
    }
    try {
      const res = await api<{ member: Member }>(`/api/admin/members/${current._id}/unlink-property`, {
        method: "POST",
        token,
      });
      const id = current._id;
      setMembers((prev) =>
        prev.map((m) =>
          m._id === id
            ? {
                ...m,
                primaryMemberId: null,
                lifetimeAnnualFeeWaived: false,
                legacyProfile: hydrateLegacyProfile({ ...(res.member?.legacyProfile || {}) } as Record<string, unknown>),
              }
            : m
        )
      );
      setPropertyGroup([]);
      setActionMessage("Property unlinked — it is now its own membership.");
    } catch (e) {
      setActionMessage(e instanceof Error ? e.message : "Could not unlink property.");
    }
  };

  const adoptExistingProperty = async (existing: Member) => {
    if (!token || !current) return;
    const label = `${existing.firstName} ${existing.lastName}`.trim() || existing.memberNumber || "this record";
    const addr = [existing.addressLine1, existing.city, existing.state].filter(Boolean).join(", ");
    if (!confirm(`Grabber: link ${label}${addr ? ` (${addr})` : ""} as an additional free property under this membership?`)) {
      return;
    }
    setAdoptingProperty(true);
    setAdoptPropertyError("");
    try {
      const res = await api<{ member: Member }>(`/api/admin/members/${current._id}/adopt-property`, {
        method: "POST",
        token,
        body: JSON.stringify({ existingMemberId: existing._id }),
      });
      const adopted = res.member;
      const id = adopted?._id ? String(adopted._id) : "";
      if (adopted && id) {
        const linkedPrimaryId = current.primaryMemberId || current._id;
        const row: Member = {
          ...adopted,
          _id: id,
          primaryMemberId: linkedPrimaryId,
          lifetimeAnnualFeeWaived: true,
          legacyProfile: hydrateLegacyProfile({ ...(adopted.legacyProfile || {}) } as Record<string, unknown>),
        };
        setMembers((prev) => {
          if (prev.some((m) => m._id === id)) {
            return prev.map((m) => (m._id === id ? { ...m, ...row } : m));
          }
          return [row, ...prev];
        });
        setPropertyGroup((prev) =>
          prev.some((p) => p._id === id)
            ? prev
            : [
                ...prev,
                {
                  _id: id,
                  memberNumber: row.memberNumber || "",
                  firstName: row.firstName,
                  lastName: row.lastName,
                  addressLine1: row.addressLine1 || "",
                  city: row.city || "",
                  state: row.state || "",
                  postalCode: row.postalCode || "",
                  isPrimary: false,
                  lifetime: true,
                  paymentNotes: "",
                },
              ]
        );
        selectMemberById(id);
      }
      setShowAddProperty(false);
      setAdoptPropertyQuery("");
      setAdoptMatches([]);
      setSameNameRecords((prev) => prev.filter((row) => row._id !== id));
      flashSaveToast("Property linked with grabber", true, 4000);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Could not link property";
      setAdoptPropertyError(msg);
    } finally {
      setAdoptingProperty(false);
    }
  };

  const deleteCurrent = async () => {
    if (!token || !current) return;
    const isLinkedProperty = Boolean(current.primaryMemberId) || propertyGroup.some((p) => p._id === current._id && !p.isPrimary);
    const label = isLinkedProperty
      ? `Delete this property record for ${current.firstName} ${current.lastName}?`
      : `Delete ${current.firstName} ${current.lastName}?`;
    if (!confirm(label)) return;
    await api(`/api/admin/members/${current._id}`, { method: "DELETE", token });
    await loadMembers();
  };

  // Oil Company CRUD functions
  const saveOilCompany = async () => {
    if (!token) return;
    if (editingOilCo) {
      await api(`/api/admin/oil-companies/${editingOilCo._id}`, {
        method: "PATCH",
        token,
        body: JSON.stringify(oilCoForm),
      });
    } else {
      await api("/api/admin/oil-companies", {
        method: "POST",
        token,
        body: JSON.stringify(oilCoForm),
      });
    }
    await loadOilCompanies();
    setEditingOilCo(null);
    setShowAddOilCo(false);
    setOilCoForm({ name: "", contactEmail: "", contactPhone: "", notes: "" });
  };

  const deleteOilCompany = async (id: string, name: string) => {
    if (!token) return;
    if (!confirm(`Delete oil company "${name}"?`)) return;
    await api(`/api/admin/oil-companies/${id}`, { method: "DELETE", token });
    await loadOilCompanies();
  };

  const startEditOilCo = (oc: OilCompany) => {
    setEditingOilCo(oc);
    setOilCoForm({
      name: oc.name,
      contactEmail: oc.contactEmail || "",
      contactPhone: oc.contactPhone || "",
      notes: oc.notes || "",
    });
    setShowAddOilCo(false);
  };

  const startAddOilCo = () => {
    setEditingOilCo(null);
    setOilCoForm({ name: "", contactEmail: "", contactPhone: "", notes: "" });
    setShowAddOilCo(true);
  };

  const cancelOilCoEdit = () => {
    setEditingOilCo(null);
    setShowAddOilCo(false);
    setOilCoForm({ name: "", contactEmail: "", contactPhone: "", notes: "" });
  };

  // Notes functions
  const addNote = async () => {
    if (!token || !current || !newNote.trim()) return;
    await api(`/api/admin/members/${current._id}/notes`, {
      method: "POST",
      token,
      body: JSON.stringify({ text: newNote.trim() }),
    });
    setNewNote("");
    await loadMembers();
  };

  const saveBackupHistory = (next: BackupHistoryEntry[]) => {
    setBackupHistory(next);
    localStorage.setItem("workbench.backupHistory", JSON.stringify(next));
  };

  const runBackupNow = () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      members,
      oilCompanies,
      selectedMember: current,
      selectedMemberBilling: billing,
      selectedMemberCommunications: communications,
    };
    const text = JSON.stringify(payload, null, 2);
    const file = `oilcoop-backup-${fileNameStamp()}.json`;
    downloadText(file, text, "application/json;charset=utf-8");
    const entry: BackupHistoryEntry = {
      id: crypto.randomUUID(),
      at: new Date().toISOString(),
      type: "manual",
      location: file,
      sizeBytes: new Blob([text]).size,
    };
    saveBackupHistory([entry, ...backupHistory].slice(0, 20));
    setLegacy("backupLastAt", new Date().toLocaleString());
    setLegacy("backupPath", file);
    setActionMessage(`Backup created: ${file}`);
  };

  const scheduleBackup = () => {
    const when = legacyValue("backupLastAt") || new Date().toLocaleString();
    const entry: BackupHistoryEntry = {
      id: crypto.randomUUID(),
      at: new Date().toISOString(),
      type: "scheduled",
      location: legacyValue("backupPath") || "scheduled-local-download",
      sizeBytes: 0,
    };
    saveBackupHistory([entry, ...backupHistory].slice(0, 20));
    setActionMessage(`Backup schedule updated (${when}).`);
  };

  const generateMembersCsv = (label: string, rows: Member[]) => {
    downloadCsv(
      `${label.toLowerCase().replace(/\s+/g, "-")}-${fileNameStamp()}.csv`,
      ["Member #", "First Name", "Last Name", "Email", "Phone", "City", "Status", "Workbench Status", "Oil Company"],
      rows.map((m) => [
        m.memberNumber || "",
        m.firstName,
        m.lastName,
        m.email,
        m.phone || "",
        m.city || "",
        m.status,
        defaultWorkbenchMemberStatus(m),
        m.oilCompanyId?.name || "",
      ])
    );
    setActionMessage(`${label} export generated (${rows.length} rows).`);
  };

  const generateWorksheetCsv = (rows: Member[]) => {
    const cols = activeWorksheetColumns.length > 0 ? activeWorksheetColumns : WORKSHEET_COLUMNS;
    downloadCsv(
      `worksheet-${fileNameStamp()}.csv`,
      cols.map((c) => c.label),
      rows.map((m) => cols.map((c) => c.get(m)))
    );
    setActionMessage(`Worksheet export generated (${rows.length} rows, ${cols.length} columns).`);
  };

  const mailingAudience = () => {
    const includeActive = legacyBool("mailIncludeActive");
    const includeProspective = legacyBool("mailIncludeProspective");
    const includeInactive = legacyBool("mailIncludeInactive");
    const noSelections = !includeActive && !includeProspective && !includeInactive;
    return members.filter((m) => {
      const ws = defaultWorkbenchMemberStatus(m);
      if (noSelections) return true;
      if (includeActive && m.status === "active" && ws !== "PROSPECTIVE") return true;
      if (includeProspective && ws === "PROSPECTIVE") return true;
      if (includeInactive && m.status !== "active" && ws !== "PROSPECTIVE") return true;
      return false;
    });
  };

  const memberRecordText = (m: Member) => {
    const lp = (m.legacyProfile || {}) as Record<string, unknown>;
    return [
      `Member Record: ${m.firstName} ${m.lastName}`,
      `Member #: ${m.memberNumber || "—"}`,
      `Email: ${m.email}`,
      `Phone: ${m.phone || "—"}`,
      `Address: ${[m.addressLine1, m.addressLine2, m.city, m.state, m.postalCode].filter(Boolean).join(", ") || "—"}`,
      `Status: ${m.status}`,
      `Workbench Status: ${defaultWorkbenchMemberStatus(m)}`,
      `Oil Company: ${m.oilCompanyId?.name || "—"}`,
      "",
      "Legacy Fields",
      JSON.stringify(lp, null, 2),
      "",
      "Notes",
      m.notes || "—",
      "",
      "Saved Notes History",
      ...((m.notesHistory || []).map((n) => `${new Date(n.createdAt).toLocaleString()} (${n.createdBy}) ${n.text}`) || ["—"]),
    ].join("\n");
  };

  const memberDisplayName = current ? `${current.firstName} ${current.lastName}` : "";
  const primaryAddressLine = [
    current?.addressLine1,
    legacyValue("aptNo1") ? `Apt ${legacyValue("aptNo1")}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const primaryCityStateZip = [current?.city, current?.state, current?.postalCode]
    .filter(Boolean)
    .join(" ")
    .trim();
  const mailingAddressLine = [
    current?.addressLine2,
    legacyValue("mailApt") ? `Apt ${legacyValue("mailApt")}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const mailingCityStateZip = [
    legacyValue("mailCity") || current?.city || "",
    legacyValue("mailState") || current?.state || "",
    legacyValue("mailZip") || current?.postalCode || "",
  ]
    .filter(Boolean)
    .join(" ")
    .trim();
  const hasMailingAddress = Boolean(mailingAddressLine || mailingCityStateZip);
  const useMailingAddress = legacyBool("mailAddr") && hasMailingAddress;
  const mailingMergeData = useMemo((): Record<string, unknown> => {
    const oilNotes = parseOilCompanyNotes(selectedOilCompanyRecord?.notes);
    const ccDigits = String(form.legacyProfile.ccNumber ?? "").replace(/\D/g, "");
    const legacyCardLast4 = ccDigits.length >= 4 ? ccDigits.slice(-4) : "";
    return {
      ...(emailMergeData || {}),
      firstName: form.firstName || current?.firstName || emailMergeData?.firstName || "",
      lastName: form.lastName || current?.lastName || emailMergeData?.lastName || "",
      memberName: memberDisplayName || String(emailMergeData?.memberName ?? "Member"),
      memberNumber: current?.memberNumber || emailMergeData?.memberNumber || "—",
      address: (useMailingAddress ? mailingAddressLine : primaryAddressLine) || emailMergeData?.address || "—",
      cityStateZip: (useMailingAddress ? mailingCityStateZip : primaryCityStateZip) || emailMergeData?.cityStateZip || "—",
      email: form.email || current?.email || emailMergeData?.email || "—",
      phone: form.phone || current?.phone || emailMergeData?.phone || "—",
      companyName: selectedOilCompanyName || emailMergeData?.companyName || "Assigned Oil Company",
      companyPhone: selectedOilCompanyRecord?.contactPhone || emailMergeData?.companyPhone || "",
      contactEmail: selectedOilCompanyRecord?.contactEmail || emailMergeData?.contactEmail || "",
      contactName: oilNotes.contactName || emailMergeData?.contactName || "",
      companyAddress: oilNotes.companyAddress || emailMergeData?.companyAddress || "",
      cardLast4: legacyCardLast4 || emailMergeData?.cardLast4 || "",
    };
  }, [
    emailMergeData,
    form,
    current,
    memberDisplayName,
    useMailingAddress,
    mailingAddressLine,
    primaryAddressLine,
    mailingCityStateZip,
    primaryCityStateZip,
    selectedOilCompanyName,
    selectedOilCompanyRecord,
  ]);

  const mergedMailSubject = applyTemplateVariables(mailSubject, mailingMergeData);
  const mergedMailHtml = applyTemplateVariables(mailHtml, mailingMergeData);
  const mergedMailText = applyTemplateVariables(mailText, mailingMergeData);

  const mailingLetterCtx = letterContextFromMember({
    firstName: (form.firstName || current?.firstName) as string | undefined,
    lastName: (form.lastName || current?.lastName) as string | undefined,
    address: mailingMergeData.address as string,
    cityStateZip: mailingMergeData.cityStateZip as string,
  });
  const mailingPreviewHtml = wrapLetterPreview(plainTextToEmailMiddle(mergedMailText), mailingLetterCtx);
  const mailingEmailPreviewHtml = wrapEmailPreview(mergedMailHtml);

  const refundLetterBody = () =>
    `We are issuing a refund in the amount of $${legacyValue("refundAmount") || "0.00"}.\n\nReason:\n${legacyValue("refundReason") || "No reason provided."}`;

  const startDateLetterBody = () =>
    `Welcome to Oil Co-op.\n\nYour membership start date is: ${legacyValue("startLetterStartDate") || "TBD"}.\n\nPlease keep this letter for your records.`;

  const sendMailingEmail = async () => {
    if (!token || !current) return;
    const to = mailToEmail.trim();
    if (!to) {
      setActionMessage("Recipient email is required.");
      return;
    }
    const confirmed = window.confirm(`Send this email to ${to}?`);
    if (!confirmed) {
      setActionMessage("Email send cancelled.");
      return;
    }
    try {
      setMailSending(true);
      await api(`/api/admin/members/${current._id}/send-email`, {
        method: "POST",
        token,
        body: JSON.stringify({
          to,
          subject: mergedMailSubject,
          body: mergedMailText,
          html: mergedMailHtml,
        }),
      });
      setActionMessage(`Email sent to ${to}.`);
      const details = await api<{ billing: BillingEvent[]; communications: Comm[]; referral: Referral | null }>(
        `/api/admin/members/${current._id}`,
        { token }
      );
      setCommunications(details.communications || []);
    } catch (e) {
      setActionMessage(e instanceof Error ? e.message : "Failed to send email.");
    } finally {
      setMailSending(false);
    }
  };

  // Bulk email targets a renewal list or Find results when one is loaded, otherwise the current filter.
  const bulkRecipients = bulkAudienceIds
    ? members.filter((m) => bulkAudienceIds.includes(m._id))
    : filteredMembers;
  const bulkSendIds = bulkAudienceIds ?? bulkRecipients.map((m) => m._id);
  const bulkWithEmailCount = bulkAudienceMeta
    ? bulkAudienceMeta.withEmail
    : bulkRecipients.filter((m) => !isBlankContactEmail(m.email)).length;

  function clearBulkAudience() {
    sessionStorage.removeItem(BULK_AUDIENCE_KEY);
    setBulkAudienceIds(null);
    setBulkAudienceMeta(null);
  }

  // Map member records to the fields a printed membership invoice needs.
  const toInvoiceMembers = (list: Member[]): InvoiceMember[] =>
    list.map((m) => {
      const lp = (m.legacyProfile || {}) as Record<string, unknown>;
      const name2 = `${String(lp.firstName2 || "").trim()} ${String(lp.lastName2 || "").trim()}`.trim();
      const cityStateZip = [m.city, [m.state, m.postalCode].filter(Boolean).join(" ")]
        .map((s) => String(s || "").trim())
        .filter(Boolean)
        .join(", ");
      const since =
        String(lp.newMemberDt || lp.dateAdd || "").trim() ||
        (m.createdAt ? new Date(m.createdAt).toLocaleDateString() : "");
      return {
        memberNumber: m.memberNumber || String(lp.legacyId || ""),
        name1: `${m.firstName || ""} ${m.lastName || ""}`.trim(),
        name2: name2 || undefined,
        addressLine1: String(m.addressLine1 || "").trim(),
        addressLine2: String(m.addressLine2 || "").trim() || undefined,
        cityStateZip,
        oilCompany: (m.oilCompanyId?.name || String(lp.oilCompanyName || "")).trim(),
        memberSince: since,
      };
    });

  const invoiceSeason = membershipSeasonLabel(invoiceSeasonStart);

  useEffect(() => {
    setInvoiceCopy((prev) => invoiceCopyForSeason(prev, invoiceSeason));
  }, [invoiceSeason]);

  useEffect(() => {
    try {
      localStorage.setItem(INVOICE_COPY_STORAGE_KEY, JSON.stringify(invoiceCopy));
    } catch {
      /* ignore quota / private mode */
    }
  }, [invoiceCopy]);

  const generateInvoicesFor = (list: Member[], pastDue = false) => {
    const withAddress = list.filter((m) => String(m.addressLine1 || "").trim());
    if (withAddress.length === 0) {
      setActionMessage("No members with a mailing address to invoice.");
      return;
    }
    downloadMembershipInvoicePdf(toInvoiceMembers(withAddress), {
      pastDue,
      season: invoiceSeason,
      copy: invoiceCopy,
    });
    const label = pastDue ? "past-due invoice" : "invoice";
    setActionMessage(
      `Downloaded a PDF with ${withAddress.length} ${invoiceSeason} ${label} sheet${withAddress.length === 1 ? "" : "s"} (3 per page). Open it and print at 100% / Actual Size.`
    );
  };

  // Send the same template to every recipient in the active audience; the server
  // fills in each member's merge fields.
  const sendBulkEmail = async () => {
    if (!token) return;
    const sendIds = bulkSendIds;
    if (sendIds.length === 0) {
      setActionMessage("No members in the current list to email.");
      return;
    }
    if (!mailSubject.trim() || !mailText.trim()) {
      setActionMessage("Add a subject and a message before sending a bulk email.");
      return;
    }
    if (bulkWithEmailCount === 0 && !bulkAudienceIds) {
      setActionMessage("None of the filtered members have an email address on file.");
      return;
    }
    const listLabel = bulkAudienceMeta?.label || "the current filter";
    const confirmed = window.confirm(
      `Send this email to ${sendIds.length.toLocaleString()} member${sendIds.length === 1 ? "" : "s"} in ${listLabel}?\n\n` +
        `Fields like {firstName} and {paymentUrl} are filled in for each member. Members with no email are skipped. This cannot be undone.`
    );
    if (!confirmed) return;
    try {
      setBulkSending(true);
      let sent = 0;
      let skipped = 0;
      for (let i = 0; i < sendIds.length; i += 200) {
        const r = await api<{ sent: number; skipped: number; requested: number }>(`/api/admin/members/bulk-email`, {
          method: "POST",
          token,
          body: JSON.stringify({
            memberIds: sendIds.slice(i, i + 200),
            subject: mailSubject.trim(),
            body: mailText,
            html: mailHtml || undefined,
            ensurePaymentLink: Boolean(bulkAudienceMeta?.ensurePaymentLink),
          }),
        });
        sent += r.sent;
        skipped += r.skipped;
      }
      setActionMessage(`Bulk email complete: ${sent} sent, ${skipped} skipped (no email or opted out).`);
    } catch (e) {
      setActionMessage(e instanceof Error ? e.message : "Bulk send failed.");
    } finally {
      setBulkSending(false);
    }
  };

  const refundLetterHtml = () =>
    previewLetterHtml(refundLetterBody(), {
      firstName: current?.firstName || form.firstName,
      lastName: current?.lastName || form.lastName,
      address: primaryAddressLine,
      cityStateZip: primaryCityStateZip,
    });

  const startDateLetterHtml = () =>
    previewLetterHtml(startDateLetterBody(), {
      firstName: current?.firstName || form.firstName,
      lastName: current?.lastName || form.lastName,
      address: primaryAddressLine,
      cityStateZip: primaryCityStateZip,
    });


  return (
    <div className="admin-workbench">
      <header className="admin-wb-header">
        <div className="admin-wb-header-left">
          <div className="admin-wb-nav">
            <button onClick={() => nav("first")} title="First">|&lt;</button>
            <button onClick={() => nav("prev")} title="Previous">&lt;</button>
            <button onClick={() => nav("next")} title="Next">&gt;</button>
            <button onClick={() => nav("last")} title="Last">&gt;|</button>
          </div>
          <span className="admin-wb-count">
            {loading
              ? "Loading members…"
              : listError
                ? listError
                : bulkAudienceIds?.length
                  ? `Record ${recordCount} of ${filteredMembers.length.toLocaleString()} in ${bulkAudienceMeta?.label || "selected list"}`
                  : `Record ${recordCount} of ${(quickSearch.trim() || filters.length > 0
                    ? filteredMembers.length
                    : totalMemberCount != null ? totalMemberCount : filteredMembers.length
                  ).toLocaleString()}`}
          </span>
          {notPaidCurrentYear && (
            <span className="admin-pill hold" title={`Marked not paid for ${duesYear}. A payment or a waiver for that year clears it.`}>
              Not paid current year
            </span>
          )}
        </div>
        <div className="admin-wb-header-right">
          <input
            className="admin-wb-search"
            type="search"
            value={quickSearch}
            onChange={(e) => applyQuickSearch(e.target.value)}
            placeholder="Search name, address, email, phone, member #…"
            aria-label="Quick search"
            autoComplete="off"
            spellCheck={false}
          />
          <MemberFilterWidget
            filters={filters}
            onFiltersChange={applyFilters}
            fields={filterFields}
          />
        </div>
      </header>

      <div className="admin-wb-tabs">
        {tabs.map((tab) => (
          <button
            key={tab}
            className={`admin-wb-tab${tab === activeTab ? " active" : ""}`}
            onClick={() => setActiveTab(tab)}
          >
            {tab}
          </button>
        ))}
      </div>

      <div className="admin-wb-actions">
        <button className="admin-wb-btn admin-wb-btn-primary" type="button" onClick={() => void addMember(false)}>Add Member</button>
        <button className="admin-wb-btn admin-wb-btn-secondary" type="button" onClick={() => void addMember(true)}>Add Prospect</button>
        <button
          className="admin-wb-btn admin-wb-btn-secondary"
          type="button"
          onClick={() => void openSameNameFinder()}
          title="Find unlinked accounts that share a name but have different addresses"
        >
          Same name, different address
        </button>
        <button
          className="admin-wb-btn admin-wb-btn-secondary"
          type="button"
          disabled={!current || addingProperty}
          onClick={() => openAddProperty()}
          title="Create a free/lifetime property record linked to this membership (one annual fee on the primary)"
        >
          {addingProperty ? "Adding…" : "Add Property"}
        </button>
        <button className="admin-wb-btn admin-wb-btn-danger" type="button" onClick={() => void deleteCurrent()}>
          {current?.primaryMemberId ? "Delete Property" : "Delete"}
        </button>
        <button
          className={`admin-wb-btn admin-wb-btn-success${formIsDirty ? " dirty" : ""}`}
          type="button"
          disabled={isSaving}
          onClick={() => void saveCurrent()}
        >
          {isSaving ? "Saving…" : formIsDirty ? "Save Changes" : "Saved"}
        </button>
        {formIsDirty && (
          <span className="admin-wb-save-hint">Unsaved — click Save Changes or wait for autosave</span>
        )}
      </div>
      {actionMessage && <div className="admin-meta" style={{ padding: "0.35rem 0.9rem" }}>{actionMessage}</div>}
      {saveToast && (
        <div className={`admin-wb-save-toast${saveToast.ok ? " ok" : " err"}`} role="status" aria-live="polite">
          {saveToast.message}
        </div>
      )}

      <div className="admin-wb-body">
        {activeTab === "Data Entry" && current && (
          <div className="admin-wb-grid">
            <div className="admin-wb-col">
            <div className={`admin-wb-panel${collapsedPanels.has("memberIdentity") ? " collapsed" : ""}`}>
              {panelHeader("memberIdentity", "Member Identity")}
              {!collapsedPanels.has("memberIdentity") && (<>
              {(isLifetime || isWaived || isSenior || isLowVolume) && (
              <div className="admin-status-pill-row" style={{ margin: "0 0 0.5rem" }}>
                {isLifetime && <span className="admin-pill ok">Lifetime Member</span>}
                {isWaived && <span className="admin-pill">Waived</span>}
                {isSenior && <span className="admin-pill">Senior</span>}
                {isLowVolume && <span className="admin-pill">Low Volume</span>}
              </div>
              )}
              <div className="admin-form-grid-4">
                <div
                  className="admin-form-span-4"
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "end",
                    gap: "0.4rem 0.7rem",
                  }}
                >
                  <label style={{ flex: "0 0 auto", width: "110px" }}>
                    ID
                    <span className="admin-input admin-input-static" aria-readonly="true">
                      {displayMemberId(current.memberNumber || legacyValue("legacyId"))}
                    </span>
                  </label>
                  <label style={{ flex: "0 0 auto", width: "130px" }}>
                    New Member Dt
                    <input className="admin-input" type="date" value={legacyValue("newMemberDt")} onChange={(e) => setLegacy("newMemberDt", e.target.value)} />
                  </label>
                  <label style={{ flex: "0 0 auto", width: "130px" }}>
                    Original Start Date
                    <input className="admin-input" type="date" value={legacyValue("originalStartDate")} onChange={(e) => setLegacy("originalStartDate", e.target.value)} />
                  </label>
                  <div
                    style={{
                      flex: "1 1 auto",
                      display: "flex",
                      flexWrap: "wrap",
                      alignItems: "center",
                      gap: "0.3rem 0.75rem",
                      paddingBottom: "0.32rem",
                      minWidth: 0,
                    }}
                  >
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem", fontSize: "0.7rem", fontWeight: 600, whiteSpace: "nowrap" }}>
                      <input type="checkbox" checked={legacyBool("standardMembership")} onChange={(e) => requestMembershipChange("standardMembership", e.target.checked)} style={membershipCheckboxStyle(legacyBool("standardMembership"))} />
                      Standard
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem", fontSize: "0.7rem", fontWeight: 600, whiteSpace: "nowrap" }}>
                      <input type="checkbox" checked={legacyBool("seniorMember")} onChange={(e) => requestMembershipChange("seniorMember", e.target.checked)} style={membershipCheckboxStyle(legacyBool("seniorMember"))} />
                      Senior
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem", fontSize: "0.7rem", fontWeight: 600, whiteSpace: "nowrap" }}>
                      <input type="checkbox" checked={legacyBool("lowVolume")} onChange={(e) => requestMembershipChange("lowVolume", e.target.checked)} style={membershipCheckboxStyle(legacyBool("lowVolume"))} />
                      Low Volume
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem", fontSize: "0.7rem", fontWeight: 600, whiteSpace: "nowrap" }}>
                      <input type="checkbox" checked={legacyBool("waiveFeeLifetime")} onChange={(e) => requestMembershipChange("waiveFeeLifetime", e.target.checked)} style={membershipCheckboxStyle(legacyBool("waiveFeeLifetime"))} />
                      Lifetime
                    </label>
                    <label
                      style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem", fontSize: "0.7rem", fontWeight: 700, whiteSpace: "nowrap", color: notPaidCurrentYear ? "#b45309" : undefined }}
                      title={`Click to mark this account not paid for ${duesYear}. A payment or a waiver for that year clears it. The nightly update will not undo a click.`}
                    >
                      <input
                        type="checkbox"
                        checked={notPaidCurrentYear}
                        onChange={(e) => setNotPaidManually(e.target.checked)}
                        style={membershipCheckboxStyle(notPaidCurrentYear)}
                      />
                      Not paid current year
                    </label>
                  </div>
                </div>
                <div
                  className="admin-form-span-4"
                  style={{ display: "flex", flexWrap: "wrap", alignItems: "end", gap: "0.35rem 0.7rem" }}
                >
                  <label style={{ flex: "0 0 auto", width: "140px" }}>First Name 1<input className="admin-input" value={form.firstName} onChange={(e) => setForm((f) => ({ ...f, firstName: e.target.value }))} /></label>
                  <label style={{ flex: "0 0 auto", width: "90px" }}>Mid Name 1<input className="admin-input" value={legacyValue("midName1")} onChange={(e) => setLegacy("midName1", e.target.value)} /></label>
                  <label style={{ flex: "0 0 auto", width: "140px" }}>Last Name 1<input className="admin-input" value={form.lastName} onChange={(e) => setForm((f) => ({ ...f, lastName: e.target.value }))} /></label>
                  <label style={{ flex: "0 0 auto", width: "60px" }}>Suffix 1<input className="admin-input" value={legacyValue("suffix1")} onChange={(e) => setLegacy("suffix1", e.target.value)} /></label>
                  <label
                    style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem", fontSize: "0.7rem", fontWeight: 600, paddingBottom: "0.32rem", whiteSpace: "nowrap" }}
                    title="Address letters and emails to both names"
                  >
                    <input type="checkbox" checked={legacyBool("useBothNames")} onChange={(e) => setLegacy("useBothNames", e.target.checked)} style={membershipCheckboxStyle(legacyBool("useBothNames"))} />
                    Use Both Names
                  </label>
                </div>
                <div
                  className="admin-form-span-4"
                  style={{ display: "flex", flexWrap: "wrap", alignItems: "end", gap: "0.35rem 0.7rem" }}
                >
                  <label style={{ flex: "0 0 auto", width: "140px" }}>First Name 2<input className="admin-input" value={legacyValue("firstName2")} onChange={(e) => setLegacy("firstName2", e.target.value)} /></label>
                  <label style={{ flex: "0 0 auto", width: "90px" }}>Mid Name 2<input className="admin-input" value={legacyValue("midName2")} onChange={(e) => setLegacy("midName2", e.target.value)} /></label>
                  <label style={{ flex: "0 0 auto", width: "140px" }}>Last Name 2<input className="admin-input" value={legacyValue("lastName2")} onChange={(e) => setLegacy("lastName2", e.target.value)} /></label>
                  <label style={{ flex: "0 0 auto", width: "60px" }}>Suffix 2<input className="admin-input" value={legacyValue("suffix2")} onChange={(e) => setLegacy("suffix2", e.target.value)} /></label>
                </div>
                <div
                  className="admin-form-span-4"
                  style={{ display: "flex", flexWrap: "wrap", alignItems: "end", gap: "0.35rem 0.7rem" }}
                >
                  <label style={{ flex: "0 0 auto", width: "220px", whiteSpace: "nowrap" }}>
                    Address 1
                    <input
                      ref={address1Ref}
                      className="admin-input"
                      value={form.addressLine1}
                      onChange={(e) => setForm((f) => ({ ...f, addressLine1: e.target.value }))}
                    />
                  </label>
                  <label style={{ flex: "0 0 auto", width: "60px", whiteSpace: "nowrap" }}>Apt<input className="admin-input" value={legacyValue("aptNo1")} onChange={(e) => setLegacy("aptNo1", e.target.value)} /></label>
                  <label style={{ flex: "0 0 auto", width: "140px", whiteSpace: "nowrap" }}>City<input className="admin-input" value={form.city} onChange={(e) => setForm((f) => ({ ...f, city: e.target.value }))} /></label>
                  <label style={{ flex: "0 0 auto", width: "50px", whiteSpace: "nowrap" }}>State<input className="admin-input" maxLength={2} value={form.state} onChange={(e) => setForm((f) => ({ ...f, state: e.target.value.toUpperCase().slice(0, 2) }))} /></label>
                  <label style={{ flex: "0 0 auto", width: "80px", whiteSpace: "nowrap" }}>Zip<input className="admin-input" maxLength={10} value={form.postalCode} onChange={(e) => setForm((f) => ({ ...f, postalCode: e.target.value }))} /></label>
                  {current.primaryMemberId && (
                    <div className={`admin-wb-address-save-status${formIsDirty ? " pending" : form.addressLine1.trim() ? " saved" : " needed"}`}>
                      {formIsDirty
                        ? "Address not saved yet"
                        : form.addressLine1.trim()
                          ? `Address saved: ${form.addressLine1}${form.city ? `, ${form.city}` : ""}`
                          : "Enter this property’s street address, then save"}
                    </div>
                  )}
                </div>
                <div
                  className="admin-form-span-4"
                  style={{ display: "flex", flexWrap: "wrap", alignItems: "end", gap: "0.35rem 0.7rem" }}
                >
                  <label style={{ flex: "0 0 auto", width: "220px", whiteSpace: "nowrap" }}>Mailing Address<input className="admin-input" value={form.addressLine2} onChange={(e) => setForm((f) => ({ ...f, addressLine2: e.target.value }))} /></label>
                  <label style={{ flex: "0 0 auto", width: "60px", whiteSpace: "nowrap" }}>Apt<input className="admin-input" value={legacyValue("mailApt")} onChange={(e) => setLegacy("mailApt", e.target.value)} /></label>
                  <label style={{ flex: "0 0 auto", width: "140px", whiteSpace: "nowrap" }}>City<input className="admin-input" value={legacyValue("mailCity")} onChange={(e) => setLegacy("mailCity", e.target.value)} /></label>
                  <label style={{ flex: "0 0 auto", width: "50px", whiteSpace: "nowrap" }}>State<input className="admin-input" maxLength={2} value={legacyValue("mailState")} onChange={(e) => setLegacy("mailState", e.target.value.toUpperCase().slice(0, 2))} /></label>
                  <label style={{ flex: "0 0 auto", width: "80px", whiteSpace: "nowrap" }}>Zip<input className="admin-input" maxLength={10} value={legacyValue("mailZip")} onChange={(e) => setLegacy("mailZip", e.target.value)} /></label>
                  <label style={{ flex: "0 0 auto", width: "100px", whiteSpace: "nowrap" }}>
                    Mail Addr
                    <span
                      className="admin-input"
                      style={{ display: "flex", alignItems: "center", justifyContent: "flex-start", minHeight: "24px", padding: "0.08rem 0.25rem", border: "none", background: "transparent", boxShadow: "none" }}
                    >
                      <input
                        type="checkbox"
                        checked={legacyBool("mailAddr")}
                        onChange={(e) => setLegacy("mailAddr", e.target.checked)}
                        style={membershipCheckboxStyle(legacyBool("mailAddr"))}
                      />
                    </span>
                  </label>
                </div>
                <div
                  className="admin-form-span-4"
                  style={{ display: "flex", flexWrap: "wrap", alignItems: "end", gap: "0.35rem 0.7rem" }}
                >
                  <label style={{ flex: "0 0 auto", width: "150px" }}>
                    Phone 1
                    <input
                      className="admin-input"
                      value={form.phone}
                      onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))}
                      onBlur={(e) => setForm((f) => ({ ...f, phone: formatPhoneValue(e.target.value) }))}
                    />
                  </label>
                  <label style={{ flex: "0 0 auto", width: "90px" }}>
                    Type
                    <select className="admin-input" value={legacyValue("typePhone1") || "HOME"} onChange={(e) => setLegacy("typePhone1", e.target.value)}>
                      {PHONE_TYPE.map((s) => (
                        <option key={s} value={s}>{s}</option>
                      ))}
                    </select>
                  </label>
                  <label style={{ flex: "0 0 auto", width: "60px" }}>
                    Ext
                    <input
                      className="admin-input"
                      inputMode="numeric"
                      maxLength={3}
                      value={legacyValue("p1Ext")}
                      onChange={(e) => setLegacy("p1Ext", e.target.value.replace(/\D/g, "").slice(0, 3))}
                    />
                  </label>
                  <label style={{ flex: "0 0 auto", width: "220px" }}>E Mail<input className="admin-input" value={form.email} onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))} /></label>
                  <label style={{ flex: "0 0 auto", width: "100px", whiteSpace: "nowrap" }} title="Email opt-out">
                    Opted out
                    <span
                      className="admin-input"
                      style={{ display: "flex", alignItems: "center", justifyContent: "flex-start", minHeight: "24px", padding: "0.08rem 0.25rem", border: "none", background: "transparent", boxShadow: "none" }}
                    >
                      <input
                        type="checkbox"
                        checked={legacyBool("emailOptOut")}
                        onChange={(e) => setLegacy("emailOptOut", e.target.checked)}
                        style={membershipCheckboxStyle(legacyBool("emailOptOut"))}
                      />
                    </span>
                  </label>
                  <label
                    style={{ flex: "0 0 auto", width: "110px", whiteSpace: "nowrap" }}
                    title="Mail a paper invoice. Defaults on when the account has no email."
                  >
                    Mail invoice
                    <span
                      className="admin-input"
                      style={{ display: "flex", alignItems: "center", justifyContent: "flex-start", minHeight: "24px", padding: "0.08rem 0.25rem", border: "none", background: "transparent", boxShadow: "none" }}
                    >
                      <input
                        type="checkbox"
                        checked={mailInvoiceOn}
                        onChange={(e) => setLegacy("mailInvoice", e.target.checked)}
                        style={membershipCheckboxStyle(mailInvoiceOn)}
                      />
                    </span>
                  </label>
                </div>
                <div
                  className="admin-form-span-4"
                  style={{ display: "flex", flexWrap: "wrap", alignItems: "end", gap: "0.35rem 0.7rem" }}
                >
                  <label style={{ flex: "0 0 auto", width: "150px" }}>
                    Phone 2
                    <input
                      className="admin-input"
                      value={legacyValue("phone2")}
                      onChange={(e) => setLegacy("phone2", e.target.value)}
                      onBlur={(e) => setLegacy("phone2", formatPhoneValue(e.target.value))}
                    />
                  </label>
                  <label style={{ flex: "0 0 auto", width: "90px" }}>
                    Type
                    <select className="admin-input" value={legacyValue("typePhone2") || "HOME"} onChange={(e) => setLegacy("typePhone2", e.target.value)}>
                      {PHONE_TYPE.map((s) => (
                        <option key={s} value={s}>{s}</option>
                      ))}
                    </select>
                  </label>
                  <label style={{ flex: "0 0 auto", width: "60px" }}>
                    Ext
                    <input
                      className="admin-input"
                      inputMode="numeric"
                      maxLength={3}
                      value={legacyValue("p2Ext")}
                      onChange={(e) => setLegacy("p2Ext", e.target.value.replace(/\D/g, "").slice(0, 3))}
                    />
                  </label>
                  <label style={{ flex: "0 0 auto", width: "220px" }}>E Mail 2<input className="admin-input" value={legacyValue("email2")} onChange={(e) => setLegacy("email2", e.target.value)} /></label>
                </div>
                <div
                  className="admin-form-span-4"
                  style={{ display: "flex", flexWrap: "wrap", alignItems: "end", gap: "0.35rem 0.7rem" }}
                >
                  <label style={{ flex: "0 0 auto", width: "150px" }}>
                    Phone 3
                    <input
                      className="admin-input"
                      value={legacyValue("phone3")}
                      onChange={(e) => setLegacy("phone3", e.target.value)}
                      onBlur={(e) => setLegacy("phone3", formatPhoneValue(e.target.value))}
                    />
                  </label>
                  <label style={{ flex: "0 0 auto", width: "90px" }}>
                    Type
                    <select className="admin-input" value={legacyValue("typePhone3") || "HOME"} onChange={(e) => setLegacy("typePhone3", e.target.value)}>
                      {PHONE_TYPE.map((s) => (
                        <option key={s} value={s}>{s}</option>
                      ))}
                    </select>
                  </label>
                  <label style={{ flex: "0 0 auto", width: "60px" }}>
                    Ext
                    <input
                      className="admin-input"
                      inputMode="numeric"
                      maxLength={3}
                      value={legacyValue("p3Ext")}
                      onChange={(e) => setLegacy("p3Ext", e.target.value.replace(/\D/g, "").slice(0, 3))}
                    />
                  </label>
                </div>
                <div
                  className="admin-form-span-4"
                  style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "0.5rem 0.7rem" }}
                >
                  <label style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem", fontSize: "0.7rem", fontWeight: 600, whiteSpace: "nowrap" }}>
                    <input type="checkbox" checked={legacyBool("callBack")} onChange={(e) => toggleCallBack(e.target.checked)} />
                    Call Back
                  </label>
                  <input
                    className="admin-input"
                    type="date"
                    value={legacyValue("callBackDate")}
                    onChange={(e) => setLegacy("callBackDate", e.target.value)}
                    style={{ width: "140px" }}
                  />
                  <input
                    className="admin-input"
                    type="text"
                    placeholder="Call back notes"
                    value={legacyValue("callBackNotes")}
                    onChange={(e) => setLegacy("callBackNotes", e.target.value)}
                    style={{ flex: "1 1 180px", minWidth: "180px" }}
                  />
                </div>
                {current?.notes && (
                  <div className="admin-form-span-4" style={{ marginBottom: "0.5rem" }}>
                    <div style={{ fontSize: "0.7rem", fontWeight: 600, color: "var(--wb-muted)", marginBottom: "0.25rem", textTransform: "uppercase", letterSpacing: "0.04em" }}>
                      Legacy Notes (Approach)
                    </div>
                    <div style={{ fontSize: "0.78rem", whiteSpace: "pre-wrap", background: "var(--wb-surface)", border: "1px solid var(--wb-border)", borderRadius: "var(--wb-radius-sm)", padding: "0.5rem", maxHeight: "180px", overflowY: "auto", color: "var(--wb-text)" }}>
                      {current.notes}
                    </div>
                  </div>
                )}
                <label className="admin-form-span-4 admin-note-field">
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.25rem" }}>
                    <span>Internal Notes</span>
                    <span style={{ fontSize: "0.65rem", color: "var(--wb-muted)" }}>
                      {visibleNotesHistory.length} saved note(s)
                    </span>
                  </div>
                  <div className="admin-notes-history" style={{ maxHeight: "150px", overflowY: "auto", border: "1px solid var(--wb-border)", borderRadius: "var(--wb-radius-sm)", padding: "0.5rem", marginBottom: "0.5rem", background: "var(--wb-surface)" }}>
                    {visibleNotesHistory.length === 0 ? (
                      <p style={{ color: "var(--wb-muted)", fontSize: "0.75rem", margin: 0 }}>No notes yet</p>
                    ) : (
                      [...visibleNotesHistory].reverse().map((note, i) => (
                        <div key={note._id || i} style={{ paddingBottom: "0.5rem", borderBottom: i < visibleNotesHistory.length - 1 ? "1px solid var(--wb-border)" : "none", marginBottom: "0.5rem" }}>
                          <div style={{ fontSize: "0.65rem", color: "var(--wb-muted)", marginBottom: "0.15rem" }}>
                            {new Date(note.createdAt).toLocaleDateString()} {new Date(note.createdAt).toLocaleTimeString()} — {note.createdBy}
                          </div>
                          <div style={{ fontSize: "0.8rem", whiteSpace: "pre-wrap" }}>{note.text}</div>
                        </div>
                      ))
                    )}
                  </div>
                  <div style={{ display: "flex", gap: "0.5rem" }}>
                    <textarea
                      className="admin-input admin-note-input"
                      style={{ flex: 1 }}
                      value={newNote}
                      onChange={(e) => setNewNote(e.target.value)}
                      placeholder="Add a new note..."
                      rows={2}
                    />
                    <button
                      type="button"
                      className="admin-wb-btn admin-wb-btn-primary"
                      style={{ alignSelf: "flex-end" }}
                      onClick={addNote}
                      disabled={!newNote.trim()}
                    >
                      Add Note
                    </button>
                  </div>
                </label>
                <div
                  className="admin-form-span-4"
                  style={{ display: "flex", flexDirection: "column", gap: "0.35rem" }}
                >
                  <div style={{ display: "flex", flexWrap: "wrap", alignItems: "end", gap: "0.35rem 0.7rem" }}>
                    <label style={{ flex: "0 0 auto", width: "180px" }}>Employer<input className="admin-input" value={legacyValue("employer")} onChange={(e) => setLegacy("employer", e.target.value)} /></label>
                    <label style={{ flex: "0 0 auto", width: "160px" }}>Company<input className="admin-input" value={legacyValue("company")} onChange={(e) => setLegacy("company", e.target.value)} /></label>
                    <label style={{ flex: "0 0 auto", width: "120px" }}>
                      The Next Step?
                      <select className="admin-input" value={legacyValue("nextStep")} onChange={(e) => setLegacy("nextStep", e.target.value)}>
                        <option value=""></option>
                        <option value="YES">YES</option>
                        <option value="NO">NO</option>
                      </select>
                    </label>
                    <label style={{ flex: "0 0 auto", width: "120px" }}>
                      How Joined
                      <select className="admin-input" value={legacyValue("howJoined") || "WEB"} onChange={(e) => setLegacy("howJoined", e.target.value)}>
                        {HOW_JOINED.map((s) => (
                          <option key={s} value={s}>{s}</option>
                        ))}
                      </select>
                    </label>
                    <label style={{ flex: "0 0 auto", width: "120px" }}>
                      Referral
                      {referralCustomOpen ? (
                        <div style={{ display: "flex", gap: "0.25rem" }}>
                          <input
                            className="admin-input"
                            autoFocus
                            placeholder="New source"
                            value={referralCustom}
                            onChange={(e) => setReferralCustom(e.target.value)}
                            onKeyDown={async (e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                const saved = await addReferralSource(referralCustom);
                                if (saved) setLegacy("referralSource", saved);
                                setReferralCustom("");
                                setReferralCustomOpen(false);
                              } else if (e.key === "Escape") {
                                setReferralCustom("");
                                setReferralCustomOpen(false);
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="admin-btn admin-btn-ghost"
                            onClick={async () => {
                              const saved = await addReferralSource(referralCustom);
                              if (saved) setLegacy("referralSource", saved);
                              setReferralCustom("");
                              setReferralCustomOpen(false);
                            }}
                          >
                            Save
                          </button>
                        </div>
                      ) : (
                        <select
                          className="admin-input"
                          value={legacyValue("referralSource") || "OTHER"}
                          onChange={(e) => {
                            if (e.target.value === "__CUSTOM__") {
                              setReferralCustom("");
                              setReferralCustomOpen(true);
                              return;
                            }
                            setLegacy("referralSource", e.target.value);
                          }}
                        >
                          {Array.from(
                            new Set([...referralSources, legacyValue("referralSource")].filter(Boolean) as string[])
                          ).map((s) => (
                            <option key={s} value={s}>{s}</option>
                          ))}
                          <option value="__CUSTOM__">+ Add custom…</option>
                        </select>
                      )}
                    </label>
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", alignItems: "end", gap: "0.35rem 0.7rem", justifyContent: "flex-start", width: "100%" }}>
                    <label style={{ flex: "0 0 auto", width: "130px" }}>Referred By ID<input className="admin-input" value={legacyValue("referredById")} onChange={(e) => setLegacy("referredById", e.target.value)} /></label>
                    <label style={{ flex: "0 0 auto", width: "140px" }}>Date Referred<input className="admin-input" type="date" value={legacyValue("dateReferred")} onChange={(e) => setLegacy("dateReferred", e.target.value)} /></label>
                  </div>
                </div>
              </div>
              <div className="admin-workbench-data-entry" style={{ marginTop: "1rem" }}>
                {renderReferralsByMember()}
              </div>
              </>)}
            </div>

            </div> {/* end left col */}
            <div className="admin-wb-col">
            <div className={`admin-wb-panel${collapsedPanels.has("oilStatus") ? " collapsed" : ""}`}>
              {panelHeader("oilStatus", "Oil Company Status")}
              {!collapsedPanels.has("oilStatus") && (<>
              <div className="admin-wb-status-row">
                {WB_OIL_STATUS.map((s) => (
                  <label key={s} className={`on-${s === "ACTIVE" ? "active" : s === "INACTIVE" ? "inactive" : s === "PROSPECTIVE" ? "prospect" : s === "NO OIL" ? "noOil" : "unknown"}`}>
                    <input
                      type="radio"
                      name="wb-oil-status"
                      checked={legacyValue("oilWorkbenchStatus") === s}
                      onChange={() => setLegacy("oilWorkbenchStatus", s)}
                    />
                    {s}
                  </label>
                ))}
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "end", gap: "0.35rem 0.7rem" }}>
                <label style={{ flex: "0 0 auto", width: "200px" }}>
                  Oil Co Code
                  <select
                    className="admin-input"
                    value={oilCoSelectCompanyId}
                    onChange={(e) => {
                      const id = e.target.value;
                      setForm((f) => {
                        const oc = oilCompanies.find((o) => o._id === id);
                        const lp = { ...f.legacyProfile } as Record<string, unknown>;
                        if (!id || !oc) {
                          lp.oilCoCode = "";
                          return { ...f, oilCompanyId: id, legacyProfile: lp };
                        }
                        lp.oilCoCode = oilCoCode(oc.notes).trim();
                        return { ...f, oilCompanyId: id, legacyProfile: lp };
                      });
                    }}
                  >
                    <option value="">—</option>
                    {workbenchOilCompanyRows.map(({ oc, code }) => (
                      <option key={oc._id} value={oc._id}>
                        {code ? `${code} — ${oc.name}` : oc.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label style={{ flex: "0 0 auto", width: "100px" }}>Oil ID<input className="admin-input" value={legacyValue("oilId")} onChange={(e) => setLegacy("oilId", e.target.value)} /></label>
                <label style={{ flex: "0 0 auto", width: "140px" }}>Oil Start Date<input className="admin-input" type="date" value={legacyValue("oilStartDate")} onChange={(e) => setLegacy("oilStartDate", e.target.value)} /></label>
              </div>
              </>)}
            </div>

            <div className={`admin-wb-panel${collapsedPanels.has("propaneInfo") ? " collapsed" : ""}`}>
              {panelHeader("propaneInfo", "Propane Company Status")}
              {!collapsedPanels.has("propaneInfo") && (<>
              <div className="admin-wb-status-row">
                {WB_PROPANE_STATUS.map((s) => (
                  <label key={s} className={`on-${s === "ACTIVE" ? "active" : s === "INACTIVE" ? "inactive" : s === "PROSPECTIVE" ? "prospect" : s === "NO PROPANE" ? "noOil" : "unknown"}`}>
                    <input
                      type="radio"
                      name="wb-propane-status"
                      checked={(legacyValue("propaneStatus") || "UNKNOWN") === s}
                      onChange={() => setLegacy("propaneStatus", s)}
                    />
                    {s}
                  </label>
                ))}
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "end", gap: "0.35rem 0.7rem" }}>
                <label style={{ flex: "0 0 auto", width: "200px" }}>
                  Prop Co Code
                  <select
                    className="admin-input"
                    value={propCoSelectCompanyId}
                    title={
                      propCoLegacyUnmatched
                        ? `Legacy prop code not in Oil Companies list: ${String(form.legacyProfile?.propCoCode ?? "").trim()}`
                        : "Same company list as Oil Co Code; sets propane company name and short code"
                    }
                    onChange={(e) => {
                      const id = e.target.value;
                      setForm((f) => {
                        const lp = { ...f.legacyProfile } as Record<string, unknown>;
                        if (!id) {
                          lp.propCoCode = "";
                          lp.propaneCompanyName = "";
                          return { ...f, legacyProfile: lp };
                        }
                        const oc = oilCompanies.find((o) => o._id === id);
                        if (!oc) return f;
                        lp.propCoCode = oilCoCode(oc.notes).trim();
                        lp.propaneCompanyName = oc.name;
                        return { ...f, legacyProfile: lp };
                      });
                    }}
                  >
                    <option value="">—</option>
                    {workbenchOilCompanyRows.map(({ oc, code }) => (
                      <option key={oc._id} value={oc._id}>
                        {code ? `${code} — ${oc.name}` : oc.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label style={{ flex: "0 0 auto", width: "100px" }}>Propane ID<input className="admin-input" value={legacyValue("propaneId")} onChange={(e) => setLegacy("propaneId", e.target.value)} /></label>
                <label style={{ flex: "0 0 auto", width: "150px" }}>Propane Start Date<input className="admin-input" type="date" value={legacyValue("propaneStartDate")} onChange={(e) => setLegacy("propaneStartDate", e.target.value)} /></label>
              </div>
              </>)}
            </div>

            <div className={`admin-wb-panel${collapsedPanels.has("deliveryStatus") ? " collapsed" : ""}`}>
              {panelHeader("deliveryStatus", "Delivery Status")}
              {!collapsedPanels.has("deliveryStatus") && (<>
              <div className="admin-checkbox-grid" style={{marginBottom: "0.4rem"}}>
                <label>
                  <input type="checkbox" checked={legacyBool("deliveryHistory")} onChange={(e) => setLegacy("deliveryHistory", e.target.checked)} />
                  Delivery History
                </label>
                <label>
                  <input type="checkbox" checked={legacyBool("nrdOil")} onChange={(e) => setLegacy("nrdOil", e.target.checked)} />
                  NRD-Oil
                </label>
                <label>
                  <input type="checkbox" checked={legacyBool("nrdProp")} onChange={(e) => setLegacy("nrdProp", e.target.checked)} />
                  NRD-Prop
                </label>
              </div>
              <button
                type="button"
                className="admin-btn"
                style={{fontSize: "0.6rem", padding: "0.2rem 0.5rem", background: "#dc2626", color: "#fff", borderColor: "#b91c1c"}}
                onClick={() => setDeliveryHistoryOpen(true)}
              >
                DELIVERY HISTORY
              </button>
              </>)}
            </div>

            <div className={`admin-wb-panel${collapsedPanels.has("linkedProperties") ? " collapsed" : ""}`}>
              {panelHeader("linkedProperties", "Linked Properties")}
              {!collapsedPanels.has("linkedProperties") && (<>
              {(current.primaryMemberId || propertyGroup.length > 1) && (
                <>
                <div className="admin-status-pill-row" style={{ margin: "0 0 0.45rem" }}>
                  {current.primaryMemberId ? (
                    <span className="admin-pill ok">
                      {currentPropertyNumber > 1
                        ? `${propertyOrdinalLabel(currentPropertyNumber)} property (free)`
                        : "Additional property (free)"}
                    </span>
                  ) : (
                    <span className="admin-pill ok">Primary property</span>
                  )}
                </div>
                <div className="admin-meta" style={{ marginBottom: "0.35rem" }}>
                  One annual renewal on the primary membership
                </div>
                {current.primaryMemberId && (
                  <button
                    type="button"
                    className="admin-wb-btn admin-wb-btn-secondary"
                    style={{ marginBottom: "0.45rem" }}
                    onClick={() => void unlinkProperty()}
                  >
                    Unlink property
                  </button>
                )}
                </>
              )}
              {propertyGroup.length > 0 ? (
                <div className="admin-wb-property-group">
                  <div className="admin-wb-property-links">
                    {propertyGroup.map((p, i) => {
                      const active = p._id === current._id;
                      const addr = [p.addressLine1, p.city].filter(Boolean).join(", ") || "Enter address…";
                      const label = p.isPrimary ? "Primary" : `${propertyOrdinalLabel(i + 1)} · free`;
                      return (
                        <button
                          key={p._id}
                          type="button"
                          className={`admin-wb-property-link${active ? " active" : ""}${p.addressLine1 ? "" : " needs-address"}`}
                          onClick={() => selectMemberById(p._id)}
                          title={p.paymentNotes || undefined}
                        >
                          <span className="admin-wb-property-link-label">
                            {label} · {displayMemberId(p.memberNumber)}
                          </span>
                          <span className="admin-wb-property-link-addr">{addr}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="admin-meta">No linked properties on this record.</div>
              )}
              {sameNameRecords.length > 0 && (
                <div className="admin-wb-same-name">
                  <div className="admin-meta">Same name, different address — grab onto this membership</div>
                  {sameNameRecords.filter((row) => !propertyGroup.some((p) => p._id === row._id)).map((row) => {
                    const addr = [row.addressLine1, row.city, row.state].filter(Boolean).join(", ") || "No address";
                    const blocked = row.linkedPropertyCount > 0;
                    return (
                      <div key={row._id} className="admin-wb-same-name-row">
                        <button type="button" className="admin-wb-property-link" onClick={() => selectMemberById(row._id)}>
                          <span className="admin-wb-property-link-label">{displayMemberId(row.memberNumber)}</span>
                          <span className="admin-wb-property-link-addr">{addr}</span>
                        </button>
                        {blocked ? (
                          <span className="admin-meta">Already a primary — open it and grab from there</span>
                        ) : (
                          <button
                            type="button"
                            className="admin-wb-btn admin-wb-btn-secondary"
                            disabled={adoptingProperty}
                            onClick={() =>
                              void adoptExistingProperty({
                                _id: row._id,
                                firstName: row.firstName,
                                lastName: row.lastName,
                                memberNumber: row.memberNumber,
                                addressLine1: row.addressLine1,
                                city: row.city,
                                state: row.state,
                                email: "",
                                status: "active",
                              })
                            }
                          >
                            Grab
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
              <button
                type="button"
                className="admin-wb-btn admin-wb-btn-secondary"
                style={{ marginTop: "0.45rem", fontSize: "0.68rem" }}
                disabled={!current || addingProperty}
                onClick={() => openAddProperty()}
              >
                {addingProperty ? "Adding…" : "Add another property"}
              </button>
              <button
                type="button"
                className="admin-wb-btn admin-wb-btn-secondary"
                style={{ marginTop: "0.35rem", marginLeft: "0.35rem", fontSize: "0.68rem" }}
                disabled={!current || adoptingProperty}
                onClick={() => openAddProperty({ grabber: true })}
                title="Link an existing member record as an additional property"
              >
                Grabber: link existing
              </button>
              </>)}
            </div>

            <div className={`admin-wb-panel${collapsedPanels.has("solarAudits") ? " collapsed" : ""}`}>
              {panelHeader("solarAudits", "Solar, Insurance & Energy Audits")}
              {!collapsedPanels.has("solarAudits") && (<>
              <div className="admin-wb-audit-section">
                <div className="admin-wb-audit-tag">Solar</div>
                <div className="admin-wb-audit-grid">
                  <label>Referral Sent<input className="admin-input" type="date" value={legacyValue("solorReferralSentDate")} onChange={(e) => setLegacy("solorReferralSentDate", e.target.value)} /></label>
                  <label>Date Paid<input className="admin-input" type="date" value={legacyValue("solorDatePaid")} onChange={(e) => setLegacy("solorDatePaid", e.target.value)} /></label>
                  <label>Paid
                    <select className="admin-input" value={legacyValue("solorPaid") || ""} onChange={(e) => setLegacy("solorPaid", e.target.value)}>
                      <option value=""></option>
                      <option value="YES">YES</option>
                      <option value="NO">NO</option>
                    </select>
                  </label>
                  <label>Panels<input className="admin-input" value={legacyValue("solorPanels")} onChange={(e) => setLegacy("solorPanels", e.target.value)} /></label>
                  <label style={{ gridColumn: "span 2" }}>Notes<input className="admin-input" value={legacyValue("solorNotes")} onChange={(e) => setLegacy("solorNotes", e.target.value)} /></label>
                </div>
              </div>
              <div className="admin-wb-audit-section">
                <div className="admin-wb-audit-tag">Energy</div>
                <div className="admin-wb-audit-grid">
                  <label>Referral<input className="admin-input" type="date" value={legacyValue("energyAuditReferralDate")} onChange={(e) => setLegacy("energyAuditReferralDate", e.target.value)} /></label>
                  <label>Date Paid<input className="admin-input" type="date" value={legacyValue("energyAuditDatePaid")} onChange={(e) => setLegacy("energyAuditDatePaid", e.target.value)} /></label>
                  <label>Notes<input className="admin-input" value={legacyValue("energyAuditNotes")} onChange={(e) => setLegacy("energyAuditNotes", e.target.value)} /></label>
                </div>
              </div>
              <div className="admin-wb-audit-section admin-wb-audit-section-last">
                <div className="admin-wb-audit-tag">Insurance</div>
                <div className="admin-wb-audit-grid">
                  <label>Referral<input className="admin-input" type="date" value={legacyValue("insuranceAuditReferralDate")} onChange={(e) => setLegacy("insuranceAuditReferralDate", e.target.value)} /></label>
                  <label>Date Paid<input className="admin-input" type="date" value={legacyValue("insuranceDatePaid")} onChange={(e) => setLegacy("insuranceDatePaid", e.target.value)} /></label>
                  <label>Notes<input className="admin-input" value={legacyValue("insuranceAuditNotes")} onChange={(e) => setLegacy("insuranceAuditNotes", e.target.value)} /></label>
                </div>
              </div>
              </>)}
            </div>

            <div className={`admin-wb-panel electric${collapsedPanels.has("electricStatus") ? " collapsed" : ""}`}>
              {panelHeader("electricStatus", "Electric Status")}
              {!collapsedPanels.has("electricStatus") && (<>
              <div className="admin-wb-status-row">
                {ELECTRIC_STATUS.map((s) => (
                  <label key={s} className={`on-${s === "ELECTRIC" ? "active" : s === "PENDING" ? "prospect" : s === "INTERESTED" ? "prospect" : s === "DROPPED" ? "inactive" : "unknown"}`}>
                    <input
                      type="radio"
                      name="wb-electric-status"
                      checked={(legacyValue("electricStatus") || "UNKNOWN") === s}
                      onChange={() => setLegacy("electricStatus", s)}
                    />
                    {s}
                  </label>
                ))}
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "end", gap: "0.35rem 0.7rem" }}>
                <label style={{ flex: "0 0 auto", width: "140px" }}>Elec Sign Up Date<input className="admin-input" type="date" value={legacyValue("elecSignUpDate")} onChange={(e) => setLegacy("elecSignUpDate", e.target.value)} /></label>
                <label style={{ flex: "0 0 auto", width: "140px" }}>Elec Start Date<input className="admin-input" type="date" value={legacyValue("elecStartDate")} onChange={(e) => setLegacy("elecStartDate", e.target.value)} /></label>
                <label style={{ flex: "0 0 auto", width: "120px" }}>Name Key<input className="admin-input" value={legacyValue("nameKey")} onChange={(e) => setLegacy("nameKey", e.target.value)} /></label>
                <label style={{ flex: "0 0 auto", width: "140px" }}>Dropped Date<input className="admin-input" type="date" value={legacyValue("droppedDate")} onChange={(e) => setLegacy("droppedDate", e.target.value)} /></label>
                <label style={{ flex: "0 0 auto", width: "170px" }}>
                  Electricity Account #
                  <input
                    className="admin-input"
                    inputMode="numeric"
                    maxLength={13}
                    value={legacyValue("electricAccountNumber")}
                    onChange={(e) => setLegacy("electricAccountNumber", e.target.value.replace(/\D/g, "").slice(0, 13))}
                  />
                </label>
              </div>
              </>)}
            </div>

            </div> {/* end right col */}
          </div>
        )}

        {activeTab === "PAYMENT HISTORY" && (
          <>
            <div style={{ display: "flex", justifyContent: "center", marginBottom: "0.75rem" }}>
              <InvoiceCopyEditor
                season={invoiceSeason}
                copy={invoiceCopy}
                onChange={(patch) => setInvoiceCopy((prev) => ({ ...prev, ...patch }))}
              />
            </div>
            <div className="admin-actions-row" style={{ gap: "0.5rem", alignItems: "center", flexWrap: "wrap", marginBottom: "0.6rem" }}>
              <button type="button" className="admin-btn admin-btn-primary" onClick={() => setPaymentFindOpen(true)}>
                Find members…
              </button>
              <label style={{ display: "flex", flexDirection: "column", gap: "0.15rem", width: "148px", margin: 0, fontSize: "0.72rem", fontWeight: 600 }} title="Year printed on the invoice heading">
                Invoice year
                <select
                  className="admin-input"
                  value={invoiceSeasonStart}
                  onChange={(e) => setInvoiceSeasonStart(Number(e.target.value))}
                >
                  {membershipSeasonChoices().map((year) => (
                    <option key={year} value={year}>{membershipSeasonLabel(year)}</option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="admin-btn"
                disabled={!current}
                onClick={() => current && generateInvoicesFor([current])}
              >
                Download invoice PDF (this member)
              </button>
              <button
                type="button"
                className="admin-btn"
                disabled={!current}
                onClick={() => current && generateInvoicesFor([current], true)}
              >
                Download PAST DUE PDF (this member)
              </button>
              <span className="admin-meta">
                Find a group to email or download invoices, or generate one invoice for the open member.
              </span>
            </div>
            {current ? (
              <PaymentHistoryView
                form={form}
                setForm={setForm}
                billing={billing}
                member={current}
                oilCompanyName={selectedOilCompanyName}
                token={token}
                onAddPayment={
                  token
                    ? async (line) => {
                        const r = await api<{ billing: BillingEvent[]; member?: RenewalSummary }>(
                          `/api/admin/members/${current._id}/billing`,
                          { method: "POST", token, body: JSON.stringify(line) }
                        );
                        setBilling(r.billing || []);
                        applyRenewalSummary(current._id, r.member);
                      }
                    : undefined
                }
                onDeletePayment={
                  token
                    ? async (billingId) => {
                        const r = await api<{ billing: BillingEvent[]; member?: RenewalSummary }>(
                          `/api/admin/members/${current._id}/billing/${billingId}`,
                          { method: "DELETE", token }
                        );
                        setBilling(r.billing || []);
                        applyRenewalSummary(current._id, r.member);
                      }
                    : undefined
                }
                onVaultedCardChange={(patch) => {
                  setMembers((prev) =>
                    prev.map((m) => (m._id === current._id ? { ...m, ...patch } : m))
                  );
                }}
                notPaidCurrentYear={notPaidCurrentYear}
                onMembershipCharged={(rows, summary) => {
                  setBilling(rows);
                  applyRenewalSummary(current._id, summary);
                }}
              />
            ) : (
              <p className="admin-meta">Select a member with Search, or use Find members to search the whole list.</p>
            )}
          </>
        )}

        {activeTab === "MAILINGS" && (
          <div className="admin-workbench-data-entry">
            <div className="admin-card admin-workbench-section">
              <h2>Mail Manager</h2>
              <h3>Start from a template</h3>
              <p className="admin-readonly-hint" style={{ margin: "0 0 0.5rem" }}>
                Pick a starting point, then edit the message below. Your changes go out to
                this recipient only — the saved template in Email Templates is not changed.
              </p>
              {mailTemplatesLoading ? (
                <p className="admin-meta">Loading templates…</p>
              ) : enabledMailTemplateKeys.length === 0 ? (
                <p className="admin-meta">No email templates available.</p>
              ) : (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
                  gap: "0.35rem",
                  marginBottom: "0.55rem",
                }}
              >
                {enabledMailTemplateKeys.map((key) => (
                  <button
                    key={key}
                    type="button"
                    className={`admin-wb-btn ${mailTemplateKey === key ? "admin-wb-btn-primary" : "admin-wb-btn-secondary"}`}
                    style={{ width: "100%", justifyContent: "center", minHeight: "1.85rem", fontSize: "0.68rem", padding: "0.22rem 0.38rem" }}
                    onClick={() => setMailTemplateKey(key)}
                  >
                    {emailTemplates?.[key]?.name || key}
                  </button>
                ))}
              </div>
              )}
              <div className="admin-form-grid">
                <label>
                  Recipient ({bulkAudienceIds ? "this list only" : "selected member"})
                  <input className="admin-input" readOnly value={String(mailingMergeData.memberName ?? "")} />
                </label>
                <label className="admin-form-span-2">
                  Recipient Address
                  <input className="admin-input" readOnly value={`${mailingMergeData.address} ${mailingMergeData.cityStateZip}`.trim()} />
                </label>
                <label className="admin-form-span-2">
                  Subject
                  <input className="admin-input" value={mailSubject} onChange={(e) => setMailSubject(e.target.value)} />
                </label>
                <label className="admin-form-span-2">
                  Send To Email
                  <input
                    className="admin-input"
                    value={mailToEmail}
                    onChange={(e) => setMailToEmail(e.target.value)}
                    placeholder="member@example.com"
                  />
                </label>
                <label className="admin-form-span-2 admin-note-field">
                  Message
                  <RichEmailEditor
                    value={mailHtml}
                    onChange={(v) => {
                      setMailHtml(v);
                      setMailText(htmlToPlainText(v));
                    }}
                    tokens={emailTemplates?.[mailTemplateKey]?.variables || []}
                    placeholder="Write your message here…"
                  />
                </label>
                <p className="admin-readonly-hint admin-form-span-2" style={{ margin: "0.15rem 0" }}>
                  Use <strong>+ Personalize</strong> for details like the member's first name.
                  Printed letters use the official letterhead and "Sincerely, {LETTER_ORG.signerName}, {LETTER_ORG.signerTitle}" signature.
                </p>
              </div>
              <div className="admin-actions-row" style={{ gap: "0.5rem", alignItems: "center", flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="admin-btn admin-btn-primary"
                  style={{ minWidth: "150px" }}
                  disabled={!current || mailSending || !mailToEmail.trim()}
                  onClick={() => void sendMailingEmail()}
                >
                  {mailSending ? "Sending..." : "Email to Recipient"}
                </button>
                <button
                  type="button"
                  className="admin-btn"
                  style={{ minWidth: "130px" }}
                  disabled={!current}
                  onClick={() => openPrintPreview("Mailing Email Preview", mailingEmailPreviewHtml, false, false, "email")}
                >
                  Preview Email
                </button>
                <button
                  type="button"
                  className="admin-btn"
                  style={{ minWidth: "130px" }}
                  onClick={() => openPrintPreview("Mailing Letter Preview", mailingPreviewHtml, false, false, "letter")}
                >
                  Preview Letter
                </button>
                <button
                  type="button"
                  className="admin-btn"
                  style={{ minWidth: "130px" }}
                  onClick={() => openPrintPreview("Mailing Letter", mailingPreviewHtml, true, true, "letter")}
                >
                  Print Letter
                </button>
                <button
                  type="button"
                  className="admin-btn admin-btn-ghost"
                  style={{ minWidth: "160px" }}
                  onClick={() => generateMembersCsv("Mailing Audience", mailingAudience())}
                >
                  Export Audience CSV
                </button>
              </div>

              {/* Bulk send — same generic email to every filtered member */}
              <div
                className="admin-card admin-workbench-section"
                style={{ marginTop: "0.75rem", background: "#fffbeb", borderColor: "#fcd34d" }}
              >
                <h3 style={{ margin: "0 0 0.35rem" }}>Send to a whole list</h3>
                <p className="admin-readonly-hint" style={{ margin: "0 0 0.6rem" }}>
                  Sends the <strong>subject and message above</strong> to{" "}
                  {bulkAudienceIds ? (
                    <strong>
                      the {bulkSendIds.length.toLocaleString()} members in {bulkAudienceMeta?.label || "the selected list"}
                    </strong>
                  ) : (
                    <strong>every member currently in your filter/search</strong>
                  )}
                  . Edit the message first if this list needs different wording. {"{firstName}"} and {"{paymentUrl}"} are
                  filled in for each member. Members with no email or who opted out are skipped.
                </p>
                {bulkAudienceIds && (
                  <p className="admin-meta" style={{ margin: "0 0 0.5rem" }}>
                    Audience: <strong>{bulkAudienceMeta?.label || "Selected list"}</strong> ·{" "}
                    <button type="button" className="admin-link-btn" onClick={clearBulkAudience}>
                      use current filter instead
                    </button>
                  </p>
                )}
                {bulkAudienceIds && (
                  <div className="admin-table-wrap" style={{ maxHeight: "280px", overflow: "auto", marginBottom: "0.75rem" }}>
                    <table className="admin-table">
                      <thead>
                        <tr>
                          <th>Member #</th>
                          <th>Name</th>
                          <th>Email</th>
                        </tr>
                      </thead>
                      <tbody>
                        {loading ? (
                          <tr><td colSpan={3}>Loading this list…</td></tr>
                        ) : bulkRecipients.length === 0 ? (
                          <tr><td colSpan={3}>No members in this list.</td></tr>
                        ) : (
                          bulkRecipients.map((m) => (
                            <tr
                              key={m._id}
                              onClick={() => selectMemberById(m._id)}
                              style={{ cursor: "pointer", background: current?._id === m._id ? "#fef3c7" : undefined }}
                            >
                              <td>{m.memberNumber || "—"}</td>
                              <td>{m.firstName} {m.lastName}</td>
                              <td>{isBlankContactEmail(m.email) ? "—" : m.email}</td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                )}
                <div className="admin-actions-row" style={{ gap: "0.75rem", alignItems: "center", flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="admin-btn admin-btn-primary"
                    style={{ minWidth: "220px" }}
                    disabled={bulkSending || bulkSendIds.length === 0 || !mailSubject.trim() || !mailText.trim()}
                    onClick={() => void sendBulkEmail()}
                  >
                    {bulkSending ? "Sending…" : `Email all ${bulkWithEmailCount.toLocaleString()} members`}
                  </button>
                  <span className="admin-meta">
                    {bulkSendIds.length.toLocaleString()} in {bulkAudienceIds ? (bulkAudienceMeta?.label || "selected list") : "filter"} ·{" "}
                    {bulkWithEmailCount.toLocaleString()} with email
                  </span>
                </div>
              </div>
              <div className="admin-card admin-workbench-section" style={{ padding: 0, overflow: "hidden", marginTop: "0.75rem" }}>
                <div style={{ padding: "0.75rem 1rem", borderBottom: "1px solid #e7e5e4", background: "#fafaf9", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.75rem", flexWrap: "wrap" }}>
                  <strong>Email preview</strong>
                  <span className="admin-meta" style={{ margin: 0 }}>Same layout as Admin → Email Templates</span>
                </div>
                <div
                  style={{ maxHeight: "520px", overflow: "auto" }}
                  dangerouslySetInnerHTML={{ __html: mailingEmailPreviewHtml }}
                />
              </div>
            </div>
            <div className="admin-card admin-workbench-section">
              <h3>Recent Mailings</h3>
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead><tr><th>Date</th><th>Type</th><th>Subject</th><th>Status</th></tr></thead>
                  <tbody>
                    {communications.length === 0 ? (
                      <tr><td colSpan={4}>No mailings logged for this member.</td></tr>
                    ) : (
                      communications.map((c) => (
                        <tr key={c._id}>
                          <td>{new Date(c.createdAt).toLocaleDateString()}</td>
                          <td>{c.channel}</td>
                          <td>{c.subject || "—"}</td>
                          <td><span className={`admin-pill${c.status === "sent" ? " ok" : ""}`}>{c.status}</span></td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {activeTab === "REFERRALS BY MEMBER" && (
          <div className="admin-workbench-data-entry">
            {renderReferralsByMember()}
          </div>
        )}

        {activeTab === "MEMBERS LIST" && (
          <div className="admin-workbench-data-entry">
            <div className="admin-card admin-workbench-section">
              <h2>Members List</h2>
              <div className="admin-toolbar" style={{ marginBottom: "0.75rem" }}>
                <span className="admin-meta">
                  {loading ? "Loading members…" : listError ? listError : `${filteredMembers.length} of ${members.length} members`}
                </span>
                <MemberFilterWidget
                  filters={filters}
                  onFiltersChange={applyFilters}
                  fields={filterFields}
                />
                <button type="button" className="admin-btn" onClick={() => void loadMembers()} disabled={loading}>{loading ? "Loading..." : "Reload"}</button>
              </div>
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr><th>ID</th><th>Name</th><th>Address</th><th>City</th><th>Phone</th><th>Oil Co</th><th>Status</th></tr>
                  </thead>
                  <tbody>
                    {filteredMembers.map((m, i) => (
                      <tr key={m._id} onClick={() => setIndex(i)}>
                        <td>{m.memberNumber || "—"}</td>
                        <td>{m.firstName} {m.lastName}</td>
                        <td>{[m.addressLine1, m.addressLine2].filter(Boolean).join(", ") || "—"}</td>
                        <td>{m.city || "—"}</td>
                        <td>{m.phone || "—"}</td>
                        <td>{m.oilCompanyId?.name || "—"}</td>
                        <td><span className={`admin-pill${m.status === "active" ? " ok" : ""}`}>{m.status}</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {activeTab === "MEMBER STATUS RPT" && (
          <div className="admin-workbench-data-entry">
            <div className="admin-card admin-workbench-section">
              <h2>Member Status Report</h2>
              <h3>Status Summary</h3>
              <div className="admin-stats">
                <div className="admin-stat"><strong>{stats.active}</strong><span>Active Members</span></div>
                <div className="admin-stat"><strong>{stats.inactive}</strong><span>Inactive Members</span></div>
                <div className="admin-stat"><strong>{members.filter((m) => (m.notes || "").toLowerCase().includes("prospect")).length}</strong><span>Prospective</span></div>
                <div className="admin-stat"><strong>{stats.total}</strong><span>Total Records</span></div>
              </div>
              <div className="admin-actions-row">
                <button
                  type="button"
                  className="admin-btn"
                  onClick={() =>
                    openPrintPreview(
                      "Member Status Report",
                      brandedShell("Member Status Report", `<table><thead><tr><th>Member #</th><th>Name</th><th>Status</th><th>Workbench</th><th>City</th><th>Email</th></tr></thead><tbody>${filteredMembers
                        .map(
                          (m) =>
                            `<tr><td>${m.memberNumber || "—"}</td><td>${m.firstName} ${m.lastName}</td><td>${m.status}</td><td>${defaultWorkbenchMemberStatus(m)}</td><td>${m.city || "—"}</td><td>${m.email}</td></tr>`
                        )
                        .join("")}</tbody></table>`),
                      true
                    )
                  }
                >
                  Print Report
                </button>
                <button type="button" className="admin-btn" onClick={() => generateMembersCsv("Member Status Report", filteredMembers)}>Export to Excel</button>
              </div>
            </div>
          </div>
        )}

        {activeTab === "Worksheet" && (
          <div className="admin-workbench-data-entry">
            <div className="admin-card admin-workbench-section">
              <h2>Worksheet</h2>
              <h3>Search Results Spreadsheet View</h3>
              <p className="admin-readonly-hint">
                Displays the same row-style data as search results. Click any row to load that member in Data Entry.
              </p>
              <div className="admin-toolbar" style={{ marginBottom: "0.6rem", justifyContent: "space-between" }}>
                <div style={{ display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap", position: "relative" }}>
                  <button type="button" className="admin-btn" onClick={() => generateWorksheetCsv(worksheetMembers)}>
                    Export Worksheet to Excel
                  </button>
                  <button
                    type="button"
                    className="admin-btn admin-btn-ghost"
                    onClick={() => setWorksheetColumnPickerOpen((v) => !v)}
                  >
                    Columns ({activeWorksheetColumns.length}/{WORKSHEET_COLUMNS.length})
                  </button>
                  {worksheetColumnPickerOpen && (
                    <div
                      style={{
                        position: "absolute",
                        top: "100%",
                        left: 0,
                        marginTop: "0.35rem",
                        background: "var(--admin-card-bg, #fff)",
                        border: "1px solid var(--wb-border, #d1d5db)",
                        borderRadius: "6px",
                        boxShadow: "0 6px 18px rgba(0,0,0,0.12)",
                        padding: "0.75rem",
                        zIndex: 50,
                        minWidth: "320px",
                        maxHeight: "440px",
                        overflowY: "auto",
                      }}
                    >
                      <div style={{ display: "flex", gap: "0.4rem", marginBottom: "0.5rem" }}>
                        <button
                          type="button"
                          className="admin-btn admin-btn-ghost"
                          onClick={() => setWorksheetVisibleColumns(WORKSHEET_COLUMN_KEYS)}
                        >
                          Select all
                        </button>
                        <button
                          type="button"
                          className="admin-btn admin-btn-ghost"
                          onClick={() => setWorksheetVisibleColumns([])}
                        >
                          Deselect all
                        </button>
                        <button
                          type="button"
                          className="admin-btn admin-btn-ghost"
                          onClick={() => setWorksheetColumnPickerOpen(false)}
                          style={{ marginLeft: "auto" }}
                        >
                          Close
                        </button>
                      </div>
                      {Array.from(
                        WORKSHEET_COLUMNS.reduce((acc, c) => {
                          const list = acc.get(c.group) || [];
                          list.push(c);
                          acc.set(c.group, list);
                          return acc;
                        }, new Map<string, WorksheetColumn[]>())
                      ).map(([group, cols]) => (
                        <div key={group} style={{ marginBottom: "0.6rem" }}>
                          <div style={{ fontSize: "0.75rem", fontWeight: 700, textTransform: "uppercase", color: "var(--admin-muted)", marginBottom: "0.25rem" }}>
                            {group}
                          </div>
                          {cols.map((c) => {
                            const checked = worksheetVisibleColumns.includes(c.key);
                            return (
                              <label key={c.key} style={{ display: "flex", alignItems: "center", gap: "0.4rem", fontSize: "0.85rem", padding: "0.15rem 0" }}>
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={(e) => {
                                    setWorksheetVisibleColumns((prev) => {
                                      if (e.target.checked) {
                                        if (prev.includes(c.key)) return prev;
                                        const next = WORKSHEET_COLUMN_KEYS.filter((k) => prev.includes(k) || k === c.key);
                                        return next;
                                      }
                                      return prev.filter((k) => k !== c.key);
                                    });
                                  }}
                                />
                                {c.label}
                              </label>
                            );
                          })}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div style={{ display: "flex", gap: "0.35rem", alignItems: "center", flexWrap: "wrap" }}>
                  <span className="admin-meta">
                    {worksheetMembers.length} member(s) • Page {Math.min(worksheetPage, worksheetTotalPages)} of {worksheetTotalPages}
                  </span>
                  <button type="button" className="admin-btn admin-btn-ghost" onClick={() => setWorksheetPage(1)} disabled={worksheetPage <= 1}>First</button>
                  <button type="button" className="admin-btn admin-btn-ghost" onClick={() => setWorksheetPage((p) => Math.max(1, p - 1))} disabled={worksheetPage <= 1}>Prev</button>
                  <button type="button" className="admin-btn admin-btn-ghost" onClick={() => setWorksheetPage((p) => Math.min(worksheetTotalPages, p + 1))} disabled={worksheetPage >= worksheetTotalPages}>Next</button>
                  <button type="button" className="admin-btn admin-btn-ghost" onClick={() => setWorksheetPage(worksheetTotalPages)} disabled={worksheetPage >= worksheetTotalPages}>Last</button>
                </div>
              </div>
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      {activeWorksheetColumns.map((c) => {
                        const isSorted = worksheetSort.key === c.key;
                        return (
                          <th key={c.key}>
                            <button
                              type="button"
                              className="admin-btn admin-btn-ghost"
                              onClick={() => toggleWorksheetSort(c.key)}
                              title={`Sort by ${c.label}`}
                            >
                              {c.label}
                              {isSorted ? (worksheetSort.dir === "asc" ? " ▲" : " ▼") : ""}
                            </button>
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {worksheetPageRows.map((m) => {
                      const rowActive = current?._id === m._id;
                      return (
                        <tr
                          key={m._id}
                          onClick={() => {
                            const gi = members.findIndex((x) => x._id === m._id);
                            if (gi >= 0) setIndex(gi);
                            setActiveTab("Data Entry");
                          }}
                          style={{ cursor: "pointer", background: rowActive ? "rgba(194, 65, 12, 0.06)" : undefined }}
                        >
                          {activeWorksheetColumns.map((c) => {
                            if (c.key === "status") {
                              return (
                                <td key={c.key}>
                                  <span className={`admin-pill${m.status === "active" ? " ok" : ""}`}>{m.status}</span>
                                </td>
                              );
                            }
                            const v = c.get(m);
                            return (
                              <td key={c.key} style={{ fontWeight: 600 }}>{v || "—"}</td>
                            );
                          })}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {worksheetPageRows.length === 0 && (
                <p className="admin-meta" style={{ marginTop: "0.75rem" }}>No members match the current search/filter.</p>
              )}
              {activeWorksheetColumns.length === 0 && (
                <p className="admin-meta" style={{ marginTop: "0.75rem" }}>No columns selected. Use the Columns button to choose what to display.</p>
              )}
            </div>
          </div>
        )}

        {activeTab === "PRINT FULL RECORD" && (
          <div className="admin-workbench-data-entry">
            <div className="admin-card admin-workbench-section">
              <h2>Print Full Record</h2>
              <h3>Print Options</h3>
              <div className="admin-checkbox-grid">
                <label>
                  <input type="checkbox" checked={legacyBool("printIncludeContact")} onChange={(e) => setLegacy("printIncludeContact", e.target.checked)} disabled={!current} />
                  Include Contact Information
                </label>
                <label>
                  <input type="checkbox" checked={legacyBool("printIncludePayment")} onChange={(e) => setLegacy("printIncludePayment", e.target.checked)} disabled={!current} />
                  Include Payment History
                </label>
                <label>
                  <input type="checkbox" checked={legacyBool("printIncludeDelivery")} onChange={(e) => setLegacy("printIncludeDelivery", e.target.checked)} disabled={!current} />
                  Include Delivery History
                </label>
                <label>
                  <input type="checkbox" checked={legacyBool("printIncludeNotes")} onChange={(e) => setLegacy("printIncludeNotes", e.target.checked)} disabled={!current} />
                  Include Notes
                </label>
              </div>
              <div className="admin-actions-row">
                <button
                  type="button"
                  className="admin-btn admin-btn-primary"
                  disabled={!current}
                  onClick={() => {
                    if (!current) return;
                    openPrintPreview("Full Member Record", brandedShell("Full Member Record", `<pre>${escHtml(memberRecordText(current))}</pre>`), true);
                  }}
                >
                  Print Record
                </button>
                <button
                  type="button"
                  className="admin-btn"
                  disabled={!current}
                  onClick={() => {
                    if (!current) return;
                    openPrintPreview("Full Member Record Preview", brandedShell("Full Member Record Preview", `<pre>${escHtml(memberRecordText(current))}</pre>`));
                  }}
                >
                  Preview
                </button>
              </div>
            </div>
          </div>
        )}

        {activeTab === "RUN BACKUP" && (
          <div className="admin-workbench-data-entry">
            <div className="admin-card admin-workbench-section">
              <h2>Run Backup</h2>
              <h3>Database Backup</h3>
              <p className="admin-readonly-hint">Scheduled backups are environment-specific. Buttons mirror the legacy workbench; connect to your host backup flow when ready.</p>
              <div className="admin-form-grid">
                <label className="admin-form-span-2">Last Backup<input className="admin-input" value={legacyValue("backupLastAt")} onChange={(e) => setLegacy("backupLastAt", e.target.value)} placeholder="e.g. February 15, 2026 3:45 PM" /></label>
                <label className="admin-form-span-2">Backup Location<input className="admin-input" value={legacyValue("backupPath")} onChange={(e) => setLegacy("backupPath", e.target.value)} placeholder="/backups/…" /></label>
              </div>
              <div className="admin-actions-row">
                <button type="button" className="admin-btn admin-btn-primary" onClick={runBackupNow}>Run Backup Now</button>
                <button type="button" className="admin-btn" onClick={scheduleBackup}>Schedule Backup</button>
              </div>
              <h3>Backup History</h3>
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead><tr><th>Date</th><th>Size</th><th>Status</th></tr></thead>
                  <tbody>
                    {backupHistory.length === 0 ? (
                      <tr><td colSpan={3}>No backup events yet.</td></tr>
                    ) : (
                      backupHistory.map((b) => (
                        <tr key={b.id}>
                          <td>{new Date(b.at).toLocaleString()}</td>
                          <td>{b.sizeBytes ? `${(b.sizeBytes / 1024).toFixed(1)} KB` : "scheduled"}</td>
                          <td>{b.type === "manual" ? "Completed" : "Scheduled"}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {activeTab === "OIL CO FORM" && (
          <div className="admin-workbench-data-entry">
            <div className="admin-card admin-workbench-section">
              <h2>Oil Co Form</h2>
              <div className="admin-actions-row" style={{ marginBottom: "1rem" }}>
                <button type="button" className="admin-wb-btn admin-wb-btn-primary" onClick={startAddOilCo}>
                  Add Oil Company
                </button>
              </div>

              {(showAddOilCo || editingOilCo) && (
                <div className="admin-wb-panel" style={{ marginBottom: "1rem" }}>
                  <div className="admin-wb-panel-title">{editingOilCo ? "Edit Oil Company" : "Add Oil Company"}</div>
                  <div className="admin-form-grid-4">
                    <label className="admin-form-span-2">
                      Company Name *
                      <input
                        className="admin-input"
                        value={oilCoForm.name}
                        onChange={(e) => setOilCoForm((f) => ({ ...f, name: e.target.value }))}
                        placeholder="Enter company name"
                      />
                    </label>
                    <label>
                      Phone
                      <input
                        className="admin-input"
                        value={oilCoForm.contactPhone}
                        onChange={(e) => setOilCoForm((f) => ({ ...f, contactPhone: e.target.value }))}
                        placeholder="(555) 555-5555"
                      />
                    </label>
                    <label>
                      Email
                      <input
                        className="admin-input"
                        type="email"
                        value={oilCoForm.contactEmail}
                        onChange={(e) => setOilCoForm((f) => ({ ...f, contactEmail: e.target.value }))}
                        placeholder="contact@company.com"
                      />
                    </label>
                    <label className="admin-form-span-4 admin-note-field">
                      Notes
                      <textarea
                        className="admin-input admin-note-input"
                        value={oilCoForm.notes}
                        onChange={(e) => setOilCoForm((f) => ({ ...f, notes: e.target.value }))}
                        placeholder="Internal notes about this company..."
                      />
                    </label>
                  </div>
                  <div className="admin-actions-row" style={{ marginTop: "0.75rem" }}>
                    <button
                      type="button"
                      className="admin-wb-btn admin-wb-btn-success"
                      onClick={saveOilCompany}
                      disabled={!oilCoForm.name.trim()}
                    >
                      {editingOilCo ? "Update Company" : "Add Company"}
                    </button>
                    <button type="button" className="admin-wb-btn admin-wb-btn-secondary" onClick={cancelOilCoEdit}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}

              <h3>Oil Company Information</h3>
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead><tr><th>Code</th><th>Company Name</th><th>Phone</th><th>Contact</th><th>Actions</th></tr></thead>
                  <tbody>
                    {oilCompanies.map((oc) => (
                      <tr key={oc._id}>
                        <td>{oilCoDisplayCode(oc)}</td>
                        <td>{oc.name}</td>
                        <td>{oc.contactPhone || "—"}</td>
                        <td>{oc.contactEmail || "—"}</td>
                        <td>
                          <div style={{ display: "flex", gap: "0.5rem" }}>
                            <button
                              type="button"
                              className="admin-wb-btn admin-wb-btn-secondary"
                              style={{ fontSize: "0.7rem", padding: "0.2rem 0.5rem" }}
                              onClick={() => startEditOilCo(oc)}
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              className="admin-wb-btn admin-wb-btn-danger"
                              style={{ fontSize: "0.7rem", padding: "0.2rem 0.5rem" }}
                              onClick={() => deleteOilCompany(oc._id, oc.name)}
                            >
                              Delete
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {activeTab === "REFUND LETTER" && (
          <div className="admin-workbench-data-entry">
            <div className="admin-card admin-workbench-section">
              <h2>Refund Letter</h2>
              <h3>Generate Refund Letter</h3>
              <div className="admin-form-grid">
                <label>Member Name<input className="admin-input" value={legacyValue("refundMemberName")} onChange={(e) => setLegacy("refundMemberName", e.target.value)} placeholder={current ? `${current.firstName} ${current.lastName}` : ""} disabled={!current} /></label>
                <label>Refund Amount<input className="admin-input" value={legacyValue("refundAmount")} onChange={(e) => setLegacy("refundAmount", e.target.value)} disabled={!current} /></label>
                <label className="admin-form-span-2 admin-note-field">
                  Reason for Refund
                  <textarea className="admin-input admin-note-input" value={legacyValue("refundReason")} onChange={(e) => setLegacy("refundReason", e.target.value)} disabled={!current} />
                </label>
              </div>
              <p className="admin-readonly-hint" style={{ margin: "0 0 0.75rem" }}>
                Printed letters use the official letterhead. If you email this notice instead, use Preview Email to see the forest-green COOP banner format.
              </p>
              <div className="admin-actions-row">
                <button
                  type="button"
                  className="admin-btn admin-btn-primary"
                  disabled={!current}
                  onClick={() => {
                    if (!current) return;
                    const html = refundLetterHtml();
                    downloadText(`refund-letter-${current.memberNumber || current._id}-${fileNameStamp()}.html`, html, "text/html;charset=utf-8");
                    setActionMessage("Refund letter HTML generated.");
                  }}
                >
                  Generate Letter
                </button>
                <button
                  type="button"
                  className="admin-btn"
                  disabled={!current}
                  onClick={() => {
                    if (!current) return;
                    openPrintPreview("Refund Email Preview", wrapEmailPreview(plainTextToEmailMiddle(refundLetterBody())), false, false, "email");
                  }}
                >
                  Preview Email
                </button>
                <button
                  type="button"
                  className="admin-btn"
                  disabled={!current}
                  onClick={() => {
                    if (!current) return;
                    openPrintPreview("Refund Letter Preview", refundLetterHtml(), false, false, "letter");
                  }}
                >
                  Preview Letter
                </button>
              </div>
            </div>
          </div>
        )}

        {activeTab === "START DATE LETTER" && (
          <div className="admin-workbench-data-entry">
            <div className="admin-card admin-workbench-section">
              <h2>Start Date Letter</h2>
              <h3>Generate Start Date Letter</h3>
              <div className="admin-form-grid">
                <label>Member Name<input className="admin-input" value={legacyValue("startLetterMemberName")} onChange={(e) => setLegacy("startLetterMemberName", e.target.value)} placeholder={current ? `${current.firstName} ${current.lastName}` : ""} disabled={!current} /></label>
                <label>Start Date<input className="admin-input" value={legacyValue("startLetterStartDate")} onChange={(e) => setLegacy("startLetterStartDate", e.target.value)} disabled={!current} /></label>
              </div>
              <p className="admin-readonly-hint" style={{ margin: "0 0 0.75rem" }}>
                Printed letters use the official letterhead. If you email this notice instead, use Preview Email to see the forest-green COOP banner format.
              </p>
              <div className="admin-actions-row">
                <button
                  type="button"
                  className="admin-btn admin-btn-primary"
                  disabled={!current}
                  onClick={() => {
                    if (!current) return;
                    const html = startDateLetterHtml();
                    downloadText(`start-date-letter-${current.memberNumber || current._id}-${fileNameStamp()}.html`, html, "text/html;charset=utf-8");
                    setActionMessage("Start date letter HTML generated.");
                  }}
                >
                  Generate Letter
                </button>
                <button
                  type="button"
                  className="admin-btn"
                  disabled={!current}
                  onClick={() => {
                    if (!current) return;
                    openPrintPreview("Start Date Email Preview", wrapEmailPreview(plainTextToEmailMiddle(startDateLetterBody())), false, false, "email");
                  }}
                >
                  Preview Email
                </button>
                <button
                  type="button"
                  className="admin-btn"
                  disabled={!current}
                  onClick={() => {
                    if (!current) return;
                    openPrintPreview("Start Date Letter Preview", startDateLetterHtml(), false, false, "letter");
                  }}
                >
                  Preview Letter
                </button>
              </div>
            </div>
          </div>
        )}

        {activeTab === "Multiple Referral Letter" && (
          <div className="admin-workbench-data-entry">
            <div className="admin-card admin-workbench-section">
              <h2>Multiple Referral Letter</h2>
              <h3>Generate Multiple Referral Letters</h3>
              <p className="admin-readonly-hint">Select members from the list below (click rows on Members List or use current filter). Generation is not wired yet.</p>
              <label className="admin-form-span-2 admin-note-field">
                Select Members (preview)
                <textarea className="admin-input admin-note-input" readOnly value={members.slice(0, 8).map((m) => `${m.firstName} ${m.lastName}`).join("\n")} />
              </label>
              <div className="admin-actions-row">
                <button
                  type="button"
                  className="admin-btn admin-btn-primary"
                  onClick={() => {
                    const rows = filteredMembers.slice(0, 50);
                    const letters = rows
                      .map((m) =>
                        previewLetterHtml(
                          `Thank you for your referrals to Oil Co-op.\n\nMember #: ${m.memberNumber || "—"}`,
                          {
                            firstName: m.firstName,
                            lastName: m.lastName,
                            address: m.addressLine1,
                            cityStateZip: [m.city, m.state, m.postalCode].filter(Boolean).join(" "),
                          }
                        )
                      )
                      .join("<div style='page-break-after:always'></div>");
                    downloadText(`multiple-referral-letters-${fileNameStamp()}.html`, letters || brandedShell("Referral Letters", "<p>No members selected.</p>"), "text/html;charset=utf-8");
                    setActionMessage(`Generated ${rows.length} referral letter draft(s).`);
                  }}
                >
                  Generate Letters
                </button>
              </div>
            </div>
          </div>
        )}

        {activeTab === "Renewal Mailing" && (
          <div className="admin-workbench-data-entry">
            <div className="admin-card admin-workbench-section">
              <h2>Renewal Mailing</h2>
              <h3>Generate Renewal Mailing</h3>
              <div className="admin-form-grid">
                <label>
                  Billing Year
                  <select className="admin-input" value={legacyValue("renewalBillingYear") || String(new Date().getFullYear())} onChange={(e) => setLegacy("renewalBillingYear", e.target.value)}>
                    <option value={String(new Date().getFullYear())}>{new Date().getFullYear()}</option>
                    <option value={String(new Date().getFullYear() - 1)}>{new Date().getFullYear() - 1}</option>
                  </select>
                </label>
                <label>Mailing Date<input className="admin-input" value={legacyValue("renewalMailingDate")} onChange={(e) => setLegacy("renewalMailingDate", e.target.value)} /></label>
                <div className="admin-checkbox-grid">
                  <label>
                    <input type="checkbox" checked={legacyBool("renewalDueOnly")} onChange={(e) => setLegacy("renewalDueOnly", e.target.checked)} />
                    Include members due for renewal
                  </label>
                  <label>
                    <input type="checkbox" checked={legacyBool("renewalIncludeLifetime")} onChange={(e) => setLegacy("renewalIncludeLifetime", e.target.checked)} />
                    Include lifetime members
                  </label>
                </div>
              </div>
              <div className="admin-actions-row">
                <button
                  type="button"
                  className="admin-btn admin-btn-primary"
                  onClick={() => {
                    const rows = members.filter((m) => m.status === "active");
                    generateMembersCsv("Renewal Mailing", rows);
                  }}
                >
                  Generate Mailing
                </button>
                <button
                  type="button"
                  className="admin-btn"
                  onClick={() =>
                    openPrintPreview(
                      "Renewal Mailing List Preview",
                      brandedShell("Renewal Mailing List", `<p>Billing Year: ${escHtml(legacyValue("renewalBillingYear") || new Date().getFullYear())}</p><table><thead><tr><th>Member #</th><th>Name</th><th>Email</th><th>Status</th></tr></thead><tbody>${members
                        .filter((m) => m.status === "active")
                        .map((m) => `<tr><td>${m.memberNumber || "—"}</td><td>${m.firstName} ${m.lastName}</td><td>${m.email}</td><td>${m.status}</td></tr>`)
                        .join("")}</tbody></table>`)
                    )
                  }
                >
                  Preview List
                </button>
              </div>
            </div>
          </div>
        )}

        {activeTab === "Prospective Mailing" && (
          <div className="admin-workbench-data-entry">
            <div className="admin-card admin-workbench-section">
              <h2>Prospective Mailing</h2>
              <h3>Generate Prospective Member Mailing</h3>
              <div className="admin-form-grid">
                <label>Mailing Date<input className="admin-input" value={legacyValue("prospectiveMailingDate")} onChange={(e) => setLegacy("prospectiveMailingDate", e.target.value)} /></label>
                <label>
                  Target Audience
                  <select className="admin-input" value={legacyValue("prospectiveAudience") || "prospective"} onChange={(e) => setLegacy("prospectiveAudience", e.target.value)}>
                    <option value="prospective">Prospective Members</option>
                    <option value="inquiries">Recent Inquiries</option>
                    <option value="referrals">Referrals</option>
                  </select>
                </label>
              </div>
              <div className="admin-actions-row">
                <button
                  type="button"
                  className="admin-btn admin-btn-primary"
                  onClick={() => generateMembersCsv("Prospective Mailing", members.filter((m) => defaultWorkbenchMemberStatus(m) === "PROSPECTIVE"))}
                >
                  Generate Mailing
                </button>
                <button
                  type="button"
                  className="admin-btn"
                  onClick={() =>
                    openPrintPreview(
                      "Prospective Mailing List Preview",
                      brandedShell("Prospective Mailing List", `<table><thead><tr><th>Member #</th><th>Name</th><th>Email</th><th>City</th></tr></thead><tbody>${members
                        .filter((m) => defaultWorkbenchMemberStatus(m) === "PROSPECTIVE")
                        .map((m) => `<tr><td>${m.memberNumber || "—"}</td><td>${m.firstName} ${m.lastName}</td><td>${m.email}</td><td>${m.city || "—"}</td></tr>`)
                        .join("")}</tbody></table>`)
                    )
                  }
                >
                  Preview List
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
      <DeliveryHistoryModal
        open={deliveryHistoryOpen}
        onClose={() => setDeliveryHistoryOpen(false)}
        member={deliveryModalMember}
        deliveries={lazyDeliveryRows ?? []}
        searchableMembers={members}
        oilCompanyOptions={oilCompanies}
        propaneCompanyOptions={propaneCompanies}
        isDirty={formIsDirty}
        isSaving={isSaving}
        onSave={async () => {
          await saveCurrent();
        }}
        onMemberPatch={(p) => {
          setForm((prev) => {
            const lp: Record<string, unknown> = { ...(prev.legacyProfile || {}) };
            const next: WorkbenchFormState = { ...prev };
            if (p.firstName !== undefined) next.firstName = p.firstName;
            if (p.lastName !== undefined) next.lastName = p.lastName;
            if (p.oilCoCode !== undefined) lp.oilCoCode = p.oilCoCode;
            if (p.oilCompanyName !== undefined) lp.oilCompanyName = p.oilCompanyName;
            if (p.oilId !== undefined) lp.oilId = p.oilId;
            if (p.oilStatus !== undefined) lp.oilWorkbenchStatus = p.oilStatus;
            if (p.propCoCode !== undefined) lp.propCoCode = p.propCoCode;
            if (p.propaneCompanyName !== undefined) lp.propaneCompanyName = p.propaneCompanyName;
            if (p.propaneId !== undefined) lp.propaneId = p.propaneId;
            if (p.propaneStatus !== undefined) lp.propaneStatus = p.propaneStatus;
            if (p.deliveryHistory !== undefined) lp.deliveryHistory = p.deliveryHistory;
            if (p.delinquent !== undefined) lp.delinquent = p.delinquent;
            if (p.notPaidCurrentYr !== undefined) {
              lp.notPaidCurrentYr = p.notPaidCurrentYr;
              lp.notPaidCurrentYrManual = true;
            }
            if (p.nrdOil !== undefined) lp.nrdOil = p.nrdOil;
            if (p.nrdProp !== undefined) lp.nrdProp = p.nrdProp;
            next.legacyProfile = lp;
            formRef.current = next;
            return next;
          });
        }}
        onAddDelivery={
          current && token
            ? async (d) => {
                const r = await api<{ rows: DeliveryHistoryRow[] }>(
                  `/api/admin/deliveries/members/${current._id}`,
                  { method: "POST", token, body: JSON.stringify(d) }
                );
                applyDeliveryRows(r.rows);
                return r.rows;
              }
            : undefined
        }
        onUpdateDelivery={
          current && token
            ? async (rowId, d) => {
                const r = await api<{ rows: DeliveryHistoryRow[] }>(
                  `/api/admin/deliveries/members/${current._id}/${rowId}`,
                  { method: "PUT", token, body: JSON.stringify(d) }
                );
                applyDeliveryRows(r.rows);
                return r.rows;
              }
            : undefined
        }
        onDeleteDelivery={
          current && token
            ? async (rowId) => {
                const r = await api<{ rows: DeliveryHistoryRow[] }>(
                  `/api/admin/deliveries/members/${current._id}/${rowId}`,
                  { method: "DELETE", token }
                );
                applyDeliveryRows(r.rows);
                return r.rows;
              }
            : undefined
        }
      />

      <PaymentFindModal
        open={paymentFindOpen}
        onClose={() => setPaymentFindOpen(false)}
        members={members}
        token={token}
        oilCompanyOptions={oilCompanies}
        selectedMemberId={current?._id ?? null}
        onSelectMember={(id) => {
          selectMemberById(id);
          setPaymentFindOpen(false);
        }}
        onEmailResults={(rows) => {
          const ids = rows.map((m) => m._id);
          const meta: BulkAudienceMeta = {
            label: "Payment Find results",
            withEmail: rows.filter((m) => !isBlankContactEmail(m.email)).length,
          };
          sessionStorage.setItem(BULK_AUDIENCE_KEY, JSON.stringify({ ...meta, ids }));
          setBulkAudienceIds(ids);
          setBulkAudienceMeta(meta);
          setActiveTab("MAILINGS");
          setPaymentFindOpen(false);
          setActionMessage(`Loaded ${ids.length} found members as the mailing audience — compose your message and send.`);
        }}
        invoiceSeasonStart={invoiceSeasonStart}
        onInvoiceSeasonStartChange={setInvoiceSeasonStart}
        invoiceCopy={invoiceCopy}
        onInvoiceCopyChange={(patch) => setInvoiceCopy((prev) => ({ ...prev, ...patch }))}
        onGenerateInvoices={(rows, pastDue) => {
          generateInvoicesFor(rows as Member[], pastDue);
          setPaymentFindOpen(false);
        }}
      />

      {pendingMembershipChange && (
        <div className="admin-modal-overlay" onClick={() => setPendingMembershipChange(null)}>
          <div
            className="admin-modal-panel admin-confirm-panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby="membership-confirm-title"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id="membership-confirm-title">{pendingMembershipChange.title}</h2>
            <p>{pendingMembershipChange.message}</p>
            <div className="admin-confirm-actions">
              <button type="button" className="admin-wb-btn admin-wb-btn-secondary" onClick={() => setPendingMembershipChange(null)}>
                Cancel
              </button>
              <button type="button" className="admin-wb-btn admin-wb-btn-primary" autoFocus onClick={confirmMembershipChange}>
                Confirm
              </button>
            </div>
          </div>
        </div>
      )}

      {sameNameFinderOpen && (
        <div className="admin-modal-overlay" onClick={() => setSameNameFinderOpen(false)}>
          <div className="admin-modal-panel admin-same-name-panel" onClick={(e) => e.stopPropagation()}>
            <div className="admin-addprop-head">
              <div>
                <h2>Same name, different address</h2>
                <p>Open the account that should stay the primary, then use Grab on the other addresses.</p>
              </div>
              <button type="button" className="admin-btn admin-btn-ghost" onClick={() => setSameNameFinderOpen(false)} aria-label="Close">✕</button>
            </div>
            {sameNameFinderError && <p className="admin-error">{sameNameFinderError}</p>}
            {sameNameFinderLoading ? (
              <p className="admin-meta">Searching membership…</p>
            ) : sameNameGroups.length === 0 ? (
              <p className="admin-meta">No unlinked accounts share a name at a different address.</p>
            ) : (
              <div className="admin-same-name-list">
                {sameNameGroups.map((group) => (
                  <section key={group.name} className="admin-same-name-group">
                    <h3>{group.name}</h3>
                    {group.records.map((row) => {
                      const addr = [row.addressLine1, row.city, row.state, row.postalCode].filter(Boolean).join(", ") || "No address";
                      return (
                        <button
                          key={row._id}
                          type="button"
                          className="admin-wb-property-link"
                          onClick={() => {
                            selectMemberById(row._id);
                            setSameNameFinderOpen(false);
                          }}
                        >
                          <span className="admin-wb-property-link-label">
                            {row.linkedPropertyCount > 0 ? "Primary" : "Account"} · {displayMemberId(row.memberNumber)}
                          </span>
                          <span className="admin-wb-property-link-addr">{addr}</span>
                        </button>
                      );
                    })}
                  </section>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {showAddProperty && current && (() => {
        const ownerName = `${addPropertyOwner?.firstName ?? ""} ${addPropertyOwner?.lastName ?? ""}`.trim();
        const ownerInitials =
          `${addPropertyOwner?.firstName?.[0] ?? ""}${addPropertyOwner?.lastName?.[0] ?? ""}`.toUpperCase() || "•";
        // Suppress the synthetic placeholder addresses (…@oilcoop.local) — they're
        // system-generated, not a real contact email.
        const rawEmail = addPropertyOwner?.email ?? "";
        const ownerEmail = rawEmail && !/\.local$/i.test(rawEmail) ? rawEmail : "";
        const ownerPhone = addPropertyOwner?.phone ? formatPhoneValue(addPropertyOwner.phone) : "";
        const contact = [ownerEmail, ownerPhone].filter(Boolean).join(" · ") || "No contact on file";
        return (
          <div
            className="admin-modal-overlay admin-addprop-overlay"
            onClick={() => {
              if (!addingProperty) setShowAddProperty(false);
            }}
          >
            <div className="admin-modal-panel admin-addprop-panel" onClick={(e) => e.stopPropagation()}>
              <div className="admin-addprop-head">
                <div>
                  <h2>Add property</h2>
                  <p>Creates a free/lifetime property linked to this membership. Annual dues stay on the primary property.</p>
                </div>
                <button
                  type="button"
                  className="admin-btn admin-btn-ghost admin-addprop-close"
                  onClick={() => setShowAddProperty(false)}
                  disabled={addingProperty}
                  aria-label="Close"
                >
                  ✕
                </button>
              </div>

              <div className="admin-addprop-owner">
                <div className="admin-addprop-avatar" aria-hidden="true">{ownerInitials}</div>
                <div className="admin-addprop-owner-body">
                  <div className="admin-addprop-owner-top">
                    <span className="admin-addprop-owner-name">{ownerName || "Unknown owner"}</span>
                    <span className="admin-addprop-chip">Carried over</span>
                  </div>
                  <div className="admin-addprop-owner-contact">{contact}</div>
                </div>
              </div>

              <div className="admin-addprop-fields">
                <label className="admin-addprop-field">
                  <span>Street address</span>
                  <input
                    className="admin-input"
                    autoFocus={!grabberFocus}
                    value={newPropAddress.addressLine1}
                    placeholder="123 Main St"
                    onChange={(e) => setNewPropAddress((p) => ({ ...p, addressLine1: e.target.value }))}
                  />
                </label>
                <label className="admin-addprop-field">
                  <span>
                    Apt / Unit <span className="admin-optional">(optional)</span>
                  </span>
                  <input
                    className="admin-input"
                    value={newPropAddress.addressLine2}
                    onChange={(e) => setNewPropAddress((p) => ({ ...p, addressLine2: e.target.value }))}
                  />
                </label>
                <div className="admin-addprop-grid">
                  <label className="admin-addprop-field">
                    <span>City</span>
                    <input
                      className="admin-input"
                      value={newPropAddress.city}
                      onChange={(e) => setNewPropAddress((p) => ({ ...p, city: e.target.value }))}
                    />
                  </label>
                  <label className="admin-addprop-field">
                    <span>State</span>
                    <input
                      className="admin-input"
                      value={newPropAddress.state}
                      onChange={(e) => setNewPropAddress((p) => ({ ...p, state: e.target.value }))}
                    />
                  </label>
                  <label className="admin-addprop-field">
                    <span>ZIP</span>
                    <input
                      className="admin-input"
                      value={newPropAddress.postalCode}
                      onChange={(e) => setNewPropAddress((p) => ({ ...p, postalCode: e.target.value }))}
                    />
                  </label>
                </div>
              </div>

              <div className="admin-addprop-divider">
                <span>Grabber — or link an existing member record</span>
              </div>

              <div className="admin-addprop-adopt">
                <p className="admin-addprop-adopt-hint">
                  Search the full membership list and attach that address as an additional free property under this membership.
                </p>
                <div className="admin-toolbar" style={{ marginBottom: "0.5rem" }}>
                  <input
                    className="admin-input"
                    placeholder="Search by name, member #, or address…"
                    value={adoptPropertyQuery}
                    autoFocus={grabberFocus}
                    onChange={(e) => { setAdoptPropertyQuery(e.target.value); setAdoptPropertyError(""); }}
                    disabled={adoptingProperty}
                    style={{ flex: 1 }}
                  />
                </div>
                {adoptPropertyError && (
                  <p className="admin-error" style={{ marginBottom: "0.5rem" }}>{adoptPropertyError}</p>
                )}
                {adoptPropertyQuery.trim().length >= 2 && (
                  <div className="admin-table-wrap" style={{ maxHeight: "200px", overflowY: "auto" }}>
                    <table className="admin-table">
                      <tbody>
                        {(() => {
                          const alreadyLinkedIds = new Set(propertyGroup.map((p) => p._id));
                          const matches = adoptMatches
                            .filter((m) => m._id !== current?._id && !alreadyLinkedIds.has(m._id) && !m.primaryMemberId)
                            .slice(0, 25);
                          if (adoptSearchLoading && matches.length === 0) {
                            return <tr><td className="admin-meta">Searching all members…</td></tr>;
                          }
                          if (matches.length === 0) {
                            return <tr><td className="admin-meta">No unlinked members match</td></tr>;
                          }
                          return matches.map((m) => (
                            <tr
                              key={m._id}
                              style={{ cursor: adoptingProperty ? "default" : "pointer" }}
                              onClick={() => { if (!adoptingProperty) void adoptExistingProperty(m); }}
                            >
                              <td style={{ fontWeight: 600 }}>{`${m.firstName} ${m.lastName}`.trim()}</td>
                              <td>{m.memberNumber || "—"}</td>
                              <td>{[m.addressLine1, m.city, m.state].filter(Boolean).join(", ") || "—"}</td>
                            </tr>
                          ));
                        })()}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div className="admin-addprop-actions">
                <button
                  type="button"
                  className="admin-btn admin-btn-ghost"
                  onClick={() => { setShowAddProperty(false); setAdoptPropertyQuery(""); setAdoptPropertyError(""); }}
                  disabled={addingProperty || adoptingProperty}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="admin-btn admin-btn-primary"
                  disabled={addingProperty || adoptingProperty}
                  onClick={() => void submitAddProperty(newPropAddress)}
                >
                  {addingProperty ? "Adding…" : "Add new property"}
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
