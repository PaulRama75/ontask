import type { StatusChangeRequest, TravelRequest } from "@prisma/client";
import { prisma } from "./prisma";
import { sendEmail, emailButton } from "./email";
import { buildTravelRequestPdf, travelPdfFileName } from "./travelPdf";
import { buildStatusChangePdf, statusChangePdfFileName } from "./statusChangePdf";

// Fallback recipients requested by the business, used only when nobody is
// ticked for that kind on the Users page. Env vars let each environment
// (demo, local) point the fallback somewhere harmless without a code change.
const IT_EMAIL = process.env.IT_NOTIFY_EMAIL || "IT@ferinspection.com";
const CREDIT_CARD_EMAIL = process.env.CREDIT_CARD_NOTIFY_EMAIL || "paul.rama@ferinspection.com";
const TRAVEL_ADMIN_EMAIL = process.env.TRAVEL_ADMIN_EMAIL || "Brittany.bright@ferinspection.com";

export const NOTIFY_FALLBACKS = {
  receivesTravelEmails: TRAVEL_ADMIN_EMAIL,
  receivesItEmails: IT_EMAIL,
  receivesCreditCardEmails: CREDIT_CARD_EMAIL,
} as const;

type NotifyFlag ="receivesTravelEmails" | "receivesItEmails" | "receivesCreditCardEmails";

// Every active user ticked for this kind on the Users page, else the fallback.
export async function flaggedRecipients(flag: NotifyFlag, fallback: string): Promise<string[]> {
  const users = await prisma.user.findMany({
    where: { active: true, [flag]: true },
    select: { email: true },
  });
  return users.length > 0 ? users.map((u) => u.email) : [fallback];
}

const TZ = "America/Chicago";
const EXPIRY_WINDOW_DAYS = 30;

const base = () => process.env.APP_BASE_URL ?? "http://localhost:3000";

type NamedEmployee = { firstName: string | null; lastName: string | null; email?: string | null };

export function fullName(e: NamedEmployee): string {
  return [e.firstName, e.lastName].filter(Boolean).join(" ") || "Unnamed employee";
}

async function safetyRecipients(): Promise<string[]> {
  const users = await prisma.user.findMany({
    where: { role: "SAFETY", active: true },
    select: { email: true },
  });
  return users.map((u) => u.email);
}

async function tracksRecipients(): Promise<string[]> {
  const users = await prisma.user.findMany({
    where: { role: "TRACKS", active: true },
    select: { email: true },
  });
  return users.map((u) => u.email);
}

// Designated onboarding HR contact if one's been set (Users page), else
// every active HR user -- same convention used for onboarding-submission emails.
async function hrRecipients(): Promise<string[]> {
  const designated = await prisma.user.findMany({
    where: { active: true, receivesOnboardingHrEmails: true },
    select: { email: true },
  });
  const users =
    designated.length > 0
      ? designated
      : await prisma.user.findMany({ where: { active: true, role: "HR" }, select: { email: true } });
  return users.map((u) => u.email);
}

// Notification failures must never break the action that triggered them.
// Returns how many recipients the email actually reached, so scheduled jobs
// can retry a send that failed instead of marking it done.
async function send(
  to: string[],
  subject: string,
  html: string,
  attachments?: { filename: string; content: string }[],
): Promise<number> {
  const recipients = [...new Set(to.map((t) => t.trim()).filter(Boolean))];
  if (recipients.length === 0) {
    console.warn("[notify] no recipients for:", subject);
    return 0;
  }
  const results = await Promise.all(
    recipients.map(async (r) => {
      try {
        const ok = await sendEmail({ to: r, subject, html, attachments });
        if (ok === false) console.error("[notify] send failed", r, subject);
        return ok !== false;
      } catch (err) {
        console.error("[notify] send failed", r, subject, err);
        return false;
      }
    }),
  );
  return results.filter(Boolean).length;
}

function employeeLink(id: string): string {
  return emailButton(`${base()}/admin/employee/${id}`, "Open employee");
}

// 1. A Project Lead / Project Manager saved the Project Lead details.
export async function notifyProjectLeadDetailsSaved(
  employeeId: string,
  savedBy: { name: string | null; email: string; role: string },
): Promise<void> {
  if (savedBy.role !== "PROJECT_LEAD" && savedBy.role !== "PROJECT_MANAGER") return;
  const e = await prisma.employee.findUnique({ where: { id: employeeId } });
  if (!e) return;
  const who = savedBy.role === "PROJECT_LEAD" ? "Project Lead" : "Project Manager";
  await send(
    await safetyRecipients(),
    `Project Lead details saved: ${fullName(e)}`,
    `<p>${savedBy.name || savedBy.email} (${who}) saved the Project Lead details for <strong>${fullName(e)}</strong>.</p>
<p>Please review the safety requirements (safety equipment, trainings, fit test, site specifics).</p>
${employeeLink(e.id)}`,
  );
}

