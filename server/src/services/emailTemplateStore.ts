import { EmailTemplate, type EmailTemplateKey, EMAIL_TEMPLATE_KEYS } from "../models/EmailTemplate.js";

type TemplateDefinition = {
  name: string;
  description: string;
  subject: string;
  variables: string[];
  html: string;
  text: string;
};

// Bodies are MIDDLE CONTENT ONLY. Outbound emails get the forest-green banner
// with the COOP logo and a simple footer at send time. Printed letters in the
// workbench use the separate letterhead layout — templates must not repeat a
// greeting or sign-off; staff only customize the message in the middle.
const TEMPLATE_DEFINITIONS: Record<EmailTemplateKey, TemplateDefinition> = {
  welcome: {
    name: "Welcome Email",
    description: "Sent when a new member signs up",
    subject: "Welcome to Citizen's Oil Co-op",
    variables: ["firstName", "memberNumber", "nextBillingDate"],
    html:
      '<p style="font-size:22px;font-weight:700;color:#14703B;margin:0 0 16px;">Welcome to the Co-op, {firstName}!</p>' +
      "<p>Thank you for joining Citizen's Oil Co-op. Your membership is now active.</p>" +
      '<table style="background-color:#fafaf9;border-radius:6px;padding:16px;margin:16px 0;width:100%;">' +
      "<tr><td style=\"padding:8px 0;\"><strong>Member Number:</strong></td><td style=\"padding:8px 0;\">{memberNumber}</td></tr>" +
      "<tr><td style=\"padding:8px 0;\"><strong>Next Annual Bill:</strong></td><td style=\"padding:8px 0;\">{nextBillingDate}</td></tr>" +
      "</table>" +
      "<p><strong>What happens next?</strong></p>" +
      "<ul><li>Our staff will assign you to a participating oil company within 1-2 business days.</li>" +
      "<li>Your annual membership renews each June 1st.</li></ul>" +
      "<p>If you have any questions, don't hesitate to contact our office.</p>",
    text:
      "Welcome to the Co-op, {firstName}!\n\n" +
      "Thank you for joining Citizen's Oil Co-op. Your membership is now active.\n\n" +
      "Member Number: {memberNumber}\nNext Annual Bill: {nextBillingDate}\n\n" +
      "Our staff will assign you to a participating oil company within 1-2 business days. Your membership renews each June 1st.",
  },
  renewalReminder: {
    name: "Renewal Reminder",
    description: "Annual renewal reminder (sent manually by staff)",
    subject: "Annual membership renewal - {daysUntil} days",
    variables: ["daysUntil", "billingDate", "amount", "isAutoRenew", "cardLast4"],
    html: "<p>Your annual Oil Co-op membership fee of <strong>{amount}</strong> will be billed in {daysUntil} days on {billingDate}.</p><p>Auto-renew: {isAutoRenew}. Card on file: {cardLast4}.</p>",
    text: "Your annual Oil Co-op membership fee of {amount} will be billed in {daysUntil} days on {billingDate}.\n\nAuto-renew: {isAutoRenew}. Card on file: {cardLast4}.",
  },
  paymentSuccess: {
    name: "Payment Success",
    description: "Sent automatically when an auto-renew membership payment goes through",
    subject: "Thank you for your payment",
    variables: ["firstName", "amount", "transactionId", "cardLast4", "billingYear"],
    html:
      "<p>Thank you for your payment, {firstName}. Your membership payment of <strong>{amount}</strong> for {billingYear} was successful.</p>" +
      "<p>Card: ****{cardLast4}<br>Transaction: {transactionId}</p>",
    text:
      "Thank you for your payment, {firstName}. Your membership payment of {amount} for {billingYear} was successful.\n\n" +
      "Card: ****{cardLast4}\nTransaction: {transactionId}",
  },
  paymentFailed: {
    name: "Payment Failed",
    description: "Sent automatically when an auto-renew card does not go through",
    subject: "Your auto-renew payment did not go through",
    variables: ["firstName", "amount", "reason", "portalUrl", "paymentUrl"],
    html:
      "<p>{firstName}, your account is set up to auto-renew, but the payment method on file did not go through" +
      "{reason}.</p>" +
      "<p>The membership amount was <strong>{amount}</strong>. Use this link to pay and save a new card. Auto-renew is selected; uncheck it on the form for a one-time payment: " +
      "<a href=\"{paymentUrl}\">{paymentUrl}</a></p>" +
      "<p>You can also sign in to your portal: <a href=\"{portalUrl}\">{portalUrl}</a></p>",
    text:
      "{firstName}, your account is set up to auto-renew, but the payment method on file did not go through{reason}.\n\n" +
      "The membership amount was {amount}. Use this link to pay and save a new card. Auto-renew is selected; uncheck it on the form for a one-time payment: {paymentUrl}\n\n" +
      "You can also sign in to your portal: {portalUrl}",
  },
  manualRenewal: {
    name: "Manual renewal",
    description: "No card on file — pay link defaults to auto-renew, with a one-time option",
    subject: "Your Oil Co-op membership renewal",
    variables: ["firstName", "amount", "portalUrl", "paymentUrl"],
    html:
      "<p>{firstName}, your membership renewal of <strong>{amount}</strong> is due.</p>" +
      "<p>Pay here: <a href=\"{paymentUrl}\">{paymentUrl}</a>. Auto-renew is selected, so the card is saved for next June. Uncheck that box on the form if this should be a one-time payment.</p>" +
      "<p>You can also sign in to your portal: <a href=\"{portalUrl}\">{portalUrl}</a></p>",
    text:
      "{firstName}, your membership renewal of {amount} is due.\n\n" +
      "Pay here: {paymentUrl}. Auto-renew is selected, so the card is saved for next June. Uncheck that box on the form if this should be a one-time payment.\n\n" +
      "You can also sign in to your portal: {portalUrl}",
  },
  paymentLink: {
    name: "Payment Link",
    description: "Manual payment link sent by admin",
    subject: "Pay your Oil Co-op membership - {amount}",
    variables: ["amount", "paymentUrl", "expiresAt"],
    html: "<p>You can pay your annual membership fee of <strong>{amount}</strong> here: <a href=\"{paymentUrl}\">{paymentUrl}</a>.</p><p>This link expires on {expiresAt}.</p>",
    text: "You can pay your annual membership fee of {amount} here: {paymentUrl}\n\nThis link expires on {expiresAt}.",
  },
  oilCompanyAssigned: {
    name: "Oil Company Assigned",
    description: "Assignment notice after a company is selected",
    subject: "Welcome to Citizen's Oil Co-op - {companyName}",
    variables: ["companyName", "companyPhone", "contactName", "companyAddress"],
    html:
      "<p>Thank you for joining the Citizen's Oil Co-op. Welcome!</p>" +
      "<p>We have forwarded your information to <strong>{companyName}</strong>. " +
      "A representative will be in touch soon to set up your account and discuss delivery/service.</p>" +
      "<p>You will be coded as an Oil Co-op member to receive discounted pricing.</p>" +
      "<p><strong>Primary contact:</strong> {contactName}<br>" +
      "<strong>Phone:</strong> {companyPhone}<br>" +
      "<strong>Address:</strong> {companyAddress}</p>" +
      "<p>Please remember to cancel any existing service or deliveries you have with another supplier.</p>",
    text:
      "Thank you for joining the Citizen's Oil Co-op. Welcome!\n\n" +
      "We have forwarded your information to {companyName}. A representative will contact you soon to set up your account and discuss delivery/service.\n\n" +
      "Primary contact: {contactName}\n" +
      "Phone: {companyPhone}\n" +
      "Address: {companyAddress}\n\n" +
      "Please remember to cancel existing service with any prior supplier.",
  },
  auditRequest: {
    name: "Audit Request",
    description: "Member requested an energy audit",
    subject: "Your Energy Audit Request - Citizen's Oil Co-op",
    variables: ["partnerName", "partnerPhone"],
    html:
      "<p>Thank you for your interest in an energy audit.</p>" +
      "<p>We have partnered with {partnerName} for audits. The current co-pay is $50.</p>" +
      "<p>If you would like to move forward, contact {partnerName} at {partnerPhone} and mention the Co-op. " +
      "We have also shared your information with them so they can reach out.</p>" +
      "<p>Please let us know if we can help with anything else.</p>",
    text:
      "Thank you for your interest in an energy audit.\n\n" +
      "We partner with {partnerName}. Current co-pay is $50.\n" +
      "Please contact {partnerName} at {partnerPhone} and mention the Co-op. We have also shared your information with them.\n\n" +
      "Please let us know if we can help with anything else.",
  },
  insuranceReferral: {
    name: "Insurance Referral",
    description: "Member asked for insurance quote referral",
    subject: "Insurance Quote Referral - Citizen's Oil Co-op",
    variables: ["contactName", "contactEmail"],
    html:
      "<p>Thank you for your interest in an insurance quote through the Co-op.</p>" +
      "<p>We have forwarded your contact information to our insurance partner. " +
      "You may also reach out directly to {contactName} at {contactEmail}.</p>" +
      "<p>Please let us know if we can be of additional assistance.</p>",
    text:
      "Thank you for your interest in an insurance quote through the Co-op.\n\n" +
      "We have forwarded your information to our insurance partner. You can also contact {contactName} at {contactEmail}.\n\n" +
      "Please let us know if we can be of additional assistance.",
  },
  solarReferral: {
    name: "Solar Referral",
    description: "Member asked for solar consultation referral",
    subject: "Solar Consultation Referral - Citizen's Oil Co-op",
    variables: ["contactName", "contactEmail", "contactPhone"],
    html:
      "<p>Thank you for your interest in a solar consultation through the Co-op.</p>" +
      "<p>We have forwarded your information to {contactName}. They will contact you shortly.</p>" +
      "<p>You can also reach out directly at {contactEmail} or {contactPhone}.</p>" +
      "<p>Members receive a $500 check upon installation/activation through our partner.</p>" +
      "<p>Please let us know if we can be of additional assistance.</p>",
    text:
      "Thank you for your interest in a solar consultation.\n\n" +
      "We have forwarded your information to {contactName}. They will be in touch shortly.\n" +
      "Direct contact: {contactEmail} / {contactPhone}\n\n" +
      "Members receive a $500 check upon installation/activation.\n\n" +
      "Please let us know if we can be of additional assistance.",
  },
  referralThankYou: {
    name: "Referral Thank You",
    description: "Standard thank-you email for a successful referral",
    subject: "Thank You for Supporting the Co-op",
    variables: ["referredMemberName", "membershipSeason"],
    html:
      "<p>I am writing today to say thank you for your support of the Co-op. We appreciate you spreading the word about the program!</p>" +
      "<p>We were happy to welcome {referredMemberName} to the Citizen's Oil Co-op. " +
      "As a result, we have waived your membership fees for the {membershipSeason} heating season.</p>" +
      "<p>Remember: with a total of 5 referrals, you become a Lifetime Member (no more membership fees).</p>",
    text:
      "I am writing today to say thank you for your support of the Co-op.\n\n" +
      "We were happy to welcome {referredMemberName} to the Citizen's Oil Co-op. As a result, we have waived your membership fees for the {membershipSeason} heating season.\n\n" +
      "Remember: with 5 total referrals you become a Lifetime Member (no more membership fees).",
  },
  referralMilestone: {
    name: "Referral Milestone",
    description: "Referral thank-you variant for multiple referrals",
    subject: "Referral Milestone Update",
    variables: ["referredMemberNames", "referralCount"],
    html:
      "<p>Thank you for supporting the Co-op and spreading the word about our program.</p>" +
      "<p>We were happy to welcome {referredMemberNames} to the Citizen's Oil Co-op.</p>" +
      "<p>Your membership fee has been waived for next heating season, and you now have {referralCount} total referrals toward Lifetime Membership.</p>",
    text:
      "Thank you for supporting the Co-op.\n\n" +
      "We were happy to welcome {referredMemberNames}.\n" +
      "Your membership fee has been waived for next season and you now have {referralCount} referrals toward Lifetime Membership.",
  },
  referralPromo: {
    name: "Referral Promo",
    description: "Promo-specific referral thank-you version",
    subject: "Congratulations on Your Referral Reward",
    variables: ["referredMemberName", "promoName", "membershipSeason"],
    html:
      "<p>Congratulations! We have waived your membership fee for the {membershipSeason} heating season with your referral.</p>" +
      "<p>Thank you for your support of the Co-op and for taking advantage of our {promoName} offer. " +
      "We were happy to welcome {referredMemberName} to the Citizen's Oil Co-op.</p>",
    text:
      "Congratulations! We have waived your membership fee for the {membershipSeason} heating season with your referral.\n\n" +
      "Thank you for supporting the Co-op and for taking advantage of our {promoName} offer. We were happy to welcome {referredMemberName}.",
  },
  prospectiveInfo: {
    name: "Prospective Information",
    description: "Info email for prospects requesting details",
    subject: "Thank You for Your Interest in Citizen's Oil Co-op",
    variables: ["websitePricingUrl", "websiteJoinUrl", "officePhone"],
    html:
      "<p>Thank you for your interest in the Citizen's Oil Co-op.</p>" +
      "<p>The Co-op has helped consumers save on energy needs for 30 years. " +
      "We work with full-service companies across Connecticut and Rhode Island and provide lower pricing for members.</p>" +
      "<p>You can review pricing here: <a href=\"{websitePricingUrl}\">{websitePricingUrl}</a></p>" +
      "<p>To join, call us at {officePhone} or sign up here: <a href=\"{websiteJoinUrl}\">{websiteJoinUrl}</a></p>" +
      "<p>Please let us know if we can answer any additional questions.</p>",
    text:
      "Thank you for your interest in the Citizen's Oil Co-op.\n\n" +
      "The Co-op has helped consumers save on energy for 30 years and works with full-service companies across CT and RI.\n\n" +
      "Pricing: {websitePricingUrl}\n" +
      "Join: {websiteJoinUrl}\n" +
      "Office: {officePhone}\n\n" +
      "Please let us know if we can answer any additional questions.",
  },
};

