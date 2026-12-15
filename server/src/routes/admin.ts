import { Router } from "express";
import { z } from "zod";
import mongoose from "mongoose";
import crypto from "crypto";
import { requireAuth, requireAdmin, type AuthedRequest } from "../middleware/auth.js";
import { Member } from "../models/Member.js";
import { OilCompany } from "../models/OilCompany.js";
import { ReferralSource, DEFAULT_REFERRAL_SOURCES } from "../models/ReferralSource.js";
import { BillingEvent } from "../models/BillingEvent.js";
import { ActivityLog } from "../models/ActivityLog.js";
import { CommunicationLog } from "../models/CommunicationLog.js";
import { Referral } from "../models/Referral.js";
import { PaymentToken } from "../models/PaymentToken.js";
import { EmailTemplate, EMAIL_TEMPLATE_KEYS } from "../models/EmailTemplate.js";
import { EmailBranding } from "../models/EmailBranding.js";
import { SiteContent } from "../models/SiteContent.js";
import { OilPrice } from "../models/OilPrice.js";
import { CommunityPartner } from "../models/CommunityPartner.js";
import { CommunityEvent } from "../models/CommunityEvent.js";
import { getEmailBranding } from "../services/emailBranding.js";
import { getSiteContentValues } from "../services/siteContentStore.js";
import {
  isEditableImagePath,
  listSiteImageStatus,
  resetSiteImage,
  saveSiteImage,
} from "../services/siteImageStore.js";
import { logActivity } from "../services/activity.js";
import { registerMember, registerMemberSchema } from "../services/memberRegistration.js";
import { setMemberReferrer } from "../services/referrals.js";
import { clearRenewalHold, mockRenewalTestingEnabled, recordMembershipSettlement, runAdminMockRenewal, runAnnualRenewal, setNotPaidCurrentYear } from "../services/renewals.js";
import { classifyRenewalMember, owesCurrentYearDues, renewalAmountCents, renewalCycle } from "../services/renewalLanes.js";
import { ensureAnnualPaymentUrl, sendRenewalLaneEmails } from "../services/renewalEmails.js";
import { sendMemberEmail, sendPaymentLinkEmail } from "../services/mail.js";
import { applyTemplateVariables, ensureEmailTemplates } from "../services/emailTemplateStore.js";
import { loadMemberEmailMergeData } from "../services/memberEmailMerge.js";
import { ensureOilPrices } from "../services/oilPriceStore.js";
import { ensureCommunityContent } from "../services/communityStore.js";
import { computePriceDifference } from "../data/oilPriceSeed.js";
import { duesCollectionYear, firstRenewalAfterJoin, followingJuneFirst, juneFirstYear, nextJuneFirstAfterSignup } from "../utils/juneBilling.js";
import { expandStateQuery, US_STATE_ABBR_TO_NAME } from "../utils/stateAbbreviations.js";
import { activeMemberClause, applyStructuredMemberFilters, isBlankContactEmail, loadReferralCounts } from "../utils/memberListFilters.js";
import { chargeCard } from "../services/authorizeNet.js";
import { storeCardOnFile, removeCardOnFile } from "../services/storeCardOnFile.js";
import { annualFeeCentsFor, planFlags, syncMembershipPlanFields } from "../utils/membershipFees.js";
import { config, authorizeNetEnabled } from "../config.js";
import bcrypt from "bcryptjs";
import productBoardRoutes from "./productBoard.js";

const router = Router();

router.use(requireAuth, requireAdmin);
router.use("/product-board", productBoardRoutes);

router.get("/email-templates", async (_req, res) => {
  await ensureEmailTemplates();
  const templates = await EmailTemplate.find({}).sort({ key: 1 }).lean();
  res.json({ templates });
});

const updateEmailTemplateSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(400).optional(),
  subject: z.string().min(1),
  html: z.string().min(1),
  text: z.string().optional().default(""),
  enabled: z.boolean().optional(),
});

router.put("/email-templates/:key", async (req: AuthedRequest, res) => {
  const key = req.params.key;
  const parsed = updateEmailTemplateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  await ensureEmailTemplates();
  const template = await EmailTemplate.findOneAndUpdate(
    { key },
    {
      $set: {
        subject: parsed.data.subject,
        html: parsed.data.html,
        text: parsed.data.text,
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
        ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
      },
    },
    { new: true }
  ).lean();
  if (!template) {
    res.status(404).json({ error: "Template not found" });
    return;
  }

  await logActivity(
    new mongoose.Types.ObjectId(req.userId!),
    "admin_email_template_updated",
    { key, adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );

  res.json({ template });
});

// Create a new custom template. Built-in templates are seeded separately and
// cannot be created here; custom ones get a generated key and custom: true.
const createEmailTemplateSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(400).optional().default(""),
  subject: z.string().min(1),
  html: z.string().min(1),
  text: z.string().optional().default(""),
});

router.post("/email-templates", async (req: AuthedRequest, res) => {
  const parsed = createEmailTemplateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const slug = parsed.data.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "template";
  const key = `custom_${slug}_${crypto.randomBytes(3).toString("hex")}`;

  const template = await EmailTemplate.create({
    key,
    name: parsed.data.name,
    description: parsed.data.description,
    subject: parsed.data.subject,
    html: parsed.data.html,
    text: parsed.data.text,
    enabled: true,
    custom: true,
    variables: [],
  });

  await logActivity(
    new mongoose.Types.ObjectId(req.userId!),
    "admin_email_template_created",
    { key, name: parsed.data.name, adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );

  res.json({ template });
});

router.delete("/email-templates/:key", async (req: AuthedRequest, res) => {
  const key = req.params.key;
  const template = await EmailTemplate.findOne({ key });
  if (!template) {
    res.status(404).json({ error: "Template not found" });
    return;
  }
  if (!template.custom) {
    res.status(403).json({ error: "Built-in templates cannot be deleted (disable it instead)." });
    return;
  }
  await template.deleteOne();

  await logActivity(
    new mongoose.Types.ObjectId(req.userId!),
    "admin_email_template_deleted",
    { key, adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );

  res.json({ ok: true });
});

// --- Email header/footer branding (shared frame for every outbound email) ---
router.get("/email-branding", async (_req, res) => {
  const branding = await getEmailBranding();
  res.json({ branding });
});

const hexColor = z
  .string()
  .trim()
  .regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/, "Must be a hex color like #14703B");

const updateEmailBrandingSchema = z.object({
  headerBgColor: hexColor,
  headerTextColor: hexColor,
  headerTitle: z.string().trim().min(1).max(120),
  headerShowLogo: z.boolean(),
  footerBgColor: hexColor,
  footerTitleColor: hexColor,
  footerTextColor: hexColor,
  footerTitle: z.string().trim().min(1).max(120),
  footerText: z.string().trim().min(1).max(400),
});

router.put("/email-branding", async (req: AuthedRequest, res) => {
  const parsed = updateEmailBrandingSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  await EmailBranding.findOneAndUpdate(
    { singleton: "email-branding" },
    { $set: parsed.data },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );

  await logActivity(
    new mongoose.Types.ObjectId(req.userId!),
    "admin_email_branding_updated",
    { adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );

  const branding = await getEmailBranding();
  res.json({ branding });
});

// --- Editable marketing-site copy (key -> text overrides) ---
router.get("/site-content", async (_req, res) => {
  const values = await getSiteContentValues();
  res.json({ values });
});

const updateSiteContentSchema = z.object({
  values: z.record(z.string(), z.string().max(20000)),
});

router.put("/site-content", async (req: AuthedRequest, res) => {
  const parsed = updateSiteContentSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  // Persist as an array of { key, value } pairs. The keys are dot-namespaced
  // (e.g. "services.heroTitle") and MongoDB forbids "." in field names, so they
  // must be stored as string values, not as document field names / Map keys.
  const entries = Object.entries(parsed.data.values).map(([key, value]) => ({ key, value }));
  try {
    await SiteContent.findOneAndUpdate(
      { singleton: "site-content" },
      { $set: { entries } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );
  } catch (err) {
    console.error("Failed to save site content", err);
    res.status(500).json({ error: "Failed to save site content" });
    return;
  }

  await logActivity(
    new mongoose.Types.ObjectId(req.userId!),
    "admin_site_content_updated",
    { adminId: req.userId, keys: entries.length },
    new mongoose.Types.ObjectId(req.userId!)
  );

  const values = await getSiteContentValues();
  res.json({ values });
});

// --- Editable marketing-site images (replace the fixed photos & logo) ---
router.get("/site-images", async (_req, res) => {
  res.json({ images: listSiteImageStatus() });
});

// Replacement bytes arrive as a base64 data URL so the whole thing rides in the
// same JSON pipeline as the rest of the admin API (no multipart handling).
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const dataUrlPattern = /^data:(image\/(?:png|jpe?g|webp|gif|svg\+xml));base64,([A-Za-z0-9+/=]+)$/;

const updateSiteImageSchema = z.object({
  path: z.string(),
  dataUrl: z.string(),
});

router.put("/site-images", async (req: AuthedRequest, res) => {
  const parsed = updateSiteImageSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const { path, dataUrl } = parsed.data;
  if (!isEditableImagePath(path)) {
    res.status(400).json({ error: "Unknown image slot." });
    return;
  }
  const match = dataUrlPattern.exec(dataUrl);
  if (!match) {
    res.status(400).json({ error: "Upload a PNG, JPG, WEBP, GIF, or SVG image." });
    return;
  }
  const contentType = match[1];
  const data = Buffer.from(match[2], "base64");
  if (data.length === 0) {
    res.status(400).json({ error: "That image appears to be empty." });
    return;
  }
  if (data.length > MAX_IMAGE_BYTES) {
    res.status(400).json({ error: "Image is too large — keep it under 8 MB." });
    return;
  }
  try {
    await saveSiteImage(path, contentType, data);
  } catch (err) {
    console.error("Failed to save site image", err);
    res.status(500).json({ error: "Failed to save image." });
    return;
  }

  await logActivity(
    new mongoose.Types.ObjectId(req.userId!),
    "admin_site_image_updated",
    { adminId: req.userId, path },
    new mongoose.Types.ObjectId(req.userId!)
  );

  res.json({ images: listSiteImageStatus() });
});

const resetSiteImageSchema = z.object({ path: z.string() });

router.post("/site-images/reset", async (req: AuthedRequest, res) => {
  const parsed = resetSiteImageSchema.safeParse(req.body);
  if (!parsed.success || !isEditableImagePath(parsed.data.path)) {
    res.status(400).json({ error: "Unknown image slot." });
    return;
  }
  try {
    await resetSiteImage(parsed.data.path);
  } catch (err) {
    console.error("Failed to reset site image", err);
    res.status(500).json({ error: "Failed to reset image." });
    return;
  }

  await logActivity(
    new mongoose.Types.ObjectId(req.userId!),
    "admin_site_image_reset",
    { adminId: req.userId, path: parsed.data.path },
    new mongoose.Types.ObjectId(req.userId!)
  );

  res.json({ images: listSiteImageStatus() });
});

const sendTestTemplateSchema = z.object({
  to: z.string().email(),
  subject: z.string().min(1),
  html: z.string().min(1),
  text: z.string().optional().default(""),
});

const testTemplateSampleData: Record<string, unknown> = {
  firstName: "John",
  lastName: "Smith",
  memberNumber: "M-2024-0042",
  nextBillingDate: "June 1, 2025",
  daysUntil: 7,
  billingDate: "June 1, 2025",
  amount: "$120.00",
  isAutoRenew: true,
  cardLast4: "4242",
  transactionId: "TXN-123456789",
  billingYear: 2025,
  reason: "Card declined - insufficient funds",
  paymentUrl: "https://oilcoop.example.com/pay/abc123xyz",
  portalUrl: "https://oilcoop.example.com/account",
  expiresAt: "May 15, 2025",
  companyName: "ABC Heating Oil Co.",
  companyPhone: "(555) 123-4567",
};

router.post("/email-templates/:key/test", async (req: AuthedRequest, res) => {
  const key = req.params.key;
  if (!EMAIL_TEMPLATE_KEYS.includes(key as (typeof EMAIL_TEMPLATE_KEYS)[number])) {
    res.status(400).json({ error: "Invalid template key" });
    return;
  }
  const parsed = sendTestTemplateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }

  const subject = applyTemplateVariables(parsed.data.subject, testTemplateSampleData);
  const text = applyTemplateVariables(parsed.data.text, testTemplateSampleData);
  const html = applyTemplateVariables(parsed.data.html, testTemplateSampleData);

  await sendMemberEmail(
    new mongoose.Types.ObjectId(req.userId!),
    parsed.data.to,
    subject,
    text || "This is a test email preview.",
    html,
    {
      firstName: "John",
      fullName: "John Smith",
      addressLines: ["123 Main Street", "Hartford, CT 06103"],
    }
  );

  res.json({ ok: true });
});

const membersByIdsSchema = z.object({
  ids: z.array(z.string()).max(2000),
});

/** Slim records for an explicit id list (a renewal category or Find results). */
router.post("/members/by-ids", async (req, res) => {
  const parsed = membersByIdsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid member ids" });
    return;
  }
  const ids = [...new Set(parsed.data.ids.filter((id) => mongoose.isValidObjectId(id)))];
  if (!ids.length) {
    res.json({ members: [] });
    return;
  }
  const docs = await Member.find({
    _id: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) },
    role: "member",
  })
    .select("-passwordHash -notesHistory")
    .populate("oilCompanyId", "name")
    .lean();
  for (const member of docs) {
    const lp = (member as { legacyProfile?: Record<string, unknown> }).legacyProfile;
    if (lp && typeof lp === "object") {
      delete lp.deliveryHistoryRows;
      delete lp.paymentsHistory;
      delete lp.programHistory;
    }
  }
  const order = new Map(ids.map((id, index) => [id, index]));
  docs.sort((a, b) => (order.get(String(a._id)) ?? 0) - (order.get(String(b._id)) ?? 0));
  res.json({ members: docs });
});