// Travel request submitted (pre-filled from the grid, completed by PL/PM/Admin).
// The full form goes along as a PDF attachment.
export async function notifyTravelRequestSubmitted(travel: TravelRequest): Promise<void> {
  const e = await prisma.employee.findUnique({ where: { id: travel.employeeId } });
  if (!e) return;
  const empName = fullName(e);
  const row = (label: string, v: string) =>
    v ? `<tr><td style="padding:2px 12px 2px 0;color:#94a3b8">${label}</td><td style="padding:2px 0">${v}</td></tr>` : "";

  let attachments: { filename: string; content: string }[] | undefined;
  try {
    const pdf = await buildTravelRequestPdf(travel, empName);
    attachments = [{ filename: travelPdfFileName(travel, empName), content: Buffer.from(pdf).toString("base64") }];
  } catch (err) {
    console.error("[notify] travel PDF generation failed; sending without attachment", err);
  }

  await send(
    await flaggedRecipients("receivesTravelEmails", TRAVEL_ADMIN_EMAIL),
    `Travel request: ${travel.fullName || empName}`,
    `<p>${travel.submittedByName} submitted a travel request for <strong>${travel.fullName || empName}</strong>. The full request is attached as a PDF.</p>
<table style="border-collapse:collapse;font-size:14px">
${row("FER Job Number", travel.jobNumber ?? "")}
${row("Client Name", travel.clientName ?? "")}
${row("Flight needed", travel.flightNeeded == null ? "" : travel.flightNeeded ? "Yes" : "No")}
${row("Departure", [travel.departureLocation, travel.dateOfDeparture ? fmtDate(travel.dateOfDeparture) : null].filter(Boolean).join(" · "))}
${row("Return", [travel.destinationLocation, travel.dateOfReturn ? fmtDate(travel.dateOfReturn) : null].filter(Boolean).join(" · "))}
${row("Rental car needed", travel.rentalCarNeeded == null ? "" : travel.rentalCarNeeded ? "Yes" : "No")}
${row("Comments", travel.additionalComments ?? "")}
</table>
${employeeLink(e.id)}`,
    attachments,
  );
}

// Employee Status Change form submitted (PL/PM or Admin, third step after
// Project Lead Details). HR, Tracks, and Safety are all notified, with the
// completed HR-FORM-02 attached as a PDF.
export async function notifyStatusChangeSubmitted(change: StatusChangeRequest): Promise<void> {
  const e = await prisma.employee.findUnique({ where: { id: change.employeeId } });
  if (!e) return;
  const name = fullName(e);
  const [hr, tracks, safety] = await Promise.all([hrRecipients(), tracksRecipients(), safetyRecipients()]);

  let attachments: { filename: string; content: string }[] | undefined;
  try {
    const pdf = await buildStatusChangePdf(change, name);
    attachments = [{ filename: statusChangePdfFileName(change, name), content: Buffer.from(pdf).toString("base64") }];
  } catch (err) {
    console.error("[notify] status change PDF generation failed; sending without attachment", err);
  }

  await send(
    [...hr, ...tracks, ...safety],
    `Employee status change: ${name}`,
    `<p>${change.submittedByName} submitted a status change for <strong>${name}</strong>. The completed form is attached as a PDF.</p>
<p>Reason: <strong>${change.reasonForChange || "(not specified)"}</strong>${change.newSite ? `<br>New site: <strong>${change.newSite}</strong>` : ""}${change.effectiveDate ? `<br>Effective: <strong>${fmtDate(change.effectiveDate)}</strong>` : ""}</p>
${employeeLink(e.id)}`,
    attachments,
  );
}

type Flags = {
  frcNeeded: boolean | null;
  emailNeeded: boolean | null;
  creditCardApproved: boolean | null;
};