export function getTemplateDefinitions() {
  return TEMPLATE_DEFINITIONS;
}

/** Subjects we shipped before the renewal-email rewrite. Replace those rows once so unedited copies pick up the new wording. */
const REPLACE_UNEDITED_SUBJECT: Partial<Record<string, string>> = {
  paymentSuccess: "Payment received - Oil Co-op membership",
  paymentFailed: "Payment failed - Action required",
};

export async function ensureEmailTemplates(): Promise<void> {
  for (const key of EMAIL_TEMPLATE_KEYS) {
    const d = TEMPLATE_DEFINITIONS[key];
    const existing = await EmailTemplate.findOne({ key });
    if (!existing) {
      await EmailTemplate.create({
        key,
        name: d.name,
        description: d.description,
        subject: d.subject,
        text: d.text,
        html: d.html,
        variables: d.variables,
      });
      continue;
    }
    const html = String(existing.html || "");
    const refreshShippedCopy =
      (key === "manualRenewal" && html.includes("not save the card")) ||
      (key === "paymentFailed" && html.includes("Please sign in to your portal and update your payment method"));
    if (existing.subject === REPLACE_UNEDITED_SUBJECT[key] || refreshShippedCopy) {
      existing.name = d.name;
      existing.description = d.description;
      existing.subject = d.subject;
      existing.text = d.text;
      existing.html = d.html;
      existing.variables = d.variables;
      await existing.save();
    }
  }
}

export function applyTemplateVariables(template: string, data: Record<string, unknown>): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_m, variableName: string) => {
    const value = data[variableName];
    return value === undefined || value === null ? "" : String(value);
  });
}
