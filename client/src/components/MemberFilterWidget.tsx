import { useEffect, useMemo, useRef, useState } from "react";
import { parseLegacyYes } from "../utils/legacyProfile";
import { mailInvoiceIsOn } from "../utils/mailInvoice";
import {
  namesLooselyMatch,
  oilCompanyAliases,
  oilCompanyCodeFromNotes,
} from "../utils/oilCompanyCodes";

export type FilterFieldType = "text" | "number" | "date" | "boolean" | "enum" | "ref";

export type FilterOperator =
  | "contains"
  | "equals"
  | "starts_with"
  | "is_empty"
  | "is_not_empty"
  | "before"
  | "after"
  | "on"
  | "is_true"
  | "is_false"
  | "is"
  | "is_not"
  | "gt"
  | "gte"
  | "lt"
  | "lte";

export type FilterFieldOption = { value: string; label: string; code?: string };

export type FilterFieldDef = {
  key: string;
  label: string;
  type: FilterFieldType;
  group: string;
  options?: FilterFieldOption[];
};

export type MemberFilter = {
  id: string;
  field: string;
  operator: FilterOperator;
  value: string;
};

export const STATIC_FILTER_FIELDS: FilterFieldDef[] = [
  // Identity
  { key: "memberNumber", label: "Member #", type: "text", group: "Identity" },
  { key: "firstName", label: "First Name", type: "text", group: "Identity" },
  { key: "lastName", label: "Last Name", type: "text", group: "Identity" },
  { key: "legacyProfile.standardMembership", label: "Standard Membership", type: "boolean", group: "Identity" },
  { key: "legacyProfile.seniorMember", label: "Senior Member", type: "boolean", group: "Identity" },
  { key: "legacyProfile.lowVolume", label: "Low Volume", type: "boolean", group: "Identity" },
  { key: "legacyProfile.waiveFeeLifetime", label: "Lifetime Member", type: "boolean", group: "Identity" },
  { key: "legacyProfile.newMemberDt", label: "New Member Date", type: "date", group: "Identity" },
  { key: "legacyProfile.originalStartDate", label: "Original Start Date", type: "date", group: "Identity" },

  // Address
  { key: "addressLine1", label: "Address 1", type: "text", group: "Address" },
  { key: "legacyProfile.mailAddr", label: "Has Mailing Address", type: "boolean", group: "Address" },
  { key: "legacyProfile.callBack", label: "Call Back", type: "boolean", group: "Status" },
  { key: "legacyProfile.aptNo1", label: "Apt No", type: "text", group: "Address" },
  { key: "city", label: "Town / City", type: "text", group: "Address" },
  { key: "state", label: "State", type: "text", group: "Address" },
  { key: "postalCode", label: "Zip", type: "text", group: "Address" },

  // Contact
  { key: "phone", label: "Phone 1", type: "text", group: "Contact" },
  { key: "legacyProfile.phone2", label: "Phone 2", type: "text", group: "Contact" },
  { key: "legacyProfile.phone3", label: "Phone 3", type: "text", group: "Contact" },
  { key: "email", label: "Email", type: "text", group: "Contact" },
  { key: "legacyProfile.email2", label: "Email 2", type: "text", group: "Contact" },
  { key: "legacyProfile.emailOptOut", label: "Opted Out", type: "boolean", group: "Contact" },
  { key: "legacyProfile.mailInvoice", label: "Mail Invoice", type: "boolean", group: "Contact" },

  // Status & Workflow
  {
    key: "legacyProfile.howJoined",
    label: "How Joined",
    type: "enum",
    group: "Status",
    options: [
      { value: "WEB", label: "Web" },
      { value: "PHONE", label: "Phone" },
      { value: "EVENT", label: "Event" },
      { value: "MAIL", label: "Mail" },
    ],
  },
  {
    key: "legacyProfile.referralSource",
    label: "Referral Source",
    type: "enum",
    group: "Status",
    options: [
      { value: "CCAG", label: "CCAG" },
      { value: "MEMBER", label: "MEMBER" },
      { value: "OTHER", label: "OTHER" },
    ],
  },
  { key: "referralCount", label: "Total Referred", type: "number", group: "Status" },
  { key: "renewalOnHold", label: "Renewal On Hold", type: "boolean", group: "Status" },

  // Oil
  { key: "activeOilOrPropane", label: "Active Oil or Propane", type: "boolean", group: "Oil" },
  { key: "oilCompanyId._id", label: "Oil Company", type: "ref", group: "Oil" },
  { key: "legacyProfile.oilId", label: "Oil ID", type: "text", group: "Oil" },
  { key: "legacyProfile.oilStartDate", label: "Oil Start Date", type: "date", group: "Oil" },
  {
    key: "legacyProfile.oilWorkbenchStatus",
    label: "Oil Status",
    type: "enum",
    group: "Oil",
    options: [
      { value: "ACTIVE", label: "Active" },
      { value: "INACTIVE", label: "Inactive" },
      { value: "PROSPECTIVE", label: "Prospective" },
      { value: "RESIDENT", label: "Resident" },
      { value: "NO OIL", label: "No Oil" },
      { value: "UNKNOWN", label: "Unknown" },
    ],
  },

  // Propane
  { key: "legacyProfile.propaneCompanyName", label: "Propane Company", type: "ref", group: "Propane" },
  { key: "legacyProfile.propaneId", label: "Propane ID", type: "text", group: "Propane" },
  {
    key: "legacyProfile.propaneStatus",
    label: "Propane Status",
    type: "enum",
    group: "Propane",
    options: [
      { value: "ACTIVE", label: "Active" },
      { value: "INACTIVE", label: "Inactive" },
      { value: "PROSPECTIVE", label: "Prospective" },
      { value: "RESIDENT", label: "Resident" },
      { value: "NO PROPANE", label: "No Propane" },
      { value: "UNKNOWN", label: "Unknown" },
    ],
  },
  { key: "legacyProfile.propaneStartDate", label: "Propane Start Date", type: "date", group: "Propane" },

  // Delivery & NRD
  { key: "legacyProfile.nrdOil", label: "NRD-Oil", type: "boolean", group: "Delivery" },
  { key: "legacyProfile.nrdProp", label: "NRD-Prop", type: "boolean", group: "Delivery" },
  { key: "legacyProfile.deliveryHistory", label: "Delivery History", type: "boolean", group: "Delivery" },

  // Electric
  {
    key: "legacyProfile.electricStatus",
    label: "Electric Status",
    type: "enum",
    group: "Electric",
    options: [
      { value: "ELECTRIC", label: "Electric" },
      { value: "PENDING", label: "Pending" },
      { value: "INTERESTED", label: "Interested" },
      { value: "UNKNOWN", label: "Unknown" },
      { value: "DROPPED", label: "Dropped" },
    ],
  },
  { key: "legacyProfile.electricStartDate", label: "Electric Start Date", type: "date", group: "Electric" },
  { key: "legacyProfile.electricSignUpDate", label: "Electric Sign Up Date", type: "date", group: "Electric" },
  { key: "legacyProfile.electricAccountNumber", label: "Electric Account #", type: "text", group: "Electric" },
  { key: "legacyProfile.notPaidCurrent", label: "Not Paid Current", type: "boolean", group: "Electric" },
  { key: "legacyProfile.notPaidCurrentYr", label: "Not Paid Current Year", type: "boolean", group: "Status" },
  { key: "legacyProfile.delinquent", label: "Delinquent", type: "boolean", group: "Electric" },

  // Solar
  { key: "legacyProfile.solorReferralSentDate", label: "Solar Referral Sent Date", type: "date", group: "Solar" },
  { key: "legacyProfile.solorNotes", label: "Solar Notes", type: "text", group: "Solar" },
  { key: "legacyProfile.solorPanels", label: "Solar Panels", type: "text", group: "Solar" },
  {
    key: "legacyProfile.solorPaid",
    label: "Solar Paid",
    type: "enum",
    group: "Solar",
    options: [
      { value: "YES", label: "Yes" },
      { value: "NO", label: "No" },
    ],
  },
  { key: "legacyProfile.solorDatePaid", label: "Solar Date Paid", type: "date", group: "Solar" },

  // Energy Audit
  { key: "legacyProfile.energyAuditReferralDate", label: "Energy Audit Referral Date", type: "date", group: "Energy Audit" },
  { key: "legacyProfile.energyAuditNotes", label: "Energy Audit Notes", type: "text", group: "Energy Audit" },
  { key: "legacyProfile.energyAuditDatePaid", label: "Energy Audit Date Paid", type: "date", group: "Energy Audit" },

  // Insurance
  { key: "legacyProfile.insuranceAuditReferralDate", label: "Insurance Referral Date", type: "date", group: "Insurance" },
  { key: "legacyProfile.insuranceAuditNotes", label: "Insurance Notes", type: "text", group: "Insurance" },
  { key: "legacyProfile.insuranceDatePaid", label: "Insurance Date Paid", type: "date", group: "Insurance" },

  // Misc
  { key: "notes", label: "Notes", type: "text", group: "Misc" },
];