// 5, 6, 7. Fires only on a change TO "Yes" -- re-saving an already-Yes value,
// or toggling Yes -> No -> Yes later, is a fresh change and notifies again.
export async function notifyFlagTransitions(
  employeeId: string,
  before: Flags,
  after: Partial<Flags>,
): Promise<void> {
  const turnedYes = (k: keyof Flags) => after[k] === true && before[k] !== true;
  if (!turnedYes("frcNeeded") && !turnedYes("emailNeeded") && !turnedYes("creditCardApproved")) {
    return;
  }
  const e = await prisma.employee.findUnique({ where: { id: employeeId } });
  if (!e) return;
  const name = fullName(e);

  if (turnedYes("frcNeeded")) {
    await send(
      await safetyRecipients(),
      `FRC needed: ${name}`,
      `<p><strong>${name}</strong> needs FRC${e.frcSize ? ` (size ${e.frcSize})` : ""}.</p>${employeeLink(e.id)}`,
    );
  }
  if (turnedYes("emailNeeded")) {
    await send(
      await flaggedRecipients("receivesItEmails", IT_EMAIL),
      `Company email needed: ${name}`,
      `<p>A company email account is needed for the following employee:</p>
<p>Full name: <strong>${name}</strong><br>Email address: <strong>${e.email || "(none on file)"}</strong></p>`,
    );
  }
  if (turnedYes("creditCardApproved")) {
    await send(
      await flaggedRecipients("receivesCreditCardEmails", CREDIT_CARD_EMAIL),
      `Company credit card approved: ${name}`,
      `<p>A company credit card was approved for <strong>${name}</strong>.</p>${employeeLink(e.id)}`,
    );
  }
}

// ---------- Scheduled notifications (2 and 4) ----------

// Y-M-D for `now` in company time, plus weekday (0=Sun) and hour.
function localParts(now: Date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: Number(get("hour")),
    weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday")),
  };
}

// Claim a notification key exactly once across all app instances.
async function claim(key: string): Promise<boolean> {
  try {
    await prisma.notificationLog.create({ data: { key } });
    return true;
  } catch {
    return false; // unique violation: someone already sent it
  }
}

// Give a claim back after the send failed, so the next hourly run retries it.
async function release(key: string): Promise<void> {
  await prisma.notificationLog.deleteMany({ where: { key } }).catch(() => {});
}

export const ANNUAL_REVIEW_LEAD_DAYS = 30;

// The anniversary of `hireDate` falling in `year` (UTC midnight). A Feb 29
// hire date is observed on Feb 28 in non-leap years.
function anniversaryIn(hireDate: Date, year: number): number {
  const m = hireDate.getUTCMonth();
  let d = hireDate.getUTCDate();
  const isLeapYear = new Date(Date.UTC(year, 1, 29)).getUTCDate() === 29;
  if (m === 1 && d === 29 && !isLeapYear) d = 28;
  return Date.UTC(year, m, d);
}

// Annual review reminder due for this hire date today? Picks the next
// anniversary (at least 1 year after hire) and reports it when it's 1..30 days
// away. The window, not a single exact day, means a missed run (server down,
// hire date entered late) still gets its one reminder; the per-anniversary
// claim key keeps it to one email.
export function annualReviewDue(
  hireDate: Date,
  todayUtc: number,
): { anniversary: Date; years: number; daysLeft: number } | null {
  const todayYear = new Date(todayUtc).getUTCFullYear();
  for (const year of [todayYear, todayYear + 1]) {
    const anniv = anniversaryIn(hireDate, year);
    const years = year - hireDate.getUTCFullYear();
    if (anniv <= todayUtc || years < 1) continue;
    const daysLeft = Math.round((anniv - todayUtc) / 86400000);
    if (daysLeft > ANNUAL_REVIEW_LEAD_DAYS) return null;
    return { anniversary: new Date(anniv), years, daysLeft };
  }
  return null;
}

const fmtDate = (d: Date) => d.toISOString().slice(0, 10);

export type ScheduledResult = { expiryDigest: number; anniversaries: number };

