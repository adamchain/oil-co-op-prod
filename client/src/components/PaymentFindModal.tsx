import { useEffect, useId, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../api";
import { encodeFilters, type MemberFilter } from "./MemberFilterWidget";
import { membershipSeasonChoices, membershipSeasonLabel, type InvoiceCopy } from "../utils/invoice";
import InvoiceCopyEditor from "./InvoiceCopyEditor";
import { mailInvoiceIsOn } from "../utils/mailInvoice";

export type PaymentFindMember = {
  _id: string;
  memberNumber?: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  status?: "active" | "expired" | "cancelled";
  createdAt?: string;
  legacyProfile?: Record<string, unknown>;
  oilCompanyId?: { name?: string } | null;
};

type PaymentFindResultRow = {
  id: string;
  memberNumber: string;
  name: string;
  lastName: string;
  firstName: string;
  status: string;
  oilCompany: string;
  memberSince: string;
  hasEmail: boolean;
  flags: string;
};

type FindPresetId = "mail_renewals" | "not_paid" | "custom";

const PRESETS: Array<{ id: Exclude<FindPresetId, "custom">; label: string; description: string }> = [
  {
    id: "mail_renewals",
    label: "Mail Renewals",
    description: "Everyone with the Mail invoice box checked. May mailing.",
  },
  {
    id: "not_paid",
    label: "Not Paid Current Year",
    description: "Everyone who still owes this year. Mid-summer mailing.",
  },
];

function memberOilCompany(m: PaymentFindMember, lp: Record<string, unknown>): string {
  const linked =
    m.oilCompanyId && typeof m.oilCompanyId === "object" && "name" in (m.oilCompanyId as { name?: string })
      ? String((m.oilCompanyId as { name?: string }).name || "")
      : "";
  return (linked || String(lp.oilCompanyName || "")).trim();
}

function isMemberNotActive(m: PaymentFindMember, lp: Record<string, unknown>): boolean {
  if (m.status && m.status !== "active") return true;
  const ws = String(lp.workbenchMemberStatus || "").toUpperCase();
  return ws === "INACTIVE" || ws === "CANCELLED";
}

function formatShortDate(raw: string): string {
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

export type PaymentFindModalProps = {
  open: boolean;
  onClose: () => void;
  members: PaymentFindMember[];
  token?: string | null;
  oilCompanyOptions?: { _id: string; name: string; active?: boolean }[];
  selectedMemberId?: string | null;
  onSelectMember: (memberId: string) => void;
  onEmailResults: (rows: PaymentFindMember[]) => void;
  onGenerateInvoices: (rows: PaymentFindMember[], pastDue?: boolean) => void;
  invoiceSeasonStart: number;
  onInvoiceSeasonStartChange: (year: number) => void;
  invoiceCopy: InvoiceCopy;
  onInvoiceCopyChange: (patch: Partial<InvoiceCopy>) => void;
};

const defaultFilters = () => ({
  q: "",
  company: "",
  membershipStatus: "" as "" | "active" | "not_active",
  mailInvoice: false,
  notPaidCurrentYr: false,
});

const NOT_PAID_FILTER: MemberFilter = {
  id: "not-paid-current-year",
  field: "legacyProfile.notPaidCurrentYr",
  operator: "is_true",
  value: "",
};

const MAIL_INVOICE_FILTER: MemberFilter = {
  id: "mail-invoice",
  field: "legacyProfile.mailInvoice",
  operator: "is_true",
  value: "",
};

export default function PaymentFindModal({
  open,
  onClose,
  members,
  token = null,
  oilCompanyOptions = [],
  selectedMemberId = null,
  onSelectMember,
  onEmailResults,
  onGenerateInvoices,
  invoiceSeasonStart,
  onInvoiceSeasonStartChange,
  invoiceCopy,
  onInvoiceCopyChange,
}: PaymentFindModalProps) {
  const titleId = useId();
  const [filters, setFilters] = useState(defaultFilters);
  const [activePreset, setActivePreset] = useState<FindPresetId>("custom");
  const [triggered, setTriggered] = useState(false);
  const [unpaidMembers, setUnpaidMembers] = useState<PaymentFindMember[]>([]);
  const [mailInvoiceMembers, setMailInvoiceMembers] = useState<PaymentFindMember[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState("");

  const companyOptions = useMemo(() => {
    const byKey = new Map<string, string>();
    const add = (raw: string) => {
      const name = String(raw || "").trim();
      if (!name) return;
      const key = name.toLowerCase();
      if (!byKey.has(key)) byKey.set(key, name);
    };
    for (const oc of oilCompanyOptions) add(oc.name);
    for (const m of members) add(memberOilCompany(m, (m.legacyProfile || {}) as Record<string, unknown>));
    return [...byKey.values()].sort((a, b) => a.localeCompare(b));
  }, [members, oilCompanyOptions]);

  const listCounts = useMemo(() => {
    const mailRenewals = mailInvoiceMembers.filter((m) =>
      mailInvoiceIsOn(m.email, (m.legacyProfile || {}) as Record<string, unknown>)
    ).length;
    const notPaid = unpaidMembers.filter((m) => Boolean((m.legacyProfile || {}).notPaidCurrentYr)).length;
    return { mailRenewals, notPaid };
  }, [mailInvoiceMembers, unpaidMembers]);

  useEffect(() => {
    if (!open || !token) return;
    let cancelled = false;
    setListLoading(true);
    setListError("");
    const load = (filters: MemberFilter[]) => {
      const params = new URLSearchParams({
        slim: "1",
        all: "1",
        filters: encodeFilters(filters),
      });
      return api<{ members: PaymentFindMember[] }>(`/api/admin/members?${params}`, { token });
    };
    Promise.all([load([NOT_PAID_FILTER]), load([MAIL_INVOICE_FILTER])])
      .then(([unpaid, mailed]) => {
        if (cancelled) return;
        setUnpaidMembers(unpaid.members || []);
        setMailInvoiceMembers(mailed.members || []);
      })
      .catch((e: unknown) => {
        if (!cancelled) setListError(e instanceof Error ? e.message : "Could not load the invoice lists");
      })
      .finally(() => {
        if (!cancelled) setListLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, token]);

  const applyPreset = (id: FindPresetId) => {
    const base = defaultFilters();
    setActivePreset(id);
    if (id === "mail_renewals") setFilters({ ...base, mailInvoice: true });
    else if (id === "not_paid") setFilters({ ...base, notPaidCurrentYr: true });
    else setFilters(base);
    setTriggered(true);
  };

  const patch = (next: Partial<ReturnType<typeof defaultFilters>>) => {
    setFilters((prev) => ({ ...prev, ...next }));
  };

  const resetFilters = () => {
    setFilters(defaultFilters());
    setActivePreset("custom");
    setTriggered(false);
  };

  const results = useMemo((): PaymentFindResultRow[] => {
    if (!triggered) return [];
    const qKey = filters.q.trim().toLowerCase();
    const companyKey = filters.company.trim().toLowerCase();
    const source =
      activePreset === "mail_renewals" ? mailInvoiceMembers : activePreset === "not_paid" ? unpaidMembers : members;

    return source
      .map((m) => {
        const lp = (m.legacyProfile || {}) as Record<string, unknown>;
        const name = `${m.firstName || ""} ${m.lastName || ""}`.trim() || "Unknown";

        if (qKey) {
          const blob = [m.memberNumber, m.firstName, m.lastName, m.email, lp.oilId]
            .map((v) => String(v || "").toLowerCase())
            .join(" ");
          if (!blob.includes(qKey)) return null;
        }
        if (filters.mailInvoice && !mailInvoiceIsOn(m.email, lp)) return null;
        if (filters.notPaidCurrentYr && !lp.notPaidCurrentYr) return null;

        if (filters.membershipStatus === "active" && m.status !== "active") return null;
        if (filters.membershipStatus === "not_active" && !isMemberNotActive(m, lp)) return null;

        const company = memberOilCompany(m, lp);
        if (companyKey && company.toLowerCase() !== companyKey) return null;

        const flags = [
          mailInvoiceIsOn(m.email, lp) ? "Mail invoice" : "",
          lp.notPaidCurrentYr ? "Not paid" : "",
          lp.seniorMember ? "Senior" : "",
          lp.waiveFeeLifetime ? "Lifetime" : "",
        ]
          .filter(Boolean)
          .join(", ");

        return {
          id: m._id,
          memberNumber: m.memberNumber || "",
          name,
          lastName: m.lastName || "",
          firstName: m.firstName || "",
          status: m.status || "—",
          oilCompany: company || "—",
          memberSince: m.createdAt ? formatShortDate(m.createdAt) : "—",
          hasEmail: Boolean(String(m.email || "").trim()),
          flags: flags || "—",
        };
      })
      .filter((v): v is PaymentFindResultRow => Boolean(v))
      .sort((a, b) => {
        const byLast = a.lastName.localeCompare(b.lastName, undefined, { sensitivity: "base" });
        if (byLast) return byLast;
        return a.firstName.localeCompare(b.firstName, undefined, { sensitivity: "base" });
      });
  }, [triggered, filters, members, unpaidMembers, mailInvoiceMembers, activePreset]);

  const resultMembers = useMemo(() => {
    if (!triggered) return [];
    const ids = new Set(results.map((r) => r.id));
    const source =
      activePreset === "mail_renewals" ? mailInvoiceMembers : activePreset === "not_paid" ? unpaidMembers : members;
    return source.filter((m) => ids.has(m._id));
  }, [triggered, results, members, unpaidMembers, mailInvoiceMembers, activePreset]);

  const emailCount = useMemo(() => results.filter((r) => r.hasEmail).length, [results]);

  useEffect(() => {
    if (!open) {
      setTriggered(false);
      setFilters(defaultFilters());
      setActivePreset("custom");
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, onClose]);

  if (!open) return null;

  const node = (
    <div
      className="admin-modal-overlay admin-delivery-find-overlay"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="admin-modal-panel admin-delivery-find-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="admin-modal-panel-head">
          <h2 id={titleId}>Find members</h2>
          <div className="admin-modal-panel-actions">
            <button type="button" className="admin-btn" onClick={onClose}>
              Close
            </button>
          </div>
        </div>

        {members.length === 0 ? (
          <p className="admin-modal-hint admin-delivery-find-empty">
            Load members from the Workbench first — customer-wide search needs the full member list.
          </p>
        ) : (
          <>
            <section className="admin-delivery-find-presets" aria-label="Quick searches">
              <span className="admin-delivery-find-section-label">Quick searches</span>
              <p className="admin-modal-hint" style={{ margin: "0 0 0.45rem" }}>
                Mail Renewals is everyone with the Mail invoice box checked. Not Paid Current Year shrinks as members pay online or a payment is entered.
              </p>
              {listError && <p className="admin-error">{listError}</p>}
              <div className="admin-delivery-find-preset-grid">
                {PRESETS.map((p) => {
                  const count = p.id === "mail_renewals" ? listCounts.mailRenewals : listCounts.notPaid;
                  const countLabel = listLoading
                    ? "Loading the full list…"
                    : `${count.toLocaleString()} member${count === 1 ? "" : "s"}`;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className={`admin-delivery-find-preset${activePreset === p.id ? " is-active" : ""}`}
                      onClick={() => applyPreset(p.id)}
                      title={p.description}
                    >
                      <strong>{p.label}</strong>
                      <span>{countLabel} · {p.description}</span>
                    </button>
                  );
                })}
              </div>
            </section>

            <section className="admin-delivery-find-filters" aria-label="Search filters">
              <span className="admin-delivery-find-section-label">Find one member</span>
              <div className="admin-delivery-search-grid admin-delivery-find-grid">
                <div className="admin-modal-field admin-delivery-find-span-2">
                  <span>Name / ID / email</span>
                  <input
                    className="admin-input"
                    value={filters.q}
                    onChange={(e) => patch({ q: e.target.value })}
                    placeholder="Member #, name, email…"
                  />
                </div>
                <div className="admin-modal-field">
                  <span>Oil company</span>
                  <select
                    className="admin-input"
                    value={filters.company}
                    onChange={(e) => patch({ company: e.target.value })}
                    disabled={companyOptions.length === 0}
                  >
                    <option value="">Any</option>
                    {companyOptions.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="admin-modal-field">
                  <span>Membership</span>
                  <select
                    className="admin-input"
                    value={filters.membershipStatus}
                    onChange={(e) => patch({ membershipStatus: e.target.value as "" | "active" | "not_active" })}
                  >
                    <option value="">Any</option>
                    <option value="active">Active only</option>
                    <option value="not_active">Not active / cancelled</option>
                  </select>
                </div>
              </div>

              <div className="admin-delivery-find-actions">
                <button
                  type="button"
                  className="admin-btn admin-btn-primary"
                  onClick={() => {
                    setActivePreset("custom");
                    setFilters((prev) => ({ ...prev, mailInvoice: false, notPaidCurrentYr: false }));
                    setTriggered(true);
                  }}
                >
                  Search
                </button>
                {triggered && (
                  <button type="button" className="admin-btn" onClick={resetFilters}>
                    Reset
                  </button>
                )}
                <span className="admin-delivery-find-meta">
                  {members.length.toLocaleString()} members loaded
                  {triggered ? ` · ${results.length} match${results.length === 1 ? "" : "es"}` : ""}
                </span>
              </div>
            </section>

            {triggered && results.length > 0 && (
              <div className="admin-delivery-find-actions" style={{ borderTop: "1px solid var(--admin-border)", paddingTop: "0.6rem" }}>
                <div style={{ flex: "1 0 100%", display: "flex", justifyContent: "center", marginBottom: "0.35rem" }}>
                  <InvoiceCopyEditor
                    season={membershipSeasonLabel(invoiceSeasonStart)}
                    copy={invoiceCopy}
                    onChange={onInvoiceCopyChange}
                  />
                </div>
                <label style={{ display: "flex", flexDirection: "column", gap: "0.15rem", width: "148px", margin: 0, fontSize: "0.72rem", fontWeight: 600 }} title="Year printed on the invoice heading">
                  Invoice year
                  <select
                    className="admin-input"
                    value={invoiceSeasonStart}
                    onChange={(e) => onInvoiceSeasonStartChange(Number(e.target.value))}
                  >
                    {membershipSeasonChoices().map((year) => (
                      <option key={year} value={year}>{membershipSeasonLabel(year)}</option>
                    ))}
                  </select>
                </label>
                <button type="button" className="admin-btn admin-btn-primary" onClick={() => onGenerateInvoices(resultMembers)}>
                  Download {results.length} invoice{results.length === 1 ? "" : "s"}
                </button>
                <button type="button" className="admin-btn" onClick={() => onEmailResults(resultMembers)}>
                  Email {emailCount} with email
                </button>
                <button type="button" className="admin-btn" onClick={() => onGenerateInvoices(resultMembers, true)}>
                  Download {results.length} PAST DUE PDF
                </button>
                <span className="admin-delivery-find-meta">Click a row to open that member</span>
              </div>
            )}

            {triggered && (
              <div className="admin-table-wrap admin-delivery-find-results">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>Member #</th>
                      <th>Name</th>
                      <th>Status</th>
                      <th>Oil company</th>
                      <th>Member since</th>
                      <th>Email?</th>
                      <th>Flags</th>
                    </tr>
                  </thead>
                  <tbody>
                    {results.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="admin-modal-table-empty">
                          No members are on this list.
                        </td>
                      </tr>
                    ) : (
                      results.map((row) => {
                        const isActive = row.id === selectedMemberId;
                        return (
                          <tr
                            key={row.id}
                            className={`admin-modal-find-result-row${isActive ? " is-active" : ""}`}
                            onClick={() => {
                              onSelectMember(row.id);
                              onClose();
                            }}
                            tabIndex={0}
                            role="button"
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                onSelectMember(row.id);
                                onClose();
                              }
                            }}
                            title="Open this member"
                          >
                            <td>{row.memberNumber || "—"}</td>
                            <td>{row.name}</td>
                            <td>
                              <span className={`admin-pill${row.status === "active" ? " ok" : ""}`}>{row.status}</span>
                            </td>
                            <td>{row.oilCompany}</td>
                            <td>{row.memberSince}</td>
                            <td>{row.hasEmail ? "Yes" : "—"}</td>
                            <td className="admin-delivery-find-hint">{row.flags}</td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );

  return createPortal(node, document.body);
}