router.get("/members", async (req, res) => {
  try {
  const q = (req.query.q as string) || "";
  const qTrimmed = q.trim();
  const status = req.query.status as string | undefined;
  const oilCompanyId = req.query.oilCompanyId as string | undefined;
  const signedUpVia = req.query.signedUpVia as string | undefined;
  const filter: Record<string, unknown> = { role: "member" };
  const activeOnly = String(req.query.activeOnly || "") === "1";
  if (activeOnly) {
    filter.$and = [...((filter.$and as unknown[] | undefined) || []), activeMemberClause()];
  }
  if (status && ["active", "expired", "cancelled"].includes(status)) {
    filter.status = status;
  }
  if (signedUpVia && ["web", "phone", "admin"].includes(signedUpVia)) {
    filter.signedUpVia = signedUpVia;
  }
  const encodedFilters = String(req.query.filters || "");
  const flag = (req.query.flag as string | undefined)?.trim();
  const FLAG_KEYS = new Set([
    "standardMembership",
    "seniorMember",
    "waiveFeeLifetime",
    "waiveFeeSenior",
    "lowVolume",
    "useBothNames",
    "mailAddr",
    "callBack",
  ]);
  if (flag === "waived") {
    filter.$and = [
      ...((filter.$and as unknown[] | undefined) || []),
      {
        $or: [
          { "legacyProfile.waiveFeeSenior": true },
          { "legacyProfile.registrationPaymentStatus": { $regex: /^waived$/i } },
        ],
      },
    ];
  } else if (flag === "seniorMember") {
    filter.$and = [
      ...((filter.$and as unknown[] | undefined) || []),
      {
        $or: [
          { "legacyProfile.seniorMember": true },
          { "legacyProfile.seniorFlag": { $regex: /^(y|yes|true|1|x|senior)$/i } },
        ],
      },
    ];
  } else if (flag && FLAG_KEYS.has(flag)) {
    filter[`legacyProfile.${flag}`] = true;
  }
  const tokens = qTrimmed.split(/\s+/).filter(Boolean);
  const escapeRx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stateOnlyClauseFor = (token: string): { $or: { state: RegExp }[] } | null => {
    // Only 2-letter abbreviations (RI, VA, PA) are state-only. Full names like
    // "Virginia" or "Georgia" are also people names and must search first/last.
    if (!/^[A-Za-z]{2}$/.test(token.trim())) return null;
    const alt = expandStateQuery(token);
    if (!alt) return null;
    const tokenRx = new RegExp(`^${escapeRx(token)}$`, "i");
    const altRx = new RegExp(`^${escapeRx(alt)}$`, "i");
    return { $or: [{ state: tokenRx }, { state: altRx }] };
  };
  const buildOrForToken = (token: string) => {
    const rx = new RegExp(escapeRx(token), "i");
    const stateAlt = expandStateQuery(token);
    const stateRxList: { state: RegExp }[] = [{ state: rx }];
    // Expand abbr → full name (VA → Virginia) only for 2-letter queries. Expanding
    // "Virginia" to every member whose state is "VA" hides people named Virginia.
    if (stateAlt && /^[A-Za-z]{2}$/.test(token.trim())) {
      const altRx = new RegExp(`^${escapeRx(stateAlt)}$`, "i");
      stateRxList.push({ state: altRx });
    }
    return [
      { firstName: rx },
      { lastName: rx },
      { email: rx },
      { phone: rx },
      { memberNumber: rx },
      { addressLine1: rx },
      { addressLine2: rx },
      { city: rx },
      ...stateRxList,
      { postalCode: rx },
      { notes: rx },
      { "legacyProfile.legacyId": rx },
      { "legacyProfile.recordType": rx },
      { "legacyProfile.midName1": rx },
      { "legacyProfile.firstName2": rx },
      { "legacyProfile.midName2": rx },
      { "legacyProfile.lastName2": rx },
      { "legacyProfile.streetNo": rx },
      { "legacyProfile.aptNo1": rx },
      { "legacyProfile.phone2": rx },
      { "legacyProfile.phone3": rx },
      { "legacyProfile.company": rx },
      { "legacyProfile.oilId": rx },
      { "legacyProfile.workbenchMemberStatus": rx },
      { "legacyProfile.nextStep": rx },
      { "legacyProfile.referredById": rx },
      { "legacyProfile.dateReferred": rx },
      { "legacyProfile.referralSource": rx },
      { "legacyProfile.contactNote": rx },
    ];
  };
  // When the entire query is exactly a 2-letter state abbreviation (e.g. "PA"),
  // restrict the search to the state field only. Full state names like "Virginia"
  // stay a normal name/address search so people with that first name are found.
  const stateOnly = tokens.length === 1 ? stateOnlyClauseFor(tokens[0]) : null;
  if (stateOnly) {
    filter.$and = [
      ...((filter.$and as unknown[] | undefined) || []),
      stateOnly,
    ];
  } else if (tokens.length === 1) {
    filter.$or = buildOrForToken(tokens[0]);
  } else if (tokens.length > 1) {
    filter.$and = [
      ...((filter.$and as unknown[] | undefined) || []),
      ...tokens.map((t) => stateOnlyClauseFor(t) || { $or: buildOrForToken(t) }),
    ];
  }
  const structuredApplied = await applyStructuredMemberFilters(filter, {
    oilCompanyId,
    encodedFilters,
  });
  const requestAll = String(req.query.all || "") === "1";
  const slim = String(req.query.slim || "") === "1";
  // Plain browsing stays on the newest 200. A full list (`all=1`), including
  // the invoice mailing searches, returns every match.
  const listLimit = requestAll ? 0 : qTrimmed || flag || structuredApplied ? 20000 : 200;
  // Workbench "last record" asks for the oldest page of the plain browse
  // (newest first). Skip is ignored for search, filters, and full-list loads.
  const skipRaw = Number.parseInt(String(req.query.skip || "0"), 10);
  const listSkip =
    !qTrimmed && !requestAll && !flag && !structuredApplied && Number.isFinite(skipRaw) && skipRaw > 0
      ? Math.min(Math.floor(skipRaw), 500000)
      : 0;
  // Slim list loads (the workbench) drop delivery/payment history in the query.
  // Those arrays are large enough that a filtered fetch of every match would
  // time out and the UI would keep showing the unfiltered 200.
  let members: any[];
  if (slim) {
    // Sort only the id and the delivery flag. Sorting full member documents,
    // delivery history included, exceeds this cluster's 32MB sort limit and
    // the filter request fails, so the workbench keeps the previous list.
    const ranked = await Member.aggregate<{ _id: mongoose.Types.ObjectId; deliveryHistoryHasRows?: boolean }>([
      { $match: filter },
      {
        $project: {
          createdAt: 1,
          deliveryHistoryHasRows: {
            $eq: [
              {
                $type: {
                  $arrayElemAt: [{ $ifNull: ["$legacyProfile.deliveryHistoryRows", []] }, 0],
                },
              },
              "object",
            ],
          },
        },
      },
      { $sort: { createdAt: -1, _id: -1 } },
      ...(listSkip > 0 ? [{ $skip: listSkip }] : []),
      ...(listLimit > 0 ? [{ $limit: listLimit }] : []),
    ]).allowDiskUse(true);
    const ids = ranked.map((row) => row._id);
    if (!ids.length) {
      members = [];
    } else {
      const hasRows = new Map(ranked.map((row) => [String(row._id), row.deliveryHistoryHasRows === true]));
      const docs = await Member.aggregate([
        { $match: { _id: { $in: ids } } },
        {
          $unset: [
            "passwordHash",
            "notesHistory",
            "legacyProfile.deliveryHistoryRows",
            "legacyProfile.paymentsHistory",
            "legacyProfile.programHistory",
          ],
        },
        {
          $lookup: {
            from: OilCompany.collection.collectionName,
            localField: "oilCompanyId",
            foreignField: "_id",
            pipeline: [{ $project: { name: 1 } }],
            as: "_oilCo",
          },
        },
        {
          $set: {
            oilCompanyId: {
              $ifNull: [{ $arrayElemAt: ["$_oilCo", 0] }, "$oilCompanyId"],
            },
          },
        },
        { $unset: "_oilCo" },
      ]);
      const order = new Map(ids.map((id, index) => [String(id), index]));
      members = docs
        .map((doc) => ({ ...doc, deliveryHistoryHasRows: hasRows.get(String(doc._id)) === true }))
        .sort((a, b) => (order.get(String(a._id)) ?? 0) - (order.get(String(b._id)) ?? 0));
    }
  } else {
    const memberQuery = Member.find(filter).sort({ createdAt: -1, _id: -1 });
    if (listSkip > 0) memberQuery.skip(listSkip);
    if (listLimit > 0) memberQuery.limit(listLimit);
    members = await memberQuery.populate("oilCompanyId", "name").lean();
  }

  // Strip large embedded arrays that aren't needed for the member list / workbench
  // browse view — they're fetched lazily per-member when actually needed.
  if (slim) {
    for (const m of members) {
      const lp = (m as any).legacyProfile;
      if (lp && typeof lp === "object") {
        delete lp.deliveryHistoryRows;
        delete lp.paymentsHistory;
        delete lp.programHistory;
      }
      delete (m as any).notesHistory;
    }
  }

  if (tokens.length === 1) {
    const qLower = qTrimmed.toLowerCase();
    const isShortStateLikeQuery = /^[a-z]{1,2}$/i.test(qTrimmed);
    const isStateAbbrevQuery = /^[a-z]{2}$/i.test(qTrimmed);
    const stateAltLower = (expandStateQuery(qTrimmed) || "").toLowerCase();
    const score = (m: any) => {
      const first = String(m.firstName || "").toLowerCase();
      const last = String(m.lastName || "").toLowerCase();
      const full = `${first} ${last}`.trim();
      const memberNo = String(m.memberNumber || "").toLowerCase();
      const email = String(m.email || "").toLowerCase();
      const stateText = String(m.state || "").toLowerCase();
      const stateAbbrFromName = (US_STATE_ABBR_TO_NAME[stateText.toUpperCase()] ? stateText.toUpperCase() : "").toLowerCase();
      const stateNameFromAbbr = (US_STATE_ABBR_TO_NAME[stateText.toUpperCase()] || "").toLowerCase();
      const stateMatchesAlt = !!stateAltLower && (stateText === stateAltLower);
      const city = String(m.city || "").toLowerCase();
      const address = `${String(m.addressLine1 || "")} ${String(m.addressLine2 || "")}`.toLowerCase();
      const phone = String(m.phone || "").toLowerCase();
      const notes = String(m.notes || "").toLowerCase();

      if (isStateAbbrevQuery && (stateText === qLower || stateAbbrFromName === qLower)) return 0;
      if (stateMatchesAlt) return 0;
      if (first.startsWith(qLower) || last.startsWith(qLower)) return 0;
      if (full.includes(qLower)) return 1;
      if (memberNo.includes(qLower)) return 2;
      if (email.includes(qLower)) return 3;
      // Keep state/city/address searchable, but rank below direct name hits for short state-like queries (e.g. "ri").
      if (stateText.includes(qLower) || stateNameFromAbbr.includes(qLower)) return 4;
      if (city.includes(qLower) || address.includes(qLower)) return 5;
      if (phone.includes(qLower) || notes.includes(qLower)) return 6;
      return 7;
    };

    members = members.sort((a, b) => score(a) - score(b));
    if (isShortStateLikeQuery) {
      members = members.slice(0, 1200);
    }
  } else if (tokens.length > 1) {
    // Score multi-token results so that name+name queries like "margaret h"
    // surface "Margaret Harvey" at the top instead of burying it after
    // thousands of members that happen to have "h" somewhere in their record.
    const tLower = tokens.map((t) => t.toLowerCase());
    const score = (m: any) => {
      const first = String(m.firstName || "").toLowerCase();
      const last  = String(m.lastName  || "").toLowerCase();
      const first2 = String((m.legacyProfile as any)?.firstName2 || "").toLowerCase();
      const last2  = String((m.legacyProfile as any)?.lastName2  || "").toLowerCase();
      const memberNo = String(m.memberNumber || "").toLowerCase();

      // Check all token permutations against (first,last) and (last,first).
      const namePairs = [
        [first, last],
        [last, first],
        [first2, last2],
        [last2, first2],
        [first, last2],
        [last, first2],
      ];

      for (const [a, b] of namePairs) {
        const allStartWith = tLower.every((t, i) => (i === 0 ? a : b).startsWith(t) || (i === 0 ? b : a).startsWith(t));
        if (tLower.length === 2) {
          // Both tokens start their respective name part
          if (a.startsWith(tLower[0]) && b.startsWith(tLower[1])) return 0;
          if (a.startsWith(tLower[1]) && b.startsWith(tLower[0])) return 0;
          // One starts, one anywhere in the name part
          if (a.startsWith(tLower[0]) && b.includes(tLower[1])) return 1;
          if (a.startsWith(tLower[1]) && b.includes(tLower[0])) return 1;
          if (a.includes(tLower[0]) && b.startsWith(tLower[1])) return 1;
          if (a.includes(tLower[1]) && b.startsWith(tLower[0])) return 1;
          // Both appear anywhere in name parts
          if (a.includes(tLower[0]) && b.includes(tLower[1])) return 2;
          if (a.includes(tLower[1]) && b.includes(tLower[0])) return 2;
        } else if (allStartWith) {
          return 0;
        }
      }
      // All tokens appear somewhere in the full name string
      const fullName = `${first} ${last} ${first2} ${last2}`.trim();
      if (tLower.every((t) => fullName.includes(t))) return 3;
      if (tLower.every((t) => memberNo.includes(t))) return 4;
      return 5;
    };
    members = members.sort((a, b) => score(a) - score(b));
  }

  // Same count the Total Referred filter uses: one per membership, not per property row.
  const referralCountByMember = await loadReferralCounts();
  for (const m of members) {
    (m as Record<string, unknown>).referralCount = referralCountByMember.get(String(m._id)) || 0;
  }

  // When slim mode is on (workbench initial load / search), return the true
  // total member count so the UI can display "Record N of M (X total)".
  const total = slim
    ? await Member.countDocuments(activeOnly ? { role: "member", $and: [activeMemberClause()] } : { role: "member" })
    : undefined;

  res.json({ members, ...(total != null ? { total } : {}) });
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.status(500).json({ error: "Could not load members" });
  }
});

function normPersonName(first?: string | null, last?: string | null): string {
  return `${String(first || "").trim()} ${String(last || "").trim()}`.replace(/\s+/g, " ").toLowerCase();
}

function normStreetAddress(addressLine1?: string | null, city?: string | null, postalCode?: string | null): string {
  return [addressLine1, city, postalCode]
    .map((p) => String(p || "").trim().replace(/\s+/g, " ").toLowerCase())
    .join("|");
}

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

/**
 * Unlinked accounts that share a first + last name but sit at different addresses.
 * Staff open the record that should stay primary, then grab the others.
 */