export function buildFilterFields(
  oilCompanies: { _id: string; name: string; active?: boolean; notes?: string }[]
): FilterFieldDef[] {
  return STATIC_FILTER_FIELDS.map((f) => {
    if (f.key === "oilCompanyId._id") {
      return {
        ...f,
        options: oilCompanies.map((oc) => ({
          value: oc._id,
          label: oc.active === false ? `${oc.name} (inactive)` : oc.name,
          code: oilCompanyCodeFromNotes(oc.notes),
        })),
      };
    }
    if (f.key === "legacyProfile.propaneCompanyName") {
      return {
        ...f,
        options: oilCompanies.map((oc) => ({
          value: oc.name,
          label: oc.active === false ? `${oc.name} (inactive)` : oc.name,
        })),
      };
    }
    return f;
  });
}

export function operatorsForType(type: FilterFieldType): FilterOperator[] {
  switch (type) {
    case "text":
      return ["contains", "equals", "starts_with", "is_empty", "is_not_empty"];
    case "number":
      return ["equals", "gte", "lte", "gt", "lt"];
    case "date":
      return ["on", "before", "after", "is_empty", "is_not_empty"];
    case "boolean":
      return ["is_true", "is_false"];
    case "enum":
      return ["is", "is_not", "is_empty", "is_not_empty"];
    case "ref":
      return ["is", "is_not", "is_empty", "is_not_empty"];
  }
}