// `force` skips the time-of-day gate and de-duplication so an
// admin (or a test) can trigger a send on demand; `now` lets tests pretend
// it's a different day.
export async function runScheduledNotifications(
  opts: { now?: Date; force?: boolean } = {},
): Promise<ScheduledResult> {
  const now = opts.now ?? new Date();
  const force = !!opts.force;
  const t = localParts(now);
  const todayUtc = Date.UTC(t.year, t.month - 1, t.day);
  const result: ScheduledResult = { expiryDigest: 0, anniversaries: 0 };

  if (force || (t.hour >= 7 && t.hour < 20)) {
    // 2. Safety Council / TWIC expiry reminders. Each card starts notifying
    // once it is within 30 days of expiry, then repeats every 7 days until the
    // expiry date. Cards due on the same day go out in one email.
    const employees = await prisma.employee.findMany({
      where: { archived: false, OR: [{ safetyCouncilExpiry: { not: null } }, { twicExpiry: { not: null } }] },
      select: { id: true, firstName: true, lastName: true, safetyCouncilExpiry: true, twicExpiry: true },
    });
    const daysLeft = (d: Date) => Math.round((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - todayUtc) / 86400000);
    const todayStr = `${t.year}-${String(t.month).padStart(2, "0")}-${String(t.day).padStart(2, "0")}`;
    const due: { name: string; card: string; expiry: Date; days: number; key: string }[] = [];
    for (const e of employees) {
      for (const [card, d] of [["Safety Council", e.safetyCouncilExpiry], ["TWIC", e.twicExpiry]] as const) {
        if (!d) continue;
        const days = daysLeft(d);
        if (days < 0 || days > EXPIRY_WINDOW_DAYS) continue;
        // Keys are per card + expiry date, so entering a renewed expiry date starts a fresh cycle.
        const prefix = `expiry:${e.id}:${card}:${fmtDate(d)}:`;
        if (!force) {
          // Key dates are ISO, so the lexically greatest key is the latest send.
          const last = await prisma.notificationLog.findFirst({
            where: { key: { startsWith: prefix } },
            orderBy: { key: "desc" },
            select: { key: true },
          });
          if (last) {
            const [y, m, dd] = last.key.slice(prefix.length).split("-").map(Number);
            if ((todayUtc - Date.UTC(y, m - 1, dd)) / 86400000 < 7) continue;
          }
        }
        due.push({ name: fullName(e), card, expiry: d, days, key: `${prefix}${todayStr}` });
      }
    }
    // Claim each card's send for today; a card another instance already claimed is skipped.
    const send2: typeof due = [];
    for (const r of due) if (force || (await claim(r.key))) send2.push(r);
    if (send2.length > 0) {
      send2.sort((a, b) => a.days - b.days);
      const body = send2
        .map((r) => `<tr><td style="padding:4px 12px 4px 0">${r.name}</td><td style="padding:4px 12px 4px 0">${r.card}</td><td style="padding:4px 12px 4px 0">${fmtDate(r.expiry)}</td><td style="padding:4px 0">${r.days === 0 ? "today" : `${r.days} day${r.days === 1 ? "" : "s"}`}</td></tr>`)
        .join("");
      await send(
        await safetyRecipients(),
        `Expiring Safety Council / TWIC cards (${send2.length})`,
        `<p>These cards are within ${EXPIRY_WINDOW_DAYS} days of expiring:</p>
<table style="border-collapse:collapse;font-size:14px"><thead><tr><th align="left" style="padding:4px 12px 4px 0">Employee</th><th align="left" style="padding:4px 12px 4px 0">Card</th><th align="left" style="padding:4px 12px 4px 0">Expires</th><th align="left">In</th></tr></thead><tbody>${body}</tbody></table>
<p style="font-size:12px;color:#94a3b8">Reminders start ${EXPIRY_WINDOW_DAYS} days before expiry and repeat weekly until the expiry date.</p>`,
      );
      result.expiryDigest = send2.length;
    }

    // 4. Annual review reminder: one email to the employee's Project Manager
    // 30 days before each hire-date anniversary.
    const hired = await prisma.employee.findMany({
      where: { hireDate: { not: null }, archived: false, active: true },
      select: { id: true, firstName: true, lastName: true, hireDate: true, projectManagerEmail: true },
    });
    for (const e of hired) {
      const due = annualReviewDue(e.hireDate!, todayUtc);
      if (!due) continue;
      const pm = e.projectManagerEmail?.trim();
      if (!pm) {
        console.warn("[notify] annual review: no Project Manager email for employee", e.id);
        continue;
      }
      const key = `annual-review:${e.id}:${fmtDate(due.anniversary)}`;
      if (!force && !(await claim(key))) continue;
      const name = fullName(e);
      const yrs = `${due.years} year${due.years === 1 ? "" : "s"}`;
      const sent = await send(
        [pm],
        `Annual review due ${fmtDate(due.anniversary)}: ${name} (${yrs})`,
        `<p><strong>${name}</strong> reaches ${yrs} with FER on <strong>${fmtDate(due.anniversary)}</strong> (hired ${fmtDate(e.hireDate!)}), ${due.daysLeft} day${due.daysLeft === 1 ? "" : "s"} from now.</p>
<p>Please schedule and complete their annual review before that date.</p>
${employeeLink(e.id)}`,
      );
      if (sent === 0) {
        if (!force) await release(key);
        continue;
      }
      result.anniversaries++;
    }
  }
  return result;
}