router.get("/members/same-name-addresses", async (_req, res) => {
  const rows = await Member.find({
    role: "member",
    $or: [{ primaryMemberId: null }, { primaryMemberId: { $exists: false } }],
  })
    .select("firstName lastName memberNumber addressLine1 city state postalCode createdAt")
    .lean();

  const byName = new Map<string, typeof rows>();
  for (const row of rows) {
    const key = normPersonName(row.firstName, row.lastName);
    if (!key || key === " ") continue;
    const list = byName.get(key);
    if (list) list.push(row);
    else byName.set(key, [row]);
  }

  const groups: Array<{ name: string; records: SameNameRecord[] }> = [];
  const candidateIds: mongoose.Types.ObjectId[] = [];
  for (const list of byName.values()) {
    if (list.length < 2) continue;
    const addresses = new Set(list.map((r) => normStreetAddress(r.addressLine1, r.city, r.postalCode)));
    if (addresses.size < 2) continue;
    candidateIds.push(...list.map((r) => r._id as mongoose.Types.ObjectId));
    groups.push({
      name: `${list[0].firstName || ""} ${list[0].lastName || ""}`.replace(/\s+/g, " ").trim(),
      records: list.map((r) => ({
        _id: String(r._id),
        memberNumber: r.memberNumber || "",
        firstName: r.firstName || "",
        lastName: r.lastName || "",
        addressLine1: r.addressLine1 || "",
        city: r.city || "",
        state: r.state || "",
        postalCode: r.postalCode || "",
        linkedPropertyCount: 0,
      })),
    });
  }

  if (candidateIds.length) {
    const childCounts = await Member.aggregate<{ _id: mongoose.Types.ObjectId; n: number }>([
      { $match: { role: "member", primaryMemberId: { $in: candidateIds } } },
      { $group: { _id: "$primaryMemberId", n: { $sum: 1 } } },
    ]);
    const countById = new Map(childCounts.map((c) => [String(c._id), c.n]));
    for (const group of groups) {
      for (const record of group.records) {
        record.linkedPropertyCount = countById.get(record._id) || 0;
      }
      group.records.sort((a, b) => b.linkedPropertyCount - a.linkedPropertyCount || a.memberNumber.localeCompare(b.memberNumber));
    }
  }

  groups.sort((a, b) => a.name.localeCompare(b.name));
  res.json({ groups });
});

/** One row per referred membership, preferring the primary record over a linked property. */
function visibleReferralsMade<T>(rows: T[]): T[] {
  const memberOf = (row: T) =>
    (row as { newMemberId?: { _id?: unknown; primaryMemberId?: unknown } | null }).newMemberId;
  const seen = new Set<string>();
  const kept = new Set<T>();
  const primariesFirst = [...rows].sort(
    (a, b) => Number(Boolean(memberOf(a)?.primaryMemberId)) - Number(Boolean(memberOf(b)?.primaryMemberId))
  );
  for (const row of primariesFirst) {
    const member = memberOf(row);
    if (!member?._id) continue;
    const key = String(member.primaryMemberId || member._id);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.add(row);
  }
  return rows.filter((row) => kept.has(row));
}

router.get("/members/:id", async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const member = await Member.findById(req.params.id)
    .populate("oilCompanyId")
    .populate("referredByMemberId", "firstName lastName email memberNumber legacyProfile.legacyId");
  if (!member || member.role !== "member") {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const [billingEvents, activity, communications, referral, referralsMade] = await Promise.all([
    BillingEvent.find({ memberId: member._id }).sort({ createdAt: -1 }).limit(200).lean(),
    ActivityLog.find({ memberId: member._id }).sort({ createdAt: -1 }).limit(100).lean(),
    CommunicationLog.find({ memberId: member._id }).sort({ createdAt: -1 }).limit(50).lean(),
    Referral.findOne({ newMemberId: member._id }).populate("referrerMemberId", "firstName lastName email memberNumber legacyProfile.legacyId").lean(),
    Referral.find({ referrerMemberId: member._id })
      .sort({ creditedAt: -1 })
      .populate("newMemberId", "firstName lastName email memberNumber primaryMemberId legacyProfile.legacyId")
      .lean(),
  ]);

  const billing = await billingRowsForMember(member, billingEvents);
  await syncNotPaidFlag(member, billing as Array<{ billingYear?: unknown; status?: unknown; kind?: unknown }>);
  res.json({ member, billing, activity, communications, referral, referralsMade: visibleReferralsMade(referralsMade) });
});

const PAID_MEMBERSHIP_STATUS = new Set(["succeeded", "waived", "paid", "mock"]);

function legacyPaymentRows(member: { legacyProfile?: unknown }) {
  return ((member.legacyProfile as { paymentsHistory?: Array<Record<string, unknown>> } | null)?.paymentsHistory || []).map(
    (p, i) => ({
      _id: `legacy-${i}`,
      kind: String(p.entryType || "").toLowerCase() === "new" ? "registration" : String(p.entryType || "").toLowerCase() === "referral" ? "manual_adjustment" : "annual",
      status: p.feeWaived ? "waived" : "paid",
      amountCents: Number(p.amountCents) || 0,
      billingYear: p.billingYear,
      createdAt: p.date || new Date().toISOString(),
      manualEntry: true,
      paymentMethod: p.paymentMethod || "",
      checkNumber: p.checkNumber || "",
      entryType: String(p.entryType || "renew").toLowerCase(),
      paidDate: p.date || null,
      legacy: true,
    })
  );
}

/** Billing events plus imported Approach rows. Replacing the list with events alone drops the old years. */
async function billingRowsForMember(
  member: { _id: mongoose.Types.ObjectId; legacyProfile?: unknown },
  events?: unknown[]
) {
  const billingEvents =
    events ||
    (await BillingEvent.find({ memberId: member._id }).sort({ createdAt: -1 }).limit(200).lean());
  return [...billingEvents, ...legacyPaymentRows(member)];
}

/** Keep the Approach flag aligned with the April 1 dues year. */
async function syncNotPaidFlag(
  member: InstanceType<typeof Member>,
  billing: Array<{ billingYear?: unknown; status?: unknown; kind?: unknown }>
) {
  const years: number[] = [];
  for (const row of billing) {
    const y = typeof row.billingYear === "number" ? row.billingYear : Number(row.billingYear);
    if (!Number.isFinite(y)) continue;
    if (String(row.kind || "") === "registration") continue;
    if (!PAID_MEMBERSHIP_STATUS.has(String(row.status || ""))) continue;
    years.push(y);
  }
  const owed = owesCurrentYearDues(member, years);
  if (setNotPaidCurrentYear(member, owed, { respectManual: true })) await member.save();
}