export function operatorLabel(op: FilterOperator): string {
  switch (op) {
    case "contains": return "contains";
    case "equals": return "equals";
    case "starts_with": return "starts with";
    case "is_empty": return "is empty";
    case "is_not_empty": return "is not empty";
    case "before": return "before";
    case "after": return "after";
    case "on": return "on";
    case "is_true": return "is checked";
    case "is_false": return "is unchecked";
    case "is": return "is";
    case "is_not": return "is not";
    case "gt": return "greater than";
    case "gte": return "at least";
    case "lt": return "less than";
    case "lte": return "at most";
  }
}

function getValueAtPath(member: Record<string, unknown>, path: string): unknown {
  const parts = path.split(".");
  let cur: unknown = member;
  for (const part of parts) {
    if (cur && typeof cur === "object") {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

function asRefId(raw: unknown): string {
  if (raw == null || raw === "") return "";
  if (typeof raw === "string" || typeof raw === "number") return String(raw).trim();
  if (typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    if (o._id != null) return asRefId(o._id);
    if (o.id != null) return asRefId(o.id);
  }
  return String(raw).trim();
}

function asRefName(raw: unknown): string {
  if (raw && typeof raw === "object" && "name" in (raw as object)) {
    return String((raw as { name?: unknown }).name || "").trim();
  }
  return "";
}

function matchesText(value: unknown, operator: FilterOperator, target: string): boolean {
  const text = isEmptyValue(value) ? "" : String(value).toLowerCase().trim();
  if (operator === "contains") return target ? text.includes(target) : true;
  if (operator === "equals") return text === target;
  if (operator === "starts_with") return target ? text.startsWith(target) : true;
  return false;
}

function oilCompanyIdentity(member: Record<string, unknown>): { id: string; names: string[]; codes: string[] } {
  const oc = member.oilCompanyId;
  const lp =
    member.legacyProfile && typeof member.legacyProfile === "object"
      ? (member.legacyProfile as Record<string, unknown>)
      : {};
  const names = [asRefName(oc), String(lp.oilCompanyName || "")]
    .map((n) => n.trim())
    .filter(Boolean);
  const codes = [String(lp.oilCoRaw || "")]
    .map((n) => n.trim())
    .filter(Boolean);
  return { id: asRefId(oc), names, codes };
}

function isEmptyValue(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v === "string") return v.trim() === "";
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === "object") return Object.keys(v as object).length === 0;
  return false;
}

/** Same rule as the member-list query: blank, whitespace, or an import placeholder. */
export function isBlankContactEmail(value: unknown): boolean {
  if (isEmptyValue(value)) return true;
  const text = String(value).trim().toLowerCase();
  if (/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i.test(text) && !text.endsWith(".local") && !text.includes("@import.")) {
    return false;
  }
  return text.includes("@import.") || text.endsWith(".local") || !text;
}

/** Login email is unique, so a shared Approach address may live only on emailRaw or email 2. */
function memberHasNoContactEmail(member: Record<string, unknown>): boolean {
  const lp = member.legacyProfile && typeof member.legacyProfile === "object"
    ? (member.legacyProfile as Record<string, unknown>)
    : {};
  return [member.email, lp.email2, lp.emailRaw].every((value) => isBlankContactEmail(value));
}

/** Calendar day as YYYY-MM-DD. Date-only strings stay on that day in every timezone. */
function calendarDay(v: unknown): string {
  if (v == null || v === "") return "";
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, "0");
    const d = String(v.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const slash = s.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})$/);
  if (slash) {
    const month = Number(slash[1]);
    const day = Number(slash[2]);
    let year = Number(slash[3]);
    if (year < 100) year += year >= 50 ? 1900 : 2000;
    if (month < 1 || month > 12 || day < 1 || day > 31 || year < 1900 || year > 2200) return "";
    return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }
  const parsed = new Date(s);
  if (Number.isNaN(parsed.getTime())) return "";
  const y = parsed.getFullYear();
  if (y < 1900 || y > 2200) return "";
  return `${String(y).padStart(4, "0")}-${String(parsed.getMonth() + 1).padStart(2, "0")}-${String(parsed.getDate()).padStart(2, "0")}`;
}

function asFilterBool(raw: unknown): boolean {
  if (raw === true || raw === 1) return true;
  if (raw === false || raw === 0 || raw == null) return false;
  return parseLegacyYes(raw);
}

function normEnum(value: unknown): string {
  return String(value ?? "").trim().toUpperCase().replace(/\s+/g, " ");
}

/** Oil status radio is ACTIVE, or the propane status radio is ACTIVE. */
export function memberHasActiveOilOrPropane(member: Record<string, unknown>): boolean {
  const lp =
    member.legacyProfile && typeof member.legacyProfile === "object"
      ? (member.legacyProfile as Record<string, unknown>)
      : {};
  return normEnum(lp.oilWorkbenchStatus) === "ACTIVE" || normEnum(lp.propaneStatus) === "ACTIVE";
}

export function evaluateFilter(
  member: Record<string, unknown>,
  filter: MemberFilter,
  field: FilterFieldDef | undefined
): boolean {
  if (!field) return true;
  if (filter.field === "activeOilOrPropane") {
    const on = memberHasActiveOilOrPropane(member);
    if (filter.operator === "is_true") return on;
    if (filter.operator === "is_false") return !on;
    return false;
  }
  if (filter.field === "legacyProfile.mailInvoice") {
    const lp =
      member.legacyProfile && typeof member.legacyProfile === "object"
        ? (member.legacyProfile as Record<string, unknown>)
        : {};
    const on = mailInvoiceIsOn(member.email, lp);
    if (filter.operator === "is_true") return on;
    if (filter.operator === "is_false") return !on;
    return false;
  }
  let raw = getValueAtPath(member, filter.field);
  if (filter.field === "legacyProfile.waiveFeeLifetime" && !asFilterBool(raw)) {
    raw = member.lifetimeAnnualFeeWaived;
  }
  if (filter.field === "legacyProfile.deliveryHistory") {
    const rows = getValueAtPath(member, "legacyProfile.deliveryHistoryRows");
    if (member.deliveryHistoryHasRows === true || (Array.isArray(rows) && rows.length > 0)) {
      raw = true;
    }
  }
  if (filter.field === "oilCompanyId._id") {
    const { id, names, codes } = oilCompanyIdentity(member);
    raw = id || names[0] || codes[0] || "";
  }
  if (filter.field === "city") {
    const cities = [raw, getValueAtPath(member, "legacyProfile.mailCity")];
    const emptyCities = cities.every((v) => isEmptyValue(v));
    if (filter.operator === "is_empty") return emptyCities;
    if (filter.operator === "is_not_empty") return !emptyCities;
    const target = (filter.value || "").toLowerCase().trim();
    return cities.some((v) => matchesText(v, filter.operator, target));
  }
  const empty = filter.field === "email" ? memberHasNoContactEmail(member) : isEmptyValue(raw);

  if (filter.operator === "is_empty") return empty;
  if (filter.operator === "is_not_empty") return !empty;

  switch (field.type) {
    case "text": {
      const target = (filter.value || "").toLowerCase().trim();
      return matchesText(raw, filter.operator, target);
    }
    case "number": {
      const target = Number(String(filter.value).trim());
      if (filter.value === "" || Number.isNaN(target)) return true;
      const value = empty ? 0 : Number(raw);
      if (Number.isNaN(value)) return false;
      if (filter.operator === "equals") return value === target;
      if (filter.operator === "gt") return value > target;
      if (filter.operator === "gte") return value >= target;
      if (filter.operator === "lt") return value < target;
      if (filter.operator === "lte") return value <= target;
      return false;
    }
    case "boolean": {
      const truthy = asFilterBool(raw);
      if (filter.operator === "is_true") return truthy;
      if (filter.operator === "is_false") return !truthy;
      return false;
    }
    case "enum":
    case "ref": {
      if (filter.field === "oilCompanyId._id") {
        const { id, names, codes } = oilCompanyIdentity(member);
        const selectedId = String(filter.value || "").trim();
        const selectedOpt = (field.options || []).find((o) => o.value === selectedId);
        const selectedName = (selectedOpt?.label || "").replace(/\s*\(inactive\)\s*$/i, "").trim();
        const relatedOpts = (field.options || []).filter((o) => {
          const label = o.label.replace(/\s*\(inactive\)\s*$/i, "").trim();
          return (
            o.value === selectedId ||
            (selectedName && namesLooselyMatch(label, selectedName)) ||
            Boolean(selectedOpt?.code && o.code && selectedOpt.code.toLowerCase() === o.code.toLowerCase())
          );
        });
        const relatedIds = new Set(relatedOpts.map((o) => o.value.toLowerCase()));
        const relatedNames = relatedOpts.map((o) => o.label.replace(/\s*\(inactive\)\s*$/i, "").trim());
        const extraCodes = relatedOpts.map((o) => o.code || "").filter(Boolean);
        const aliases = oilCompanyAliases(selectedName, extraCodes);
        const matched =
          Boolean(selectedId && id && id.toLowerCase() === selectedId.toLowerCase()) ||
          Boolean(selectedId && id && relatedIds.has(id.toLowerCase())) ||
          names.some((n) => [...relatedNames, ...aliases.names].some((rn) => namesLooselyMatch(n, rn))) ||
          codes.some((c) => aliases.codes.some((rc) => c.toLowerCase() === rc.toLowerCase()));
        if (filter.operator === "is") return matched;
        if (filter.operator === "is_not") return !matched;
        return false;
      }
      let text = empty ? "" : String(raw);
      // For howJoined, fall back to signedUpVia for members who lack a legacyProfile value
      if (!text && filter.field === "legacyProfile.howJoined") {
        const via = String(getValueAtPath(member, "signedUpVia") || "").toUpperCase().trim();
        if (via === "WEB") text = "WEB";
        else if (via === "PHONE") text = "PHONE";
      }
      const left = normEnum(text);
      const right = normEnum(filter.value);
      if (filter.field === "legacyProfile.howJoined") {
        const howJoinedAliases: Record<string, string> = {
          WEB: "WEB",
          WEBSITE: "WEB",
          "WEB SITE": "WEB",
          ONLINE: "WEB",
          PHONE: "PHONE",
          TELEPHONE: "PHONE",
          CALL: "PHONE",
          EVENT: "EVENT",
          MAIL: "MAIL",
          MAILING: "MAIL",
        };
        const mapped = howJoinedAliases[left] || left;
        if (filter.operator === "is") return mapped === right;
        if (filter.operator === "is_not") return mapped !== right;
        return false;
      }
      if (filter.operator === "is") return left === right;
      if (filter.operator === "is_not") return left !== right;
      return false;
    }
    case "date": {
      const target = calendarDay(filter.value);
      if (!target) return true;
      const value = calendarDay(raw);
      if (!value) return false;
      if (filter.operator === "on") return value === target;
      if (filter.operator === "before") return value < target;
      if (filter.operator === "after") return value > target;
      return false;
    }
  }
}