// Admin correction: set / change / clear who referred this member.
router.put("/members/:id/referrer", async (req: AuthedRequest, res) => {
  const memberId = String(req.params.id);
  if (!mongoose.isValidObjectId(memberId)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const parsed = z
    .object({ referrerMemberId: z.string().nullable() })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const { referrerMemberId } = parsed.data;
  if (referrerMemberId && !mongoose.isValidObjectId(referrerMemberId)) {
    res.status(400).json({ error: "Invalid referrerMemberId" });
    return;
  }

  try {
    await setMemberReferrer(
      new mongoose.Types.ObjectId(memberId),
      referrerMemberId ? new mongoose.Types.ObjectId(referrerMemberId) : null
    );
  } catch (e) {
    res.status(400).json({ error: e instanceof Error ? e.message : "Update failed" });
    return;
  }

  await logActivity(
    new mongoose.Types.ObjectId(memberId),
    "referrer_updated",
    { referrerMemberId: referrerMemberId || null, adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );

  const [referral, referralsMade] = await Promise.all([
    Referral.findOne({ newMemberId: memberId })
      .populate("referrerMemberId", "firstName lastName email memberNumber legacyProfile.legacyId")
      .lean(),
    Referral.find({ referrerMemberId: memberId })
      .sort({ creditedAt: -1 })
      .populate("newMemberId", "firstName lastName email memberNumber primaryMemberId legacyProfile.legacyId")
      .lean(),
  ]);
  res.json({ referral, referralsMade: visibleReferralsMade(referralsMade) });
});

// Admin correction: edit an existing referral's credited date.
router.patch("/referrals/:referralId", async (req: AuthedRequest, res) => {
  const referralId = String(req.params.referralId);
  if (!mongoose.isValidObjectId(referralId)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const parsed = z
    .object({ creditedAt: z.string().min(1) })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const creditedAt = new Date(parsed.data.creditedAt);
  if (Number.isNaN(creditedAt.getTime())) {
    res.status(400).json({ error: "Invalid creditedAt" });
    return;
  }
  const referral = await Referral.findByIdAndUpdate(
    referralId,
    { creditedAt },
    { new: true }
  ).lean();
  if (!referral || Array.isArray(referral)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const referrerMemberId = (referral as unknown as { referrerMemberId: mongoose.Types.ObjectId }).referrerMemberId;
  await logActivity(
    referrerMemberId,
    "referral_date_updated",
    { referralId, creditedAt: creditedAt.toISOString(), adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );

  // Return the referrer's refreshed "referrals made" list for convenience.
  const referralsMade = await Referral.find({ referrerMemberId })
    .sort({ creditedAt: -1 })
    .populate("newMemberId", "firstName lastName email memberNumber primaryMemberId legacyProfile.legacyId")
    .lean();
  res.json({ referral, referralsMade: visibleReferralsMade(referralsMade) });
});

router.get("/members/:id/email-merge-data", async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  try {
    const merge = await loadMemberEmailMergeData(new mongoose.Types.ObjectId(req.params.id));
    res.json({ merge });
  } catch {
    res.status(404).json({ error: "Not found" });
  }
});

// Email is optional everywhere — treat a blank string as "no email" rather than
// rejecting it, so members can be saved without an email address.
const optionalEmail = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z.string().email().optional()
);

const patchMemberSchema = z.object({
  firstName: z.string().min(1).optional(),
  lastName: z.string().min(1).optional(),
  email: optionalEmail,
  phone: z.string().optional(),
  addressLine1: z.string().optional(),
  addressLine2: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  postalCode: z.string().optional(),
  oilCompanyId: z.string().nullable().optional(),
  status: z.enum(["active", "expired", "cancelled"]).optional(),
  notes: z.string().optional(),
  paymentMethod: z.enum(["card", "check"]).optional(),
  autoRenew: z.boolean().optional(),
  membershipPlan: z.enum(["standard", "senior", "lowVolume"]).optional(),
  legacyProfile: z.record(z.string(), z.unknown()).optional(),
});

router.patch("/members/:id", async (req: AuthedRequest, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const parsed = patchMemberSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const member = await Member.findById(req.params.id);
  if (!member || member.role !== "member") {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const body = parsed.data;
  if (body.oilCompanyId !== undefined) {
    if (body.oilCompanyId === null) {
      member.oilCompanyId = null;
    } else if (mongoose.isValidObjectId(body.oilCompanyId)) {
      const oc = await OilCompany.findById(body.oilCompanyId);
      if (!oc) {
        res.status(400).json({ error: "Invalid oil company" });
        return;
      }
      member.oilCompanyId = oc._id;
    }
  }
  if (body.status) member.status = body.status;
  if (body.firstName !== undefined) member.firstName = body.firstName;
  if (body.lastName !== undefined) member.lastName = body.lastName;
  if (body.email !== undefined) member.email = body.email.toLowerCase().trim();
  if (body.phone !== undefined) member.phone = body.phone;
  if (body.addressLine1 !== undefined) member.addressLine1 = body.addressLine1;
  if (body.addressLine2 !== undefined) member.addressLine2 = body.addressLine2;
  if (body.city !== undefined) member.city = body.city;
  if (body.state !== undefined) member.state = body.state;
  if (body.postalCode !== undefined) member.postalCode = body.postalCode;
  if (body.notes !== undefined) member.notes = body.notes;
  if (body.paymentMethod) {
    member.paymentMethod = body.paymentMethod;
    if (body.paymentMethod === "check") member.autoRenew = false;
  }
  if (body.autoRenew !== undefined) member.autoRenew = body.autoRenew;
  if (body.membershipPlan) {
    member.membershipPlan = body.membershipPlan;
    const lp =
      typeof member.legacyProfile === "object" && member.legacyProfile
        ? (member.legacyProfile as Record<string, unknown>)
        : {};
    member.legacyProfile = { ...lp, ...planFlags(body.membershipPlan) };
    member.markModified("legacyProfile");
  }
  if (body.legacyProfile !== undefined) {
    member.legacyProfile = {
      ...(typeof member.legacyProfile === "object" && member.legacyProfile ? member.legacyProfile : {}),
      ...body.legacyProfile,
    };
    member.markModified("legacyProfile");
    // Keep top-level billing flag in sync with the workbench Lifetime checkbox.
    if ("waiveFeeLifetime" in body.legacyProfile) {
      member.lifetimeAnnualFeeWaived = Boolean(
        (member.legacyProfile as { waiveFeeLifetime?: boolean }).waiveFeeLifetime
      );
    }
  }
  syncMembershipPlanFields(member);
  // Linked additional properties always stay on free/lifetime membership.
  if (member.primaryMemberId) {
    member.lifetimeAnnualFeeWaived = true;
    const lp =
      typeof member.legacyProfile === "object" && member.legacyProfile
        ? (member.legacyProfile as Record<string, unknown>)
        : {};
    if (!lp.waiveFeeLifetime) {
      member.legacyProfile = { ...lp, waiveFeeLifetime: true };
      member.markModified("legacyProfile");
    }
  }
  await member.save();

  // Mirror linked property addresses onto the primary member's properties[] for the portal.
  if (
    member.primaryMemberId &&
    (body.addressLine1 !== undefined ||
      body.addressLine2 !== undefined ||
      body.city !== undefined ||
      body.state !== undefined ||
      body.postalCode !== undefined) &&
    String(member.addressLine1 || "").trim()
  ) {
    const primary = await Member.findById(member.primaryMemberId);
    if (primary) {
      if (!Array.isArray(primary.properties)) {
        primary.properties = [] as typeof primary.properties;
      }
      const props = primary.properties as Array<{
        _id?: { equals?(id: mongoose.Types.ObjectId): boolean; toString(): string };
        label?: string;
        addressLine1?: string;
        addressLine2?: string;
        city?: string;
        state?: string;
        postalCode?: string;
        isPrimary?: boolean;
        linkedMemberId?: mongoose.Types.ObjectId;
      }>;
      const existing = props.find(
        (p) => p.linkedMemberId && String(p.linkedMemberId) === String(member._id)
      );
      if (existing) {
        existing.label = existing.label || "Additional property";
        existing.addressLine1 = member.addressLine1 || "";
        existing.addressLine2 = member.addressLine2 || "";
        existing.city = member.city || "";
        existing.state = member.state || "";
        existing.postalCode = member.postalCode || "";
        existing.isPrimary = false;
      } else {
        props.push({
          label: "Additional property",
          addressLine1: member.addressLine1 || "",
          addressLine2: member.addressLine2 || "",
          city: member.city || "",
          state: member.state || "",
          postalCode: member.postalCode || "",
          isPrimary: false,
          linkedMemberId: member._id,
        });
      }
      primary.markModified("properties");
      await primary.save();
    }
  }

  await logActivity(
    member._id,
    "admin_member_updated",
    { fields: body, adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );

  // Note: assigning an oil company no longer sends an automatic email to the member.

  res.json({ member });
});

function ordinalPropertyLabel(n: number): string {
  const abs = Math.abs(n);
  const mod100 = abs % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th property`;
  switch (abs % 10) {
    case 1:
      return `${n}st property`;
    case 2:
      return `${n}nd property`;
    case 3:
      return `${n}rd property`;
    default:
      return `${n}th property`;
  }
}

function formatPrimaryPaymentNote(m: {
  addressLine1?: string | null;
  city?: string | null;
  state?: string | null;
  postalCode?: string | null;
}): string {
  const street = String(m.addressLine1 || "").trim();
  if (street) return `Primary property / ${street}`;
  const cityLine = [m.city, m.state, m.postalCode].filter((p) => String(p || "").trim()).join(", ");
  return cityLine ? `Primary property / ${cityLine}` : "Primary property";
}

/**
 * Create an additional property record linked to this member's primary membership.
 * Matches legacy Approach: one paid primary + free/lifetime linked properties.
 */
const addPropertySchema = z.object({
  addressLine1: z.string().max(200).optional(),
  addressLine2: z.string().max(200).optional(),
  city: z.string().max(120).optional(),
  state: z.string().max(120).optional(),
  postalCode: z.string().max(40).optional(),
});

router.post("/members/:id/properties", async (req: AuthedRequest, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  // The workbench "Add Property" form collects the new address up front; older
  // callers may still POST an empty body, in which case the address stays blank
  // and is filled in later by editing the record.
  const parsedAddress = addPropertySchema.safeParse(req.body ?? {});
  if (!parsedAddress.success) {
    res.status(400).json({ error: parsedAddress.error.flatten() });
    return;
  }
  const addr = parsedAddress.data;

  const source = await Member.findById(req.params.id);
  if (!source || source.role !== "member") {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const primaryId = source.primaryMemberId || source._id;
  const primary = source.primaryMemberId
    ? await Member.findById(source.primaryMemberId)
    : source;
  if (!primary || primary.role !== "member") {
    res.status(404).json({ error: "Primary member not found" });
    return;
  }

  const linkedCount = await Member.countDocuments({
    role: "member",
    primaryMemberId: primaryId,
  });
  // Property # = primary (1) + existing linked + this new one
  const propertyNumber = linkedCount + 2;
  const paymentNotes = ordinalPropertyLabel(propertyNumber);

  const primaryLp =
    typeof primary.legacyProfile === "object" && primary.legacyProfile
      ? (primary.legacyProfile as Record<string, unknown>)
      : {};
  let primaryDirty = false;
  const existingPrimaryNotes = String(primaryLp.paymentNotes ?? "").trim();
  if (!existingPrimaryNotes) {
    primary.legacyProfile = {
      ...primaryLp,
      paymentNotes: formatPrimaryPaymentNote(primary),
    };
    primary.markModified("legacyProfile");
    primaryDirty = true;
  }

  // Keep the primary address on properties[] for the member portal.
  if (!Array.isArray(primary.properties)) {
    primary.properties = [] as typeof primary.properties;
  }
  const hasPrimaryRow = (primary.properties as Array<{ isPrimary?: boolean }>).some((p) => p.isPrimary);
  if (!hasPrimaryRow && primary.addressLine1) {
    primary.properties.unshift({
      label: "Primary",
      addressLine1: primary.addressLine1 || "",
      addressLine2: primary.addressLine2 || "",
      city: primary.city || "",
      state: primary.state || "",
      postalCode: primary.postalCode || "",
      isPrimary: true,
    });
    primaryDirty = true;
  }
  if (primaryDirty) await primary.save();

  const passwordHash = await bcrypt.hash(`Temp-${Date.now()}`, 10);
  const member = await Member.create({
    memberNumber: await nextMemberNumber(),
    // Email stays on the primary — unique index; contact staff via primary record.
    email: undefined,
    passwordHash,
    firstName: primary.firstName,
    lastName: primary.lastName,
    phone: primary.phone || "",
    phoneDigits: primary.phoneDigits || "",
    addressLine1: addr.addressLine1 || "",
    addressLine2: addr.addressLine2 || "",
    city: addr.city || "",
    state: addr.state || "",
    postalCode: addr.postalCode || "",
    role: "member",
    status: "active",
    signedUpVia: "admin",
    notes: "",
    paymentMethod: "check",
    autoRenew: false,
    primaryMemberId: primaryId,
    lifetimeAnnualFeeWaived: true,
    nextAnnualBillingDate: primary.nextAnnualBillingDate || firstRenewalAfterJoin(new Date()),
    legacyProfile: {
      midName1: primaryLp.midName1 || "",
      suffix1: primaryLp.suffix1 || "",
      phone2: primaryLp.phone2 || "",
      phone3: primaryLp.phone3 || "",
      phoneType1: primaryLp.phoneType1 || "",
      phoneType2: primaryLp.phoneType2 || "",
      phoneType3: primaryLp.phoneType3 || "",
      waiveFeeLifetime: true,
      paymentNotes,
      registrationPaymentStatus: "waived",
      workbenchMemberStatus: "ACTIVE",
      linkedFromMemberNumber: primary.memberNumber || "",
    },
  });

  // When an address was supplied up front, mirror it onto the primary's
  // properties[] so the member portal lists the new property immediately —
  // same shape the PUT handler maintains when a linked address is edited.
  if (String(member.addressLine1 || "").trim()) {
    if (!Array.isArray(primary.properties)) {
      primary.properties = [] as typeof primary.properties;
    }
    (primary.properties as Array<{
      label?: string;
      addressLine1?: string;
      addressLine2?: string;
      city?: string;
      state?: string;
      postalCode?: string;
      isPrimary?: boolean;
      linkedMemberId?: mongoose.Types.ObjectId;
    }>).push({
      label: "Additional property",
      addressLine1: member.addressLine1 || "",
      addressLine2: member.addressLine2 || "",
      city: member.city || "",
      state: member.state || "",
      postalCode: member.postalCode || "",
      isPrimary: false,
      linkedMemberId: member._id,
    });
    primary.markModified("properties");
    await primary.save();
  }

  await logActivity(
    member._id,
    "admin_property_added",
    { primaryMemberId: String(primaryId), propertyNumber, adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );

  res.status(201).json({ member, primaryMemberId: String(primaryId) });
});

/** List primary + linked property records for navigation in the workbench. */
router.get("/members/:id/property-group", async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  type PropertyGroupRow = {
    _id: mongoose.Types.ObjectId;
    role?: string;
    memberNumber?: string | null;
    firstName?: string | null;
    lastName?: string | null;
    addressLine1?: string | null;
    city?: string | null;
    state?: string | null;
    postalCode?: string | null;
    primaryMemberId?: mongoose.Types.ObjectId | null;
    legacyProfile?: unknown;
    lifetimeAnnualFeeWaived?: boolean | null;
  };

  const member = (await Member.findById(req.params.id).lean()) as PropertyGroupRow | null;
  if (!member || member.role !== "member") {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const primaryId = member.primaryMemberId || member._id;
  const [primaryRaw, linkedRaw] = await Promise.all([
    Member.findById(primaryId)
      .select(
        "memberNumber firstName lastName addressLine1 city state postalCode primaryMemberId legacyProfile lifetimeAnnualFeeWaived"
      )
      .lean(),
    Member.find({ role: "member", primaryMemberId: primaryId })
      .select(
        "memberNumber firstName lastName addressLine1 city state postalCode primaryMemberId legacyProfile lifetimeAnnualFeeWaived"
      )
      .sort({ createdAt: 1 })
      .lean(),
  ]);
  const primary = primaryRaw as PropertyGroupRow | null;
  const linked = linkedRaw as PropertyGroupRow[];
  if (!primary) {
    res.status(404).json({ error: "Primary member not found" });
    return;
  }

  const serialize = (m: PropertyGroupRow) => {
    const lp =
      typeof m.legacyProfile === "object" && m.legacyProfile
        ? (m.legacyProfile as Record<string, unknown>)
        : {};
    return {
      _id: String(m._id),
      memberNumber: m.memberNumber || "",
      firstName: m.firstName || "",
      lastName: m.lastName || "",
      addressLine1: m.addressLine1 || "",
      city: m.city || "",
      state: m.state || "",
      postalCode: m.postalCode || "",
      isPrimary: !m.primaryMemberId,
      lifetime: Boolean(m.lifetimeAnnualFeeWaived || lp.waiveFeeLifetime),
      paymentNotes: String(lp.paymentNotes ?? ""),
    };
  };

  res.json({
    primaryMemberId: String(primaryId),
    properties: [serialize(primary), ...linked.map(serialize)],
  });
});

/** Other unlinked accounts with this member's name at a different address. */
router.get("/members/:id/same-name-addresses", async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const member = (await Member.findById(req.params.id)
    .select("firstName lastName addressLine1 city postalCode role")
    .lean()) as {
    _id: mongoose.Types.ObjectId;
    role?: string;
    firstName?: string | null;
    lastName?: string | null;
    addressLine1?: string | null;
    city?: string | null;
    postalCode?: string | null;
  } | null;
  if (!member || member.role !== "member") {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const name = normPersonName(member.firstName, member.lastName);
  if (!name.trim()) {
    res.json({ records: [] });
    return;
  }
  const escapeRx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const first = String(member.firstName || "").trim().replace(/\s+/g, " ");
  const last = String(member.lastName || "").trim().replace(/\s+/g, " ");
  const others = await Member.find({
    role: "member",
    _id: { $ne: member._id },
    $or: [{ primaryMemberId: null }, { primaryMemberId: { $exists: false } }],
    firstName: new RegExp(`^${escapeRx(first)}$`, "i"),
    lastName: new RegExp(`^${escapeRx(last)}$`, "i"),
  })
    .select("firstName lastName memberNumber addressLine1 city state postalCode")
    .limit(40)
    .lean();

  const mine = normStreetAddress(member.addressLine1, member.city, member.postalCode);
  const different = others.filter(
    (row) =>
      normPersonName(row.firstName, row.lastName) === name &&
      normStreetAddress(row.addressLine1, row.city, row.postalCode) !== mine
  );
  const ids = different.map((row) => row._id as mongoose.Types.ObjectId);
  const childCounts = ids.length
    ? await Member.aggregate<{ _id: mongoose.Types.ObjectId; n: number }>([
        { $match: { role: "member", primaryMemberId: { $in: ids } } },
        { $group: { _id: "$primaryMemberId", n: { $sum: 1 } } },
      ])
    : [];
  const countById = new Map(childCounts.map((c) => [String(c._id), c.n]));
  res.json({
    records: different.map((row) => ({
      _id: String(row._id),
      memberNumber: row.memberNumber || "",
      firstName: row.firstName || "",
      lastName: row.lastName || "",
      addressLine1: row.addressLine1 || "",
      city: row.city || "",
      state: row.state || "",
      postalCode: row.postalCode || "",
      linkedPropertyCount: countById.get(String(row._id)) || 0,
    })),
  });
});

/**
 * Link an existing member record as an additional (free/lifetime) property under
 * this member's primary membership — the "grabber" workflow.
 * Body: { existingMemberId: string }
 */
router.post("/members/:id/adopt-property", async (req: AuthedRequest, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const { existingMemberId } = req.body ?? {};
  if (!existingMemberId || !mongoose.isValidObjectId(existingMemberId)) {
    res.status(400).json({ error: "existingMemberId is required and must be a valid id" });
    return;
  }
  if (String(existingMemberId) === String(req.params.id)) {
    res.status(400).json({ error: "Cannot link a member to itself" });
    return;
  }

  const source = await Member.findById(req.params.id);
  if (!source || source.role !== "member") {
    res.status(404).json({ error: "Member not found" });
    return;
  }
  const primaryId = source.primaryMemberId || source._id;
  const primary = source.primaryMemberId
    ? await Member.findById(source.primaryMemberId)
    : source;
  if (!primary || primary.role !== "member") {
    res.status(404).json({ error: "Primary member not found" });
    return;
  }

  const existing = await Member.findById(existingMemberId);
  if (!existing || existing.role !== "member") {
    res.status(404).json({ error: "Existing member not found" });
    return;
  }
  if (existing.primaryMemberId) {
    res.status(409).json({ error: "That member is already linked to another primary membership" });
    return;
  }
  const existingChildCount = await Member.countDocuments({
    role: "member",
    primaryMemberId: existing._id,
  });
  if (existingChildCount > 0) {
    res.status(409).json({
      error: "That member already has linked properties. Grab those records individually, or unlink them first.",
    });
    return;
  }

  // Set the existing member as a linked property under this primary.
  existing.primaryMemberId = primaryId as mongoose.Types.ObjectId;
  existing.lifetimeAnnualFeeWaived = true;
  const existingLp =
    typeof existing.legacyProfile === "object" && existing.legacyProfile
      ? (existing.legacyProfile as Record<string, unknown>)
      : {};
  existing.legacyProfile = {
    ...existingLp,
    waiveFeeLifetime: true,
    linkedFromMemberNumber: primary.memberNumber || "",
  };
  existing.markModified("legacyProfile");
  await existing.save();

  // Mirror the existing member's address onto primary's properties[] if it has one.
  if (String(existing.addressLine1 || "").trim()) {
    if (!Array.isArray(primary.properties)) {
      primary.properties = [] as typeof primary.properties;
    }
    const props = primary.properties as Array<{
      label?: string;
      addressLine1?: string;
      addressLine2?: string;
      city?: string;
      state?: string;
      postalCode?: string;
      isPrimary?: boolean;
      linkedMemberId?: mongoose.Types.ObjectId;
    }>;
    const already = props.find(
      (p) => p.linkedMemberId && String(p.linkedMemberId) === String(existing._id)
    );
    if (!already) {
      // Ensure primary address row exists first.
      if (!props.some((p) => p.isPrimary) && primary.addressLine1) {
        props.unshift({
          label: "Primary",
          addressLine1: primary.addressLine1 || "",
          addressLine2: primary.addressLine2 || "",
          city: primary.city || "",
          state: primary.state || "",
          postalCode: primary.postalCode || "",
          isPrimary: true,
        });
      }
      props.push({
        label: "Additional property",
        addressLine1: existing.addressLine1 || "",
        addressLine2: existing.addressLine2 || "",
        city: existing.city || "",
        state: existing.state || "",
        postalCode: existing.postalCode || "",
        isPrimary: false,
        linkedMemberId: existing._id,
      });
      primary.markModified("properties");
      await primary.save();
    }
  }

  await logActivity(
    existing._id,
    "admin_property_adopted",
    { primaryMemberId: String(primaryId), adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );

  res.status(200).json({ member: existing });
});

const createMemberSchema = z.object({
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  email: optionalEmail,
  phone: z.string().optional().default(""),
  addressLine1: z.string().optional().default(""),
  addressLine2: z.string().optional().default(""),
  city: z.string().optional().default(""),
  state: z.string().optional().default(""),
  postalCode: z.string().optional().default(""),
  status: z.enum(["active", "expired", "cancelled"]).optional().default("active"),
  notes: z.string().optional().default(""),
  signedUpVia: z.enum(["web", "phone", "admin"]).optional().default("admin"),
});

async function nextMemberNumber(): Promise<string> {
  const last = (await Member.findOne({ role: "member", memberNumber: { $regex: /^OC-\d+$/ } })
    .sort({ createdAt: -1 })
    .select("memberNumber")
    .lean()) as { memberNumber?: string } | null;
  const n = last?.memberNumber ? Number(last.memberNumber.replace("OC-", "")) : 1000;
  return `OC-${String((Number.isFinite(n) ? n : 1000) + 1).padStart(6, "0")}`;
}


/**
 * Undo the grabber: turn a linked additional property back into its own paid
 * membership. It comes off lifetime, drops off the primary's property list, and
 * renews on its own from then on.
 */
router.post("/members/:id/unlink-property", async (req: AuthedRequest, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const member = await Member.findById(req.params.id);
  if (!member || member.role !== "member") {
    res.status(404).json({ error: "Member not found" });
    return;
  }
  if (!member.primaryMemberId) {
    res.status(400).json({ error: "This record is not a linked property" });
    return;
  }
  const primaryId = member.primaryMemberId;

  member.primaryMemberId = null;
  member.lifetimeAnnualFeeWaived = false;
  const lp =
    typeof member.legacyProfile === "object" && member.legacyProfile
      ? { ...(member.legacyProfile as Record<string, unknown>) }
      : {};
  lp.waiveFeeLifetime = false;
  delete lp.linkedFromMemberNumber;
  member.legacyProfile = lp;
  member.markModified("legacyProfile");
  await member.save();

  const primary = await Member.findById(primaryId);
  if (primary && Array.isArray(primary.properties)) {
    const props = primary.properties as Array<{ linkedMemberId?: mongoose.Types.ObjectId | null }>;
    const kept = props.filter((p) => !p.linkedMemberId || String(p.linkedMemberId) !== String(member._id));
    if (kept.length !== props.length) {
      primary.properties = kept as typeof primary.properties;
      await primary.save();
    }
  }

  await logActivity(
    member._id,
    "admin_property_unlinked",
    { primaryMemberId: String(primaryId), adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );
  res.json({ ok: true, member: member.toObject() });
});

router.post("/members/register", async (req: AuthedRequest, res) => {
  const parsed = registerMemberSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }

  const result = await registerMember(parsed.data, {
    signedUpVia: "phone",
    adminId: req.userId,
    allowApplicationFeeWaiver: true,
  });
  if (!result.ok) {
    res.status(result.status).json({
      error: result.error,
      ...(result.detail ? { detail: result.detail } : {}),
      ...result.extra,
    });
    return;
  }

  const member = result.member;
  res.status(201).json({
    member: {
      _id: String(member._id),
      email: member.email,
      firstName: member.firstName,
      lastName: member.lastName,
      memberNumber: member.memberNumber,
      oilCompanyId: member.oilCompanyId,
    },
  });
});

router.post("/members", async (req: AuthedRequest, res) => {
  const parsed = createMemberSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const payload = parsed.data;
  // Email is optional — members can be saved without one.
  const email = payload.email?.toLowerCase().trim() || undefined;
  if (email) {
    const exists = await Member.findOne({ email }).lean();
    if (exists) {
      res.status(400).json({ error: "Email already in use" });
      return;
    }
  }

  const passwordHash = await bcrypt.hash(`Temp-${Date.now()}`, 10);
  const member = await Member.create({
    memberNumber: await nextMemberNumber(),
    email,
    passwordHash,
    firstName: payload.firstName,
    lastName: payload.lastName,
    phone: payload.phone,
    addressLine1: payload.addressLine1,
    addressLine2: payload.addressLine2,
    city: payload.city,
    state: payload.state,
    postalCode: payload.postalCode,
    role: "member",
    status: payload.status,
    signedUpVia: payload.signedUpVia,
    notes: payload.notes,
    paymentMethod: "check",
    autoRenew: false,
    nextAnnualBillingDate: firstRenewalAfterJoin(new Date()),
  });

  await logActivity(
    member._id,
    "admin_member_created",
    { adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );

  res.status(201).json({ member });
});

const addNoteSchema = z.object({
  text: z.string().min(1),
});

router.post("/members/:id/notes", async (req: AuthedRequest, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const parsed = addNoteSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const member = await Member.findById(req.params.id);
  if (!member || member.role !== "member") {
    res.status(404).json({ error: "Not found" });
    return;
  }

  // Get admin info for attribution
  const admin = await Member.findById(req.userId).select("email firstName lastName").lean() as { email?: string; firstName?: string; lastName?: string } | null;
  const createdBy = admin ? `${admin.firstName || ""} ${admin.lastName || ""}`.trim() || admin.email || "admin" : "admin";

  const newNote = {
    text: parsed.data.text,
    createdAt: new Date(),
    createdBy,
  };

  // Initialize notesHistory array if not present
  if (!Array.isArray(member.notesHistory)) {
    member.notesHistory = [];
  }

  member.notesHistory.push(newNote);
  await member.save();

  await logActivity(
    member._id,
    "admin_note_added",
    { notePreview: parsed.data.text.slice(0, 100), adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );

  res.json({ ok: true, note: newNote, notesHistory: member.notesHistory });
});

/**
 * Manually add a payment-history line (checks, money orders, refunds, waivers).
 * These are staff-entered records — no card is charged.
 */
const manualBillingSchema = z.object({
  billingYear: z.number().int().min(1900).max(3000),
  waived: z.enum(["yes", "no", "refund"]).default("no"),
  paidDate: z.string().optional(),
  amountCents: z.number().int().min(0),
  method: z.enum(["", "authorize.net", "check", "money_order"]).default(""),
  type: z.enum(["new", "renew", "referral"]).default("renew"),
  checkNumber: z.string().max(60).optional(),
});

function refreshedBilling(member: { _id: mongoose.Types.ObjectId; legacyProfile?: unknown }) {
  return billingRowsForMember(member);
}

function renewalSummary(member: {
  nextAnnualBillingDate?: Date | null;
  referralWaiveCredits?: number | null;
  renewalOnHold?: boolean | null;
  renewalHoldReason?: string | null;
  legacyProfile?: unknown;
}) {
  return {
    nextAnnualBillingDate: member.nextAnnualBillingDate ?? null,
    referralWaiveCredits: member.referralWaiveCredits ?? 0,
    renewalOnHold: Boolean(member.renewalOnHold),
    renewalHoldReason: member.renewalHoldReason || "",
    notPaidCurrentYr: Boolean((member.legacyProfile as { notPaidCurrentYr?: boolean } | null)?.notPaidCurrentYr),
  };
}

function formatJuneFirst(d: Date): string {
  return `June 1, ${d.getUTCFullYear()}`;
}

router.post("/members/:id/billing", async (req: AuthedRequest, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const parsed = manualBillingSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const member = await Member.findById(req.params.id);
  if (!member || member.role !== "member") {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const body = parsed.data;
  const status = body.waived === "yes" ? "waived" : body.waived === "refund" ? "refund" : "succeeded";
  const paidDate = body.paidDate ? new Date(body.paidDate) : new Date();
  const coversDuesYear =
    (status === "succeeded" || status === "waived") &&
    (body.type === "renew" || body.type === "referral") &&
    body.billingYear >= duesCollectionYear();
  const clearedNotPaid = coversDuesYear && setNotPaidCurrentYear(member, false);
  let memberSaved = false;

  // A waived referral line is a referral credit: skip the member's next renewal by
  // moving it out one year (e.g. June 1, 2027 → June 1, 2028). Lifetime members never
  // pay renewals, so their date is left alone.
  let advancedRenewalFrom: Date | null = null;
  let consumedReferralCredit = false;
  let description = "Manual payment entry";
  if (body.type === "referral" && status === "waived" && !member.lifetimeAnnualFeeWaived) {
    advancedRenewalFrom = new Date(member.nextAnnualBillingDate);
    member.nextAnnualBillingDate = followingJuneFirst(advancedRenewalFrom);
    // Credits earned automatically at signup are applied here instead of on June 1,
    // so the same referral can't waive two years.
    if ((member.referralWaiveCredits || 0) > 0) {
      member.referralWaiveCredits = (member.referralWaiveCredits || 0) - 1;
      consumedReferralCredit = true;
    }
    await member.save();
    memberSaved = true;
    description = `Referral credit — renewal moved from ${formatJuneFirst(advancedRenewalFrom)} to ${formatJuneFirst(member.nextAnnualBillingDate)}`;
  }

  // Recording the missed renewal (paid or waived) takes the member off hold.
  if (body.type === "renew" && (status === "succeeded" || status === "waived") && clearRenewalHold(member)) {
    await member.save();
    memberSaved = true;
    if (description === "Manual payment entry") {
      description = `Renewal recorded — off hold; next renewal ${formatJuneFirst(member.nextAnnualBillingDate)}`;
    }
  }
  if (clearedNotPaid && !memberSaved) await member.save();

  await BillingEvent.create({
    memberId: member._id,
    kind: body.type === "new" ? "registration" : body.type === "referral" ? "manual_adjustment" : "annual",
    amountCents: body.amountCents,
    status,
    billingYear: body.billingYear,
    manualEntry: true,
    paymentMethod: body.method,
    checkNumber: body.checkNumber || "",
    entryType: body.type,
    paidDate: Number.isNaN(paidDate.getTime()) ? new Date() : paidDate,
    description,
    processedByAdminId: req.userId,
    advancedRenewalFrom,
    consumedReferralCredit,
  });

  await logActivity(
    member._id,
    "admin_billing_manual_added",
    {
      amountCents: body.amountCents,
      billingYear: body.billingYear,
      method: body.method,
      adminId: req.userId,
      ...(advancedRenewalFrom
        ? { renewalMovedFrom: advancedRenewalFrom.toISOString(), renewalMovedTo: member.nextAnnualBillingDate.toISOString() }
        : {}),
    },
    new mongoose.Types.ObjectId(req.userId!)
  );

  const billing = await refreshedBilling(member);
  await syncNotPaidFlag(member, billing as Array<{ billingYear?: unknown; status?: unknown; kind?: unknown }>);

  res.json({ ok: true, billing, member: renewalSummary(member) });
});

router.delete("/members/:id/billing/:billingId", async (req: AuthedRequest, res) => {
  if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(req.params.billingId)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const member = await Member.findById(req.params.id);
  if (!member || member.role !== "member") {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const event = await BillingEvent.findOne({ _id: req.params.billingId, memberId: member._id });
  if (!event) {
    res.status(404).json({ error: "Payment line not found" });
    return;
  }
  await event.deleteOne();

  // Deleting a referral credit line undoes the year it added to the renewal date.
  if (event.advancedRenewalFrom) {
    const current = new Date(member.nextAnnualBillingDate);
    const earliest = new Date(event.advancedRenewalFrom);
    const back = juneFirstYear(current.getUTCFullYear() - 1);
    member.nextAnnualBillingDate = back.getTime() < earliest.getTime() ? earliest : back;
    if (event.consumedReferralCredit) {
      member.referralWaiveCredits = (member.referralWaiveCredits || 0) + 1;
    }
    await member.save();
  }

  await syncNotPaidFlag(member, await billingRowsForMember(member) as Array<{ billingYear?: unknown; status?: unknown; kind?: unknown }>);

  await logActivity(
    member._id,
    "admin_billing_line_deleted",
    { billingId: req.params.billingId, amountCents: event.amountCents, adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );

  res.json({ ok: true, billing: await refreshedBilling(member), member: renewalSummary(member) });
});

router.delete("/members/:id", async (req: AuthedRequest, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const member = await Member.findById(req.params.id);
  if (!member || member.role !== "member") {
    res.status(404).json({ error: "Not found" });
    return;
  }
  await Promise.all([
    BillingEvent.deleteMany({ memberId: member._id }),
    ActivityLog.deleteMany({ memberId: member._id }),
    CommunicationLog.deleteMany({ memberId: member._id }),
    Referral.deleteMany({ $or: [{ newMemberId: member._id }, { referrerMemberId: member._id }] }),
  ]);
  await member.deleteOne();

  await logActivity(
    member._id,
    "admin_member_deleted",
    { adminId: req.userId, memberNumber: member.memberNumber },
    new mongoose.Types.ObjectId(req.userId!)
  );
  res.json({ ok: true });
});

router.get("/oil-companies", async (req, res) => {
  const includeInactive = String(req.query.includeInactive ?? "") === "1";
  const filter = includeInactive ? {} : { active: true };
  const list = await OilCompany.find(filter).sort({ name: 1 }).lean();
  res.json({ oilCompanies: list });
});

router.get("/referral-sources", async (_req, res) => {
  // Seed defaults on first use so the dropdown is never empty.
  if ((await ReferralSource.estimatedDocumentCount()) === 0) {
    await ReferralSource.insertMany(
      DEFAULT_REFERRAL_SOURCES.map((value) => ({ value })),
      { ordered: false }
    ).catch(() => {});
  }
  const list = await ReferralSource.find({ active: true }).sort({ value: 1 }).lean();
  res.json({ referralSources: list.map((r) => r.value) });
});

const referralSourceSchema = z.object({ value: z.string().trim().min(1) });

router.post("/referral-sources", async (req, res) => {
  const parsed = referralSourceSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const value = parsed.data.value.trim();
  // Case-insensitive dedupe: reuse the existing option if it already exists.
  const existing = (await ReferralSource.findOne({
    value: { $regex: `^${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" },
  }).lean()) as { _id: unknown; value: string; active: boolean } | null;
  if (existing) {
    if (!existing.active) {
      await ReferralSource.updateOne({ _id: existing._id }, { active: true });
    }
    res.status(200).json({ value: existing.value });
    return;
  }
  await ReferralSource.create({ value });
  res.status(201).json({ value });
});

router.get("/propane-companies", async (_req, res) => {
  const docs = await Member.aggregate<{ _id: string; count: number }>([
    {
      $project: {
        name: {
          $trim: {
            input: { $ifNull: ["$legacyProfile.propaneCompanyName", ""] },
          },
        },
      },
    },
    { $match: { name: { $ne: "" } } },
    { $group: { _id: "$name", count: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ]);
  const propaneCompanies = docs.map((d) => ({ name: d._id, count: d.count }));
  res.json({ propaneCompanies });
});

const oilCoSchema = z.object({
  name: z.string().min(1),
  contactEmail: z.string().optional().default(""),
  contactEmails: z.array(z.string()).optional().default([]),
  contactPhone: z.string().optional().default(""),
  notes: z.string().optional().default(""),
});

function normalizeOilCompanyEmails(contactEmails: string[] | undefined, contactEmail: string | undefined): string[] {
  const combined = [...(contactEmails || []), contactEmail || ""]
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  const uniq = Array.from(new Set(combined));
  return uniq.filter((email) => z.string().email().safeParse(email).success);
}

router.post("/oil-companies", async (req, res) => {
  const parsed = oilCoSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const body = parsed.data;
  const contactEmails = normalizeOilCompanyEmails(body.contactEmails, body.contactEmail);
  const oc = await OilCompany.create({
    ...body,
    contactEmails,
    contactEmail: contactEmails[0] || "",
  });
  res.status(201).json({ oilCompany: oc });
});

router.patch("/oil-companies/:id", async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const parsed = oilCoSchema.partial().safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const oc = await OilCompany.findById(req.params.id);
  if (!oc) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const body = parsed.data;
  if (body.name !== undefined) oc.name = body.name;
  if (body.contactEmail !== undefined || body.contactEmails !== undefined) {
    const nextEmails = normalizeOilCompanyEmails(body.contactEmails, body.contactEmail);
    oc.contactEmails = nextEmails;
    oc.contactEmail = nextEmails[0] || "";
  }
  if (body.contactPhone !== undefined) oc.contactPhone = body.contactPhone;
  if (body.notes !== undefined) oc.notes = body.notes;
  await oc.save();
  res.json({ oilCompany: oc });
});

router.delete("/oil-companies/:id", async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const oc = await OilCompany.findById(req.params.id);
  if (!oc) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  // Check if any members are assigned to this company
  const memberCount = await Member.countDocuments({ oilCompanyId: oc._id });
  if (memberCount > 0) {
    // Soft delete - just mark as inactive
    oc.active = false;
    await oc.save();
    res.json({ ok: true, softDeleted: true, message: `Company deactivated (${memberCount} members still assigned)` });
    return;
  }
  await oc.deleteOne();
  res.json({ ok: true });
});

router.get("/reports/summary", async (_req, res) => {
  const [
    totalMembers,
    activeMembers,
    byStatus,
    billingAgg,
    referralCount,
    lifetimeWaived,
    withOilCo,
  ] = await Promise.all([
    Member.countDocuments({ role: "member" }),
    Member.countDocuments({ role: "member", status: "active" }),
    Member.aggregate([
      { $match: { role: "member" } },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]),
    BillingEvent.aggregate([
      {
        $match: {
          status: { $in: ["succeeded", "mock"] },
          kind: { $in: ["registration", "annual"] },
        },
      },
      { $group: { _id: "$kind", totalCents: { $sum: "$amountCents" }, count: { $sum: 1 } } },
    ]),
    Referral.countDocuments(),
    Member.countDocuments({ role: "member", lifetimeAnnualFeeWaived: true }),
    Member.countDocuments({ role: "member", oilCompanyId: { $ne: null } }),
  ]);

  res.json({
    totalMembers,
    activeMembers,
    membersByStatus: Object.fromEntries(byStatus.map((x) => [x._id, x.count])),
    billingByKind: Object.fromEntries(
      billingAgg.map((x) => [x._id, { totalCents: x.totalCents, count: x.count }])
    ),
    totalReferralsRecorded: referralCount,
    membersWithLifetimeAnnualWaiver: lifetimeWaived,
    membersWithOilCompanyAssigned: withOilCo,
  });
});

router.get("/reports/billing-export", async (req, res) => {
  const from = req.query.from ? new Date(String(req.query.from)) : new Date(0);
  const to = req.query.to ? new Date(String(req.query.to)) : new Date();
  const events = await BillingEvent.find({
    createdAt: { $gte: from, $lte: to },
  })
    .populate("memberId", "memberNumber email firstName lastName")
    .sort({ createdAt: -1 })
    .lean();

  const rows = events.map((e) => {
    const m = e.memberId as unknown as {
      memberNumber?: string;
      email?: string;
      firstName?: string;
      lastName?: string;
    } | null;
    return {
      date: e.createdAt,
      kind: e.kind,
      status: e.status,
      amountCents: e.amountCents,
      billingYear: e.billingYear,
      memberNumber: m?.memberNumber,
      email: m?.email,
      name: m ? `${m.firstName} ${m.lastName}` : "",
    };
  });
  res.json({ rows });
});

function dayDiff(target: Date, from: Date = new Date()): number {
  const a = Date.UTC(from.getFullYear(), from.getMonth(), from.getDate());
  const b = Date.UTC(target.getFullYear(), target.getMonth(), target.getDate());
  return Math.round((b - a) / 86400000);
}

router.get("/renewals/dashboard", async (_req, res) => {
  const cycle = renewalCycle();
  const today = new Date();
  // legacyProfile is a Mixed path, so this projection is done in Mongo itself.
  const [members, paidGroups] = await Promise.all([
    Member.aggregate([
    { $match: { role: "member" } },
    {
      $project: {
        memberNumber: 1,
        firstName: 1,
        lastName: 1,
        email: 1,
        status: 1,
        paymentMethod: 1,
        autoRenew: 1,
        stripeCustomerId: 1,
        stripeDefaultPaymentMethodId: 1,
        authnetCustomerProfileId: 1,
        authnetPaymentProfileId: 1,
        authnetCardLast4: 1,
        authnetCardExpiry: 1,
        nextAnnualBillingDate: 1,
        lifetimeAnnualFeeWaived: 1,
        primaryMemberId: 1,
        membershipPlan: 1,
        renewalOnHold: 1,
        renewalHoldReason: 1,
        renewalHoldSince: 1,
        referralWaiveCredits: 1,
        "legacyProfile.waiveFeeLifetime": 1,
        "legacyProfile.oilWorkbenchStatus": 1,
        "legacyProfile.propaneStatus": 1,
        "legacyProfile.workbenchMemberStatus": 1,
        "legacyProfile.seniorMember": 1,
        "legacyProfile.seniorFlag": 1,
        "legacyProfile.lowVolume": 1,
        "legacyProfile.standardMembership": 1,
        "legacyProfile.notPaidCurrentYr": 1,
        "legacyProfile.notPaidCurrentYrManual": 1,
        "legacyProfile.paymentsHistory.billingYear": 1,
        "legacyProfile.paymentsHistory.paymentMethod": 1,
      },
    },
    ]),
    BillingEvent.aggregate<{ _id: mongoose.Types.ObjectId; years: number[] }>([
      {
        $match: {
          status: { $in: ["succeeded", "waived", "paid", "mock"] },
          kind: { $in: ["annual", "manual_adjustment"] },
        },
      },
      { $group: { _id: "$memberId", years: { $addToSet: "$billingYear" } } },
    ]),
  ]);
  const paidYearsByMember = new Map(paidGroups.map((row) => [String(row._id), row.years || []]));

  const normalized = members.map((mm) => {
    const due = mm.nextAnnualBillingDate ? new Date(mm.nextAnnualBillingDate) : null;
    const daysUntilDue = due ? dayDiff(due, today) : null;
    const lane = classifyRenewalMember(mm, cycle, paidYearsByMember.get(String(mm._id)));
    const amountCents = lane.lifetime ? 0 : renewalAmountCents(mm);
    return {
      _id: mm._id,
      memberNumber: mm.memberNumber,
      firstName: mm.firstName,
      lastName: mm.lastName,
      email: mm.email,
      status: mm.status,
      paymentMethod: mm.paymentMethod,
      autoRenew: lane.autoRenew,
      daysUntilDue,
      renewalOnHold: mm.renewalOnHold,
      renewalHoldReason: mm.renewalHoldReason,
      renewalHoldSince: mm.renewalHoldSince,
      authnetPaymentProfileId: mm.authnetPaymentProfileId,
      authnetCardLast4: mm.authnetCardLast4,
      authnetCardExpiry: mm.authnetCardExpiry,
      membershipPlan: mm.membershipPlan,
      amountCents,
      lifetime: lane.lifetime,
      isAutoRenewLane: lane.autoRenew,
      isManualLane: lane.manual,
      paidCurrent: lane.paidCurrent,
      paymentFailed: lane.paymentFailed,
      classifiedOnHold: lane.onHold,
      owesDues: (() => {
        const lp = (mm.legacyProfile || {}) as { notPaidCurrentYr?: boolean; notPaidCurrentYrManual?: boolean };
        if (lp.notPaidCurrentYrManual === true) return Boolean(lp.notPaidCurrentYr);
        return owesCurrentYearDues(mm, paidYearsByMember.get(String(mm._id)), today);
      })(),
    };
  });

  const activeRows = normalized.filter(
    (m) => m.lifetime || m.isAutoRenewLane || m.isManualLane || m.paidCurrent || m.paymentFailed || m.classifiedOnHold || m.owesDues
  );

  const lanes = {
    autoRenewLane: activeRows.filter((m) => m.isAutoRenewLane),
    manualRenewalLane: activeRows.filter((m) => m.isManualLane),
    successfullyProcessed: activeRows.filter((m) => m.paidCurrent),
    paymentFailed: activeRows.filter((m) => m.paymentFailed),
    onHold: activeRows.filter((m) => m.owesDues),
  };

  const filters = {
    renewingNext30Days: activeRows.filter(
      (m) => m.daysUntilDue !== null && Number(m.daysUntilDue) >= 0 && Number(m.daysUntilDue) <= 30
    ),
    renewingNext7Days: activeRows.filter(
      (m) => m.daysUntilDue !== null && Number(m.daysUntilDue) >= 0 && Number(m.daysUntilDue) <= 7
    ),
    onHold: lanes.onHold,
  };

  res.json({
    summary: {
      totalMembers: members.length,
      activeMembers: activeRows.length,
      lifetimeCount: activeRows.filter((m) => m.lifetime).length,
      autoRenewLaneCount: lanes.autoRenewLane.length,
      manualRenewalLaneCount: lanes.manualRenewalLane.length,
      successfullyProcessedCount: lanes.successfullyProcessed.length,
      paymentFailedCount: lanes.paymentFailed.length,
      onHoldCount: lanes.onHold.length,
      currentBillingYear: cycle.currentBillingYear,
      nextRenewalYear: cycle.nextRenewalYear,
      duesCollectionYear: duesCollectionYear(today),
    },
    lanes,
    filters,
    mockRenewalEnabled: mockRenewalTestingEnabled(),
    mockRenewalAuthnetOnly: authorizeNetEnabled && config.authorizeNet.env === "sandbox",
  });
});

const renewalEmailSchema = z.object({
  lane: z.enum(["processed", "failed", "manual", "notPaid"]),
  memberIds: z.array(z.string()).min(1).max(200),
});

/** Email one renewal lane. The client sends the list in batches. */
router.post("/renewals/email-lane", async (req: AuthedRequest, res) => {
  const parsed = renewalEmailSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const result = await sendRenewalLaneEmails(parsed.data);
  await logActivity(
    new mongoose.Types.ObjectId(req.userId!),
    "admin_renewal_lane_email",
    { lane: parsed.data.lane, requested: parsed.data.memberIds.length, ...result, adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );
  res.json({ ok: true, ...result });
});

/** Temporary: record one mock auto-renewal without waiting for June 1 or charging a card. */
router.post("/renewals/mock/:id", async (req, res) => {
  const result = await runAdminMockRenewal(req.params.id);
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result);
});

router.get("/communications", async (req, res) => {
  const channel = (req.query.channel as string) || "";
  const status = (req.query.status as string) || "";
  const filter: Record<string, unknown> = {};
  if (channel) filter.channel = channel;
  if (status) filter.status = status;

  const rows = await CommunicationLog.find(filter)
    .sort({ createdAt: -1 })
    .limit(300)
    .populate("memberId", "memberNumber firstName lastName email")
    .lean();

  res.json({ rows });
});

router.get("/exceptions", async (_req, res) => {
  const [failedAnnual, pendingManual, unassignedOilCompany, failedComms] = await Promise.all([
    BillingEvent.find({ kind: "annual", status: "failed" })
      .sort({ createdAt: -1 })
      .limit(100)
      .populate("memberId", "memberNumber firstName lastName email status")
      .lean(),
    BillingEvent.find({ kind: "annual", status: "pending" })
      .sort({ createdAt: -1 })
      .limit(100)
      .populate("memberId", "memberNumber firstName lastName email status")
      .lean(),
    Member.find({ role: "member", status: "active", oilCompanyId: null })
      .sort({ createdAt: -1 })
      .limit(100)
      .select("memberNumber firstName lastName email createdAt")
      .lean(),
    CommunicationLog.find({ status: "failed" })
      .sort({ createdAt: -1 })
      .limit(100)
      .populate("memberId", "memberNumber firstName lastName email")
      .lean(),
  ]);

  const tasks = [
    ...failedAnnual.map((x) => ({
      type: "failed_annual_charge",
      priority: "high",
      createdAt: x.createdAt,
      member: x.memberId,
      detail: x.description || "Annual charge failed",
    })),
    ...pendingManual.map((x) => ({
      type: "manual_payment_followup",
      priority: "medium",
      createdAt: x.createdAt,
      member: x.memberId,
      detail: x.description || "Manual payment pending",
    })),
    ...unassignedOilCompany.map((x) => ({
      type: "oil_company_assignment_needed",
      priority: "medium",
      createdAt: x.createdAt,
      member: x,
      detail: "Active member missing oil company assignment",
    })),
    ...failedComms.map((x) => ({
      type: "communication_failed",
      priority: "low",
      createdAt: x.createdAt,
      member: x.memberId,
      detail: `${x.channel} failed: ${x.subject || ""}`.trim(),
    })),
  ].sort((a, b) => new Date(String(b.createdAt)).getTime() - new Date(String(a.createdAt)).getTime());

  res.json({
    summary: {
      failedAnnualCount: failedAnnual.length,
      pendingManualCount: pendingManual.length,
      unassignedOilCompanyCount: unassignedOilCompany.length,
      failedCommunicationCount: failedComms.length,
      totalTasks: tasks.length,
    },
    tasks,
  });
});

/**
 * Authorize.Net card charge initiated from the admin workbench (phone sign-ups
 * and staff-processed payments). Card data is sent directly to Authorize.Net
 * and is never stored. Only the auth response (transId, last4, authCode) is
 * persisted in the BillingEvent for reconciliation.
 */
const chargeSchema = z.object({
  amountCents: z.number().int().positive(),
  kind: z.enum(["registration", "annual", "manual_adjustment"]).default("annual"),
  billingYear: z.number().int().optional(),
  description: z.string().optional(),
  /** Charge the membership fee once and do not save the card for auto-renew. */
  membership: z.boolean().optional(),
  card: z.object({
    number: z.string().min(12),
    expiration: z.string().min(4),
    cvv: z.string().min(3),
    nameOnCard: z.string().optional(),
  }),
});

router.post("/members/:id/charge", async (req: AuthedRequest, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const parsed = chargeSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const member = await Member.findById(req.params.id);
  if (!member || member.role !== "member") {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const body = parsed.data;
  const membership = Boolean(body.membership);
  const amountCents = membership ? annualFeeCentsFor(member) : body.amountCents;
  const kind = membership ? "annual" : body.kind;
  const covered = member.nextAnnualBillingDate ? new Date(member.nextAnnualBillingDate) : new Date();
  const billingYear = membership ? covered.getUTCFullYear() : (body.billingYear ?? new Date().getFullYear());
  const description = membership
    ? "Membership payment — one-time (card not saved)"
    : body.description;

  if (!authorizeNetEnabled) {
    // Dev/mock path — record a mock success so the UI flow can be exercised.
    const mock = await BillingEvent.create({
      memberId: member._id,
      kind,
      amountCents,
      status: "mock",
      description: description || `Mock ${kind} charge (Authorize.Net not configured)`,
      billingYear,
      processedByAdminId: req.userId,
      cardLast4: body.card.number.replace(/\D/g, "").slice(-4),
      paymentMethod: "authorize.net",
      entryType: kind === "registration" ? "new" : "renew",
      paidDate: new Date(),
    });
    if (kind === "annual") recordMembershipSettlement(member, billingYear, amountCents);
    if (kind === "registration") member.registrationFeePaidAt = new Date();
    await member.save();
    await logActivity(
      member._id,
      "admin_card_charge_mock",
      { amountCents, adminId: req.userId },
      new mongoose.Types.ObjectId(req.userId!)
    );
    res.json({ ok: true, mock: true, billingEvent: mock, billing: await refreshedBilling(member), member: renewalSummary(member), amountCents });
    return;
  }

  const result = await chargeCard({
    amountCents,
    cardNumber: body.card.number,
    expiration: body.card.expiration,
    cardCode: body.card.cvv,
    invoiceNumber: member.memberNumber || String(member._id).slice(-8),
    description: description || `${kind} — ${member.memberNumber || ""}`.trim(),
    email: member.email,
    firstName: member.firstName,
    lastName: member.lastName,
    addressLine1: member.addressLine1,
    city: member.city,
    state: member.state,
    postalCode: member.postalCode,
  });

  if (!result.ok) {
    const failed = await BillingEvent.create({
      memberId: member._id,
      kind,
      amountCents,
      status: "failed",
      description: `Authorize.Net: ${result.error}`,
      billingYear,
      processedByAdminId: req.userId,
      cardLast4: body.card.number.replace(/\D/g, "").slice(-4),
      paymentMethod: "authorize.net",
      entryType: kind === "registration" ? "new" : "renew",
      paidDate: new Date(),
    });
    await logActivity(
      member._id,
      "admin_card_charge_failed",
      { error: result.error, adminId: req.userId },
      new mongoose.Types.ObjectId(req.userId!)
    );
    res.status(402).json({
      ok: false,
      error: result.error,
      billingEvent: failed,
      billing: await refreshedBilling(member),
    });
    return;
  }

  const ok = await BillingEvent.create({
    memberId: member._id,
    kind,
    amountCents: result.amountCents,
    status: "succeeded",
    description: description || "Admin charge (Authorize.Net)",
    billingYear,
    processedByAdminId: req.userId,
    authnetTransactionId: result.transactionId,
    authnetAuthCode: result.authCode,
    cardLast4: result.accountLast4,
    cardType: result.accountType,
    paymentMethod: "authorize.net",
    entryType: kind === "registration" ? "new" : "renew",
    paidDate: new Date(),
  });

  if (kind === "annual") recordMembershipSettlement(member, billingYear, result.amountCents);
  if (kind === "registration") {
    member.registrationFeePaidAt = new Date();
  }
  await member.save();

  await logActivity(
    member._id,
    "admin_card_charge_succeeded",
    {
      amountCents: result.amountCents,
      transactionId: result.transactionId,
      adminId: req.userId,
    },
    new mongoose.Types.ObjectId(req.userId!)
  );

  res.json({
    ok: true,
    billingEvent: ok,
    billing: await refreshedBilling(member),
    member: renewalSummary(member),
    amountCents: result.amountCents,
    registrationFeeCents: config.registrationFeeCents,
  });
});

/**
 * Generate a payment link for a member.
 * This creates a unique token that the member can use to pay without logging in.
 */
const paymentLinkSchema = z.object({
  amountCents: z.number().int().positive().optional(),
  kind: z.enum(["annual", "registration"]).default("annual"),
  billingYear: z.number().int().optional(),
  expiresInDays: z.number().int().min(1).max(90).default(30),
});

const sendMemberEmailSchema = z.object({
  to: z.string().email().optional(),
  subject: z.string().min(1),
  body: z.string().min(1),
  html: z.string().optional(),
});

router.post("/members/:id/send-email", async (req: AuthedRequest, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const parsed = sendMemberEmailSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const member = await Member.findById(req.params.id);
  if (!member || member.role !== "member") {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const to = parsed.data.to?.trim().toLowerCase() || member.email;
  const subject = parsed.data.subject.trim();
  const body = parsed.data.body;
  const html = parsed.data.html;

  await sendMemberEmail(member._id, to, subject, body, html);
  await logActivity(
    member._id,
    "admin_member_email_sent",
    { to, subject, adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );

  res.json({ ok: true, to });
});

/**
 * Bulk email — send the same template to many members at once (e.g. a renewal
 * reminder to everyone who hasn't paid). Merge fields like {firstName} or {amount}
 * are filled in per member, the same way a single send fills them in.
 * Members with no email or who have opted out are skipped and reported back.
 */
const bulkEmailSchema = z.object({
  memberIds: z.array(z.string()).min(1).max(5000),
  subject: z.string().min(1),
  body: z.string().min(1),
  html: z.string().optional(),
  ensurePaymentLink: z.boolean().optional(),
});

router.post("/members/bulk-email", async (req: AuthedRequest, res) => {
  const parsed = bulkEmailSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const ids = parsed.data.memberIds.filter((id) => mongoose.isValidObjectId(id));
  const subject = parsed.data.subject.trim();
  const body = parsed.data.body;
  const html = parsed.data.html;

  const members = await Member.find({ _id: { $in: ids }, role: "member" })
    .select("email legacyProfile firstName lastName membershipPlan")
    .lean();

  let sent = 0;
  let skipped = 0;
  const linkYear = duesCollectionYear();
  for (const m of members) {
    const optedOut = Boolean((m.legacyProfile as Record<string, unknown> | undefined)?.emailOptOut);
    const to = String(m.email || "").trim();
    if (isBlankContactEmail(to) || optedOut) {
      skipped++;
      continue;
    }
    const memberId = m._id as mongoose.Types.ObjectId;
    if (parsed.data.ensurePaymentLink) {
      await ensureAnnualPaymentUrl(
        { _id: memberId, membershipPlan: m.membershipPlan, legacyProfile: m.legacyProfile },
        linkYear
      );
    }
    const data = await loadMemberEmailMergeData(memberId);
    await sendMemberEmail(
      memberId,
      to,
      applyTemplateVariables(subject, data),
      applyTemplateVariables(body, data),
      html ? applyTemplateVariables(html, data) : undefined
    );
    sent++;
  }

  await logActivity(
    new mongoose.Types.ObjectId(req.userId!),
    "admin_bulk_email_sent",
    { requested: ids.length, sent, skipped, subject, adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );

  res.json({ ok: true, requested: ids.length, sent, skipped });
});

router.post("/members/:id/payment-link", async (req: AuthedRequest, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const parsed = paymentLinkSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const member = await Member.findById(req.params.id);
  if (!member || member.role !== "member") {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const body = parsed.data;
  const amountCents = body.amountCents ?? annualFeeCentsFor(member);
  const billingYear = body.billingYear ?? new Date().getFullYear();
  const token = crypto.randomBytes(32).toString("hex");
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + body.expiresInDays);

  await PaymentToken.create({
    token,
    memberId: member._id,
    amountCents,
    kind: body.kind,
    billingYear,
    expiresAt,
  });

  const paymentUrl = `${config.clientOrigin}/pay/${token}`;

  // Send payment link email
  await sendPaymentLinkEmail(member, amountCents, paymentUrl, expiresAt);

  await logActivity(
    member._id,
    "admin_payment_link_sent",
    { amountCents, kind: body.kind, expiresAt: expiresAt.toISOString(), adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );

  res.json({
    ok: true,
    paymentUrl,
    token,
    expiresAt: expiresAt.toISOString(),
    amountCents,
  });
});

/**
 * Store card on file for a member (admin-initiated).
 * Creates or updates the Authorize.Net CIM profile.
 */
const storeCardSchema = z.object({
  cardNumber: z.string().min(12),
  expiration: z.string().min(4),
  cvv: z.string().min(3),
});

router.post("/members/:id/store-card", async (req: AuthedRequest, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const parsed = storeCardSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const member = await Member.findById(req.params.id);
  if (!member || member.role !== "member") {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const result = await storeCardOnFile(member, parsed.data);
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  await member.save();

  await logActivity(
    member._id,
    "admin_card_stored",
    { cardLast4: result.cardLast4, adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );

  res.json({
    ok: true,
    cardLast4: result.cardLast4,
    customerProfileId: result.customerProfileId,
    paymentProfileId: result.paymentProfileId,
  });
});

router.delete("/members/:id/card", async (req: AuthedRequest, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const member = await Member.findById(req.params.id);
  if (!member || member.role !== "member") {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const result = await removeCardOnFile(member);
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  await member.save();
  await logActivity(
    member._id,
    "admin_card_removed",
    { adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );
  res.json({ ok: true });
});

/**
 * Admin Assistant - Smart chatbot that answers questions with real data
 */
const assistantSchema = z.object({
  message: z.string().min(1).max(500),
});

router.post("/assistant", async (req: AuthedRequest, res) => {
  const parsed = assistantSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid message" });
    return;
  }

  const msg = parsed.data.message.toLowerCase();

  // Gather real-time data for context
  const [
    totalMembers,
    activeMembers,
    expiredMembers,
    failedCharges,
    pendingManual,
    unassignedOil,
    recentSignups,
    renewingNext7Days,
    renewingNext30Days,
    totalOilCompanies,
    recentPayments,
  ] = await Promise.all([
    Member.countDocuments({ role: "member" }),
    Member.countDocuments({ role: "member", status: "active" }),
    Member.countDocuments({ role: "member", status: "expired" }),
    BillingEvent.countDocuments({ kind: "annual", status: "failed" }),
    BillingEvent.countDocuments({ kind: "annual", status: "pending" }),
    Member.countDocuments({ role: "member", status: "active", oilCompanyId: null }),
    Member.countDocuments({
      role: "member",
      createdAt: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) },
    }),
    Member.countDocuments({
      role: "member",
      status: "active",
      nextAnnualBillingDate: {
        $gte: new Date(),
        $lte: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    }),
    Member.countDocuments({
      role: "member",
      status: "active",
      nextAnnualBillingDate: {
        $gte: new Date(),
        $lte: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      },
    }),
    OilCompany.countDocuments({ active: { $ne: false } }),
    BillingEvent.countDocuments({
      status: "succeeded",
      createdAt: { $gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
    }),
  ]);

  // Get recent failed charges with details
  const recentFailedCharges = await BillingEvent.find({ kind: "annual", status: "failed" })
    .sort({ createdAt: -1 })
    .limit(5)
    .populate("memberId", "firstName lastName memberNumber email")
    .lean();

  // Get members needing oil company assignment
  const needsOilAssignment = await Member.find({ role: "member", status: "active", oilCompanyId: null })
    .sort({ createdAt: -1 })
    .limit(5)
    .select("firstName lastName memberNumber email createdAt")
    .lean();

  // Get upcoming renewals
  const upcomingRenewals = await Member.find({
    role: "member",
    status: "active",
    nextAnnualBillingDate: {
      $gte: new Date(),
      $lte: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    },
  })
    .sort({ nextAnnualBillingDate: 1 })
    .limit(5)
    .select("firstName lastName memberNumber nextAnnualBillingDate paymentMethod autoRenew")
    .lean();

  const totalTasks = failedCharges + pendingManual + unassignedOil;

  // Smart response based on question intent
  let response = "";
  let data: Record<string, unknown> = {};

  if (msg.includes("task") || msg.includes("attention") || msg.includes("todo") || msg.includes("action")) {
    if (totalTasks === 0) {
      response = "Great news! You have no pending tasks. All members have oil companies assigned, and there are no failed or pending payments.";
    } else {
      const items: string[] = [];
      if (failedCharges > 0) items.push(`**${failedCharges} failed payment${failedCharges > 1 ? "s"  : ""}** need follow-up`);
      if (pendingManual > 0) items.push(`**${pendingManual} pending manual payment${pendingManual > 1 ? "s" : ""}** awaiting processing`);
      if (unassignedOil > 0) items.push(`**${unassignedOil} member${unassignedOil > 1 ? "s" : ""}** need oil company assignment`);

      response = `You have **${totalTasks} task${totalTasks > 1 ? "s" : ""}** needing attention:\n\n` + items.map(i => `• ${i}`).join("\n");

      if (failedCharges > 0 && recentFailedCharges.length > 0) {
        response += "\n\n**Recent failed charges:**\n";
        for (const fc of recentFailedCharges) {
          const m = fc.memberId as { firstName?: string; lastName?: string; memberNumber?: string } | null;
          if (m) {
            response += `• ${m.firstName} ${m.lastName} (${m.memberNumber || "no #"})\n`;
          }
        }
      }
    }
    data = { totalTasks, failedCharges, pendingManual, unassignedOil };
  }
  else if (msg.includes("renewal") || msg.includes("upcoming") || msg.includes("billing") || msg.includes("due")) {
    response = `**Upcoming Renewals:**\n\n`;
    response += `• **${renewingNext7Days}** members renewing in the next 7 days\n`;
    response += `• **${renewingNext30Days}** members renewing in the next 30 days\n`;

    if (upcomingRenewals.length > 0) {
      response += "\n**Next 7 days:**\n";
      upcomingRenewals.forEach((m) => {
        const date = m.nextAnnualBillingDate ? new Date(m.nextAnnualBillingDate).toLocaleDateString() : "unknown";
        const method = m.autoRenew ? "auto-charge" : m.paymentMethod || "manual";
        response += `• ${m.firstName} ${m.lastName} (${m.memberNumber}) - ${date} (${method})\n`;
      });
    }
    data = { renewingNext7Days, renewingNext30Days, upcomingRenewals };
  }
  else if (msg.includes("member") && (msg.includes("count") || msg.includes("how many") || msg.includes("total") || msg.includes("stat"))) {
    response = `**Member Statistics:**\n\n`;
    response += `• **${totalMembers}** total members\n`;
    response += `• **${activeMembers}** active members\n`;
    response += `• **${expiredMembers}** expired members\n`;
    response += `• **${recentSignups}** new signups this week\n`;
    data = { totalMembers, activeMembers, expiredMembers, recentSignups };
  }
  else if (msg.includes("oil company") || msg.includes("assign")) {
    if (unassignedOil === 0) {
      response = "All active members have an oil company assigned.";
    } else {
      response = `**${unassignedOil} member${unassignedOil > 1 ? "s" : ""}** need oil company assignment:\n\n`;
      needsOilAssignment.forEach((m) => {
        const joined = m.createdAt ? new Date(m.createdAt).toLocaleDateString() : "unknown";
        response += `• ${m.firstName} ${m.lastName} (${m.memberNumber || "no #"}) - joined ${joined}\n`;
      });
      response += `\n→ Go to **Members** and filter by "Missing Oil Company" to assign.`;
    }
    data = { unassignedOil, needsOilAssignment, totalOilCompanies };
  }
  else if (msg.includes("payment") || msg.includes("revenue") || msg.includes("money")) {
    response = `**Payment Overview (Last 30 Days):**\n\n`;
    response += `• **${recentPayments}** successful payments\n`;
    response += `• **${failedCharges}** failed charges needing follow-up\n`;
    response += `• **${pendingManual}** pending manual payments\n`;
    data = { recentPayments, failedCharges, pendingManual };
  }
  else if (msg.includes("help") || msg.includes("what can you")) {
    response = `I can help you with:\n\n`;
    response += `• **"What tasks need attention?"** - See pending tasks\n`;
    response += `• **"Show upcoming renewals"** - View members renewing soon\n`;
    response += `• **"How many members?"** - Member statistics\n`;
    response += `• **"Who needs oil company?"** - Unassigned members\n`;
    response += `• **"Payment overview"** - Recent payment stats\n`;
    response += `• **"System status"** - Overall system health\n`;
  }
  else if (msg.includes("status") || msg.includes("overview") || msg.includes("summary") || msg.includes("dashboard")) {
    const healthScore = totalTasks === 0 ? "Excellent" : totalTasks < 5 ? "Good" : totalTasks < 10 ? "Fair" : "Needs Attention";
    response = `**System Overview:**\n\n`;
    response += `**Health:** ${healthScore}\n\n`;
    response += `**Members:** ${activeMembers} active / ${totalMembers} total\n`;
    response += `**Pending Tasks:** ${totalTasks}\n`;
    response += `**Renewals Next 7 Days:** ${renewingNext7Days}\n`;
    response += `**Oil Companies:** ${totalOilCompanies} active\n`;
    response += `**Recent Signups:** ${recentSignups} this week\n`;
    data = { healthScore, activeMembers, totalMembers, totalTasks, renewingNext7Days, totalOilCompanies, recentSignups };
  }
  else {
    // Default helpful response
    response = `I'm your Oil Co-op admin assistant. Here's a quick overview:\n\n`;
    response += `• **${totalTasks}** tasks need attention\n`;
    response += `• **${activeMembers}** active members\n`;
    response += `• **${renewingNext7Days}** renewals coming up\n\n`;
    response += `Try asking:\n`;
    response += `• "What tasks need my attention?"\n`;
    response += `• "Show upcoming renewals"\n`;
    response += `• "Who needs oil company assignment?"`;
    data = { totalTasks, activeMembers, renewingNext7Days };
  }

  res.json({ response, data, timestamp: new Date().toISOString() });
});

// —— Oil prices (weekly Co-op / state averages for public site) ——

const weekOfSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "weekOf must be YYYY-MM-DD");

const oilPriceBodySchema = z.object({
  weekOf: weekOfSchema,
  coopPrice: z.number().finite().positive(),
  statePrice: z.number().finite().positive().nullable().optional(),
  priceDifference: z.number().finite().nullable().optional(),
  season: z.number().int().min(0).max(99).nullable().optional(),
  firstOfMonth: z.boolean().optional(),
});

function normalizeOilPriceInput(body: z.infer<typeof oilPriceBodySchema>) {
  const statePrice = body.statePrice ?? null;
  const priceDifference =
    body.priceDifference !== undefined
      ? body.priceDifference
      : computePriceDifference(body.coopPrice, statePrice);
  return {
    weekOf: body.weekOf,
    coopPrice: body.coopPrice,
    statePrice,
    priceDifference,
    season: body.season ?? null,
    firstOfMonth: Boolean(body.firstOfMonth),
  };
}

router.get("/oil-prices", async (req, res) => {
  await ensureOilPrices();
  const rawLimit = Number(req.query.limit ?? 200);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 2000) : 200;
  const list = await OilPrice.find().sort({ weekOf: -1 }).limit(limit).lean();
  res.json({ oilPrices: list });
});

router.post("/oil-prices", async (req: AuthedRequest, res) => {
  const parsed = oilPriceBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const data = normalizeOilPriceInput(parsed.data);
  try {
    const oilPrice = await OilPrice.create(data);
    await logActivity(
      new mongoose.Types.ObjectId(req.userId!),
      "admin_oil_price_created",
      { weekOf: data.weekOf, coopPrice: data.coopPrice, adminId: req.userId },
      new mongoose.Types.ObjectId(req.userId!)
    );
    res.status(201).json({ oilPrice });
  } catch (err) {
    const code = (err as { code?: number })?.code;
    if (code === 11000) {
      res.status(409).json({ error: "A price row already exists for that week" });
      return;
    }
    throw err;
  }
});

router.patch("/oil-prices/:id", async (req: AuthedRequest, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const parsed = oilPriceBodySchema.partial().safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const oilPrice = await OilPrice.findById(req.params.id);
  if (!oilPrice) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const body = parsed.data;
  if (body.weekOf !== undefined) oilPrice.weekOf = body.weekOf;
  if (body.coopPrice !== undefined) oilPrice.coopPrice = body.coopPrice;
  if (body.statePrice !== undefined) oilPrice.statePrice = body.statePrice;
  if (body.season !== undefined) oilPrice.season = body.season;
  if (body.firstOfMonth !== undefined) oilPrice.firstOfMonth = body.firstOfMonth;

  if (body.priceDifference !== undefined) {
    oilPrice.priceDifference = body.priceDifference;
  } else if (body.coopPrice !== undefined || body.statePrice !== undefined) {
    oilPrice.priceDifference = computePriceDifference(oilPrice.coopPrice, oilPrice.statePrice);
  }

  try {
    await oilPrice.save();
  } catch (err) {
    const code = (err as { code?: number })?.code;
    if (code === 11000) {
      res.status(409).json({ error: "A price row already exists for that week" });
      return;
    }
    throw err;
  }

  await logActivity(
    new mongoose.Types.ObjectId(req.userId!),
    "admin_oil_price_updated",
    { weekOf: oilPrice.weekOf, coopPrice: oilPrice.coopPrice, adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );
  res.json({ oilPrice });
});

router.delete("/oil-prices/:id", async (req: AuthedRequest, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const oilPrice = await OilPrice.findById(req.params.id);
  if (!oilPrice) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const weekOf = oilPrice.weekOf;
  await oilPrice.deleteOne();
  await logActivity(
    new mongoose.Types.ObjectId(req.userId!),
    "admin_oil_price_deleted",
    { weekOf, adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );
  res.json({ ok: true });
});

// —— Community partners & events (public Community Partnerships page) ——

const partnerBodySchema = z.object({
  name: z.string().trim().min(1),
  shortName: z.string().trim().optional().default(""),
  blurb: z.string().optional().default(""),
  websiteUrl: z.string().trim().optional().default(""),
  imageUrl: z.string().trim().optional().default(""),
  logoUrl: z.string().trim().optional().default(""),
  sortOrder: z.number().int().optional().default(0),
  active: z.boolean().optional().default(true),
});

const eventBodySchema = z.object({
  title: z.string().trim().min(1),
  eventDate: z.string().trim().optional().default(""),
  location: z.string().trim().optional().default(""),
  blurb: z.string().optional().default(""),
  imageUrl: z.string().trim().optional().default(""),
  kind: z.enum(["upcoming", "recent"]).optional().default("upcoming"),
  sortOrder: z.number().int().optional().default(0),
  active: z.boolean().optional().default(true),
});

router.get("/community/partners", async (_req, res) => {
  await ensureCommunityContent();
  const partners = await CommunityPartner.find().sort({ sortOrder: 1, name: 1 }).lean();
  res.json({ partners });
});

router.post("/community/partners", async (req: AuthedRequest, res) => {
  const parsed = partnerBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const partner = await CommunityPartner.create(parsed.data);
  await logActivity(
    new mongoose.Types.ObjectId(req.userId!),
    "admin_community_partner_created",
    { name: partner.name, adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );
  res.status(201).json({ partner });
});

router.patch("/community/partners/:id", async (req: AuthedRequest, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const parsed = partnerBodySchema.partial().safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const partner = await CommunityPartner.findById(req.params.id);
  if (!partner) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  Object.assign(partner, parsed.data);
  await partner.save();
  await logActivity(
    new mongoose.Types.ObjectId(req.userId!),
    "admin_community_partner_updated",
    { name: partner.name, adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );
  res.json({ partner });
});

router.delete("/community/partners/:id", async (req: AuthedRequest, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const partner = await CommunityPartner.findById(req.params.id);
  if (!partner) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const name = partner.name;
  await partner.deleteOne();
  await logActivity(
    new mongoose.Types.ObjectId(req.userId!),
    "admin_community_partner_deleted",
    { name, adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );
  res.json({ ok: true });
});

router.get("/community/events", async (_req, res) => {
  await ensureCommunityContent();
  const events = await CommunityEvent.find().sort({ kind: 1, sortOrder: 1, eventDate: -1 }).lean();
  res.json({ events });
});

router.post("/community/events", async (req: AuthedRequest, res) => {
  const parsed = eventBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const event = await CommunityEvent.create(parsed.data);
  await logActivity(
    new mongoose.Types.ObjectId(req.userId!),
    "admin_community_event_created",
    { title: event.title, adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );
  res.status(201).json({ event });
});

router.patch("/community/events/:id", async (req: AuthedRequest, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const parsed = eventBodySchema.partial().safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const event = await CommunityEvent.findById(req.params.id);
  if (!event) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  Object.assign(event, parsed.data);
  await event.save();
  await logActivity(
    new mongoose.Types.ObjectId(req.userId!),
    "admin_community_event_updated",
    { title: event.title, adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );
  res.json({ event });
});

router.delete("/community/events/:id", async (req: AuthedRequest, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const event = await CommunityEvent.findById(req.params.id);
  if (!event) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const title = event.title;
  await event.deleteOne();
  await logActivity(
    new mongoose.Types.ObjectId(req.userId!),
    "admin_community_event_deleted",
    { title, adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );
  res.json({ ok: true });
});

/**
 * Mock / manual renewal runs. Preview shows what a renewal on `date` would do to every
 * member due that day without charging anyone; run actually performs it (charges cards
 * on file through the configured processor — use the Authorize.Net sandbox for tests).
 */
const renewalRunSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

router.post("/renewals/preview", async (req: AuthedRequest, res) => {
  const parsed = renewalRunSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "date (YYYY-MM-DD) is required" });
    return;
  }
  res.json(await runAnnualRenewal({ date: new Date(`${parsed.data.date}T12:00:00Z`), dryRun: true }));
});

router.post("/renewals/run", async (req: AuthedRequest, res) => {
  const parsed = renewalRunSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "date (YYYY-MM-DD) is required" });
    return;
  }
  const report = await runAnnualRenewal({ date: new Date(`${parsed.data.date}T12:00:00Z`) });
  await logActivity(
    new mongoose.Types.ObjectId(req.userId!),
    "admin_renewal_run",
    { date: parsed.data.date, total: report.total, counts: report.counts, adminId: req.userId },
    new mongoose.Types.ObjectId(req.userId!)
  );
  res.json(report);
});

export default router;