export function filterSummary(filter: MemberFilter, field: FilterFieldDef | undefined): string {
  if (!field) return "Unknown";
  const opLabel = operatorLabel(filter.operator);
  const noValueOps: FilterOperator[] = ["is_empty", "is_not_empty", "is_true", "is_false"];
  if (noValueOps.includes(filter.operator)) return `${field.label} ${opLabel}`;
  if ((field.type === "enum" || field.type === "ref") && field.options) {
    const opt = field.options.find((o) => o.value === filter.value);
    return `${field.label} ${opLabel} ${opt ? opt.label : filter.value}`;
  }
  return `${field.label} ${opLabel} "${filter.value}"`;
}

export function encodeFilters(filters: MemberFilter[]): string {
  if (filters.length === 0) return "";
  return JSON.stringify(filters.map(({ field, operator, value }) => [field, operator, value]));
}

/**
 * Fields the members list API applies in Mongo. Every workbench filter is
 * handled there so a search is not limited to the 200 most recent records.
 * Keep this in sync with server/src/utils/memberListFilters.ts.
 */
export function serverHandlesFilter(filter: MemberFilter): boolean {
  return STATIC_FILTER_FIELDS.some((field) => field.key === filter.field);
}

export function decodeFilters(encoded: string): MemberFilter[] {
  if (!encoded) return [];
  try {
    const parsed = JSON.parse(encoded);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((entry, idx): MemberFilter | null => {
        if (!Array.isArray(entry) || entry.length < 3) return null;
        const [field, operator, value] = entry as [unknown, unknown, unknown];
        if (typeof field !== "string" || typeof operator !== "string") return null;
        return {
          id: `${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
          field,
          operator: operator as FilterOperator,
          value: typeof value === "string" ? value : "",
        };
      })
      .filter((f): f is MemberFilter => f !== null);
  } catch {
    return [];
  }
}

const PINNED_FIELDS_STORAGE_KEY = "admin-wb-pinned-fields";

export function loadPinnedFieldKeys(): string[] {
  try {
    const raw = localStorage.getItem(PINNED_FIELDS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function savePinnedFieldKeys(keys: string[]): void {
  try {
    localStorage.setItem(PINNED_FIELDS_STORAGE_KEY, JSON.stringify(keys));
  } catch {
    // ignore
  }
}

function makeFilterId(): string {
  return `f-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

type Props = {
  filters: MemberFilter[];
  onFiltersChange: (next: MemberFilter[]) => void;
  fields: FilterFieldDef[];
};

type FieldPickerProps = {
  value: string;
  onChange: (next: string) => void;
  fields: FilterFieldDef[];
  groups: string[];
  pinnedFields: FilterFieldDef[];
  pinnedFieldKeys: string[];
  onTogglePin: (key: string) => void;
};

function FieldPicker({
  value,
  onChange,
  fields,
  groups,
  pinnedFields,
  pinnedFieldKeys,
  onTogglePin,
}: FieldPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [menuPos, setMenuPos] = useState<{ top: number; left: number; width: number } | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const current = fields.find((x) => x.key === value);

  useEffect(() => {
    if (!open) return;
    function updatePos() {
      const t = toggleRef.current;
      if (!t) return;
      const r = t.getBoundingClientRect();
      const desiredWidth = Math.max(320, r.width);
      const maxLeft = window.innerWidth - desiredWidth - 8;
      setMenuPos({
        top: r.bottom + 4,
        left: Math.max(8, Math.min(r.left, maxLeft)),
        width: desiredWidth,
      });
    }
    updatePos();
    window.addEventListener("scroll", updatePos, true);
    window.addEventListener("resize", updatePos);
    return () => {
      window.removeEventListener("scroll", updatePos, true);
      window.removeEventListener("resize", updatePos);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node;
      if (toggleRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  const q = query.trim().toLowerCase();
  const matches = (def: FilterFieldDef) =>
    !q ||
    def.label.toLowerCase().includes(q) ||
    def.group.toLowerCase().includes(q) ||
    def.key.toLowerCase().includes(q);

  return (
    <div className="admin-wb-field-picker">
      <button
        ref={toggleRef}
        type="button"
        className="admin-wb-field-picker-toggle"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="admin-wb-field-picker-toggle-label">
          {current ? current.label : "Select field…"}
        </span>
        <span className="admin-wb-field-picker-toggle-caret" aria-hidden="true">▾</span>
      </button>
      {open && menuPos && (
        <div
          ref={menuRef}
          className="admin-wb-field-picker-menu"
          style={{ top: menuPos.top, left: menuPos.left, width: menuPos.width }}
        >
          <div className="admin-wb-field-picker-search">
            <input
              type="search"
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search fields…"
            />
          </div>
          <div className="admin-wb-field-picker-list">
            {pinnedFields.length > 0 && (
              <div className="admin-wb-field-picker-group">
                <div className="admin-wb-field-picker-group-label">★ Pinned</div>
                {pinnedFields.filter(matches).map((def) => (
                  <FieldPickerOption
                    key={`pinned-${def.key}`}
                    def={def}
                    selected={def.key === value}
                    pinned
                    onSelect={() => {
                      onChange(def.key);
                      setOpen(false);
                    }}
                    onTogglePin={() => onTogglePin(def.key)}
                  />
                ))}
              </div>
            )}
            {groups.map((group) => {
              const groupFields = fields.filter((x) => x.group === group && matches(x));
              if (groupFields.length === 0) return null;
              return (
                <div className="admin-wb-field-picker-group" key={group}>
                  <div className="admin-wb-field-picker-group-label">{group}</div>
                  {groupFields.map((def) => (
                    <FieldPickerOption
                      key={def.key}
                      def={def}
                      selected={def.key === value}
                      pinned={pinnedFieldKeys.includes(def.key)}
                      onSelect={() => {
                        onChange(def.key);
                        setOpen(false);
                      }}
                      onTogglePin={() => onTogglePin(def.key)}
                    />
                  ))}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function FieldPickerOption({
  def,
  selected,
  pinned,
  onSelect,
  onTogglePin,
}: {
  def: FilterFieldDef;
  selected: boolean;
  pinned: boolean;
  onSelect: () => void;
  onTogglePin: () => void;
}) {
  return (
    <div className={`admin-wb-field-picker-option${selected ? " selected" : ""}`}>
      <button
        type="button"
        className={`admin-wb-field-picker-pin${pinned ? " active" : ""}`}
        onClick={(e) => {
          e.stopPropagation();
          onTogglePin();
        }}
        title={pinned ? `Unpin "${def.label}"` : `Pin "${def.label}" to top of list`}
        aria-label={pinned ? "Unpin field" : "Pin field"}
      >
        ★
      </button>
      <button
        type="button"
        className="admin-wb-field-picker-option-label"
        onClick={onSelect}
      >
        {def.label}
      </button>
    </div>
  );
}

export function MemberFilterWidget({ filters, onFiltersChange, fields }: Props) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const groups = useMemo(() => {
    const seen = new Set<string>();
    const order: string[] = [];
    for (const f of fields) {
      if (!seen.has(f.group)) {
        seen.add(f.group);
        order.push(f.group);
      }
    }
    return order;
  }, [fields]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  function addFilter() {
    const first = pinnedFields[0] || fields[0];
    if (!first) return;
    const nextFilter: MemberFilter = {
      id: makeFilterId(),
      field: first.key,
      operator: operatorsForType(first.type)[0],
      value: "",
    };
    onFiltersChange([...filters, nextFilter]);
  }

  function updateFilter(id: string, patch: Partial<MemberFilter>) {
    onFiltersChange(
      filters.map((f) => {
        if (f.id !== id) return f;
        const merged = { ...f, ...patch };
        if (patch.field && patch.field !== f.field) {
          const def = fields.find((x) => x.key === patch.field);
          if (def) {
            merged.operator = operatorsForType(def.type)[0];
            merged.value = "";
          }
        }
        return merged;
      })
    );
  }

  function removeFilter(id: string) {
    onFiltersChange(filters.filter((f) => f.id !== id));
  }

  function clearAll() {
    onFiltersChange([]);
  }

  const [pinnedFieldKeys, setPinnedFieldKeys] = useState<string[]>(() => loadPinnedFieldKeys());

  function toggleFieldPin(key: string) {
    setPinnedFieldKeys((prev) => {
      const next = prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key];
      savePinnedFieldKeys(next);
      return next;
    });
  }

  const pinnedFields = useMemo(() => {
    return pinnedFieldKeys
      .map((k) => fields.find((x) => x.key === k))
      .filter((x): x is FilterFieldDef => !!x);
  }, [pinnedFieldKeys, fields]);

  return (
    <div className="admin-wb-filter" ref={containerRef}>
      <button
        type="button"
        className={`admin-wb-filter-toggle${filters.length ? " has-filters" : ""}`}
        onClick={() => setOpen((v) => !v)}
        title="Open filter builder"
      >
        Filters{filters.length ? ` (${filters.length})` : ""}
      </button>
      {filters.length > 0 && (
        <div className="admin-wb-filter-chips">
          {filters.map((f) => {
            const def = fields.find((x) => x.key === f.field);
            return (
              <span className="admin-wb-filter-chip" key={f.id}>
                <span>{filterSummary(f, def)}</span>
                <button type="button" onClick={() => removeFilter(f.id)} aria-label="Remove filter">×</button>
              </span>
            );
          })}
          <button
            type="button"
            className="admin-wb-filter-clear"
            onClick={clearAll}
            title="Remove all filters"
          >
            Clear
          </button>
        </div>
      )}
      {open && (
        <div className="admin-wb-filter-panel">
          <div className="admin-wb-filter-panel-head">
            <strong>Filters</strong>
            <span className="admin-wb-filter-panel-meta">
              {filters.length} active · all conditions must match
            </span>
          </div>
          <div className="admin-wb-filter-rows">
            {filters.length === 0 && (
              <div className="admin-wb-filter-empty">No filters yet. Add one to start.</div>
            )}
            {filters.map((f) => {
              const def = fields.find((x) => x.key === f.field);
              const ops = def ? operatorsForType(def.type) : [];
              const showValue = !["is_empty", "is_not_empty", "is_true", "is_false"].includes(f.operator);
              return (
                <div className="admin-wb-filter-row" key={f.id}>
                  <FieldPicker
                    value={f.field}
                    onChange={(key) => updateFilter(f.id, { field: key })}
                    fields={fields}
                    groups={groups}
                    pinnedFields={pinnedFields}
                    pinnedFieldKeys={pinnedFieldKeys}
                    onTogglePin={toggleFieldPin}
                  />
                  <select
                    value={f.operator}
                    onChange={(e) => updateFilter(f.id, { operator: e.target.value as FilterOperator })}
                    className="admin-wb-filter-select"
                  >
                    {ops.map((op) => (
                      <option key={op} value={op}>{operatorLabel(op)}</option>
                    ))}
                  </select>
                  {showValue && def && (def.type === "enum" || def.type === "ref") ? (
                    <select
                      value={f.value}
                      onChange={(e) => updateFilter(f.id, { value: e.target.value })}
                      className="admin-wb-filter-input"
                    >
                      <option value="">— select —</option>
                      {(def.options || []).map((o) => (
                        <option key={o.value} value={o.value}>{o.label}</option>
                      ))}
                    </select>
                  ) : showValue ? (
                    <input
                      type={def?.type === "date" ? "date" : def?.type === "number" ? "number" : "text"}
                      value={f.value}
                      onChange={(e) => updateFilter(f.id, { value: e.target.value })}
                      placeholder="Value"
                      className="admin-wb-filter-input"
                    />
                  ) : (
                    <span className="admin-wb-filter-input admin-wb-filter-input-disabled">—</span>
                  )}
                  <button
                    type="button"
                    className="admin-wb-filter-row-remove"
                    onClick={() => removeFilter(f.id)}
                    aria-label="Remove filter"
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>
          <div className="admin-wb-filter-foot">
            <button type="button" className="admin-wb-btn" onClick={addFilter}>+ Add filter</button>
            {filters.length > 0 && (
              <button type="button" className="admin-wb-btn" onClick={clearAll}>Clear all</button>
            )}
            <button type="button" className="admin-wb-btn admin-wb-btn-primary" onClick={() => setOpen(false)}>Done</button>
          </div>
        </div>
      )}
    </div>
  );
}
