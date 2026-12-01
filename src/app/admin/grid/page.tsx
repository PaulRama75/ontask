import Link from "next/link";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { getCurrentUser } from "@/lib/auth";
import {
  getAccessMap,
  canView,
  canEdit,
  canApprove,
  isAdminRole,
  getNavAccess,
  firstAllowedNavHref,
  getRestrictedSites,
  getOwnEmployeeId,
  isAssignedProjectLeadOrManager,
} from "@/lib/rbac";
import { setApproved, setHrReviewed, setActive, setArchived } from "../actions";
import { findDuplicateEmployeeIds } from "@/lib/duplicates";
import GridControls from "./GridControls";
import SiteCell from "./SiteCell";
import RateCell from "./RateCell";
import EditableCell from "./EditableCell";
import NameCell from "./NameCell";
import AddressCell from "./AddressCell";
import UploadCell from "./UploadCell";
import FlagCell from "./FlagCell";
import FrcCell from "./FrcCell";
import DocLinks from "./DocLinks";
import PinUnlockLink from "../PinUnlockLink";
import PinConfirmButton from "../PinConfirmButton";
import SecretField from "../SecretField";
import SecretEditCell from "./SecretEditCell";
import StatusPill from "../StatusPill";
import { maskSsn, maskLast4, safeDecrypt } from "@/lib/crypto";
import { formatCurrency } from "@/lib/currency";
import InvoicesPager from "../invoices/InvoicesPager";

export const dynamic = "force-dynamic";

function fmtDate(d: Date | null) {
  return d ? d.toISOString().slice(0, 10) : "—";
}

// Value for an <input type="date">: ISO yyyy-mm-dd or empty.
function dateInputValue(d: Date | null) {
  return d ? d.toISOString().slice(0, 10) : "";
}

// Tri-state yes/no display.
function yesNo(v: boolean | null) {
  return v == null ? "—" : v ? "Yes" : "No";
}

// Derived from the "Benefits" option inside the Employment Type field — not
// its own stored value, so this is display-only on the grid.
function hasBenefits(employmentType: string | null): boolean | null {
  if (!employmentType) return null;
  return employmentType
    .split(",")
    .map((s) => s.trim())
    .includes("Benefits");
}

export default async function GridPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; status?: string; archived?: string; sort?: string; dir?: string }>;
}) {
  const me = await getCurrentUser();
  if (!me) redirect("/login");
  const nav = await getNavAccess(me.role);
  if (!nav.grid) redirect(firstAllowedNavHref(nav));
  const access = await getAccessMap(me.role);
  const show = (k: string) => canView(access, k);
  const editable = (k: string) => canEdit(access, k);
  const approvable = (k: string) => canApprove(access, k);
  const canLibrary = canView(access, "library") || me.hasFullDocumentAccess;
  // Renaming/deleting attachments is a cleanup action, kept separate from
  // library view/edit access -- only Admin/Super Admin get it.
  const canManageDocs = isAdminRole(me.role);
  // Project Leads without library access can still open the employee page to
  // fill the grouped PL details form, so let them reach it from the name link.
  const canPLDetails = ["site", "hireDate", "payRate", "billRate", "frc", "creditCard", "emailNeeded"].some(
    (k) => canEdit(access, k),
  );
  // A Project Lead/Manager without full library access only gets a details
  // link for employees they were personally assigned to -- matching the
  // same rule enforced on the employee detail page itself.
  const meAuth = { id: me.id, role: me.role, email: me.email };
  // One-off Admin-granted shares (EmployeeDocumentGrant) also unlock the
  // details link, same as being the assigned Project Lead/Manager.
  const grantedEmployeeIds = canLibrary
    ? new Set<string>()
    : new Set(
        (await prisma.employeeDocumentGrant.findMany({ where: { userId: me.id }, select: { employeeId: true } })).map(
          (g) => g.employeeId,
        ),
      );
  function canOpenDetailsFor(e: {
    id: string;
    projectLeadEmail: string | null;
    projectManagerEmail: string | null;
    createdById: string | null;
  }) {
    return canLibrary || canPLDetails || isAssignedProjectLeadOrManager(meAuth, e) || grantedEmployeeIds.has(e.id);
  }

  const params = await searchParams;
  const { q = "", status = "all", archived: archivedParam } = params;
  const showArchived = archivedParam === "1";
  // Optional A-Z / Z-A sort on the Employee name; otherwise newest first.
  const sortByName = params.sort === "name";
  const nameDir: "asc" | "desc" = params.dir === "desc" ? "desc" : "asc";

  // Site-level (row) access: a non-admin with assigned sites only sees those.
  const restrictedSites = isAdminRole(me.role) ? null : await getRestrictedSites(me.id);

  const everyone = await prisma.employee.findMany({
    orderBy: { createdAt: "desc" },
    include: {
      documents: { select: { id: true, fileName: true, category: true, label: true } },
      certifications: { select: { name: true } },
    },
  });
  // Project Leads/Managers only see the employees they created or are assigned
  // to. Every other role sees all rows (limited to the columns their access
  // allows). Applied before counts/duplicate detection so nothing about other
  // people's rows leaks.
  // Employees only ever see their own record (matched by login email).
  const rowScoped = me.role === "PROJECT_LEAD" || me.role === "PROJECT_MANAGER";
  const ownEmployeeId = me.role === "EMPLOYEE" ? await getOwnEmployeeId(me) : null;
  const all =
    me.role === "EMPLOYEE"
      ? everyone.filter((e) => e.id === ownEmployeeId)
      : rowScoped
        ? everyone.filter((e) => isAssignedProjectLeadOrManager(meAuth, e))
        : everyone;

  // Detected across the full unfiltered set so a duplicate's badge still
  // shows even when its match got filtered out of view (e.g. different site).
  const duplicateIds = findDuplicateEmployeeIds(all);

  const needle = q.trim().toLowerCase();
  const filtered = all.filter((e) => {
    // Archived employees are hidden from every other view until explicitly shown.
    if (e.archived !== showArchived) return false;
    // Site-level access: restricted users only see their assigned sites.
    if (restrictedSites && !(e.site && restrictedSites.has(e.site))) return false;
    // Text search across the visible identity/contact fields + cert names.
    if (needle) {
      // SSN is encrypted at rest, so decrypt it in SERVER scope only to build
      // a search token (all digits + the last 4) — the decrypted value is used
      // solely for matching here and is never written back onto the row objects
      // handed to client cells. safeDecrypt returns null for legacy/corrupt
      // rows, which simply contribute no SSN term (no throw).
      const ssnPlain = safeDecrypt(e.ssn);
      const ssnDigits = ssnPlain ? ssnPlain.replace(/\D/g, "") : "";
      const ssnToken = ssnDigits ? `${ssnDigits} ${ssnDigits.slice(-4)}` : null;
      // Driver's license is also encrypted at rest — decrypt it in SERVER
      // scope only to build the search term so a search still matches the
      // plaintext (mirrors the SSN decrypt-then-match above). The decrypted
      // value is never written back onto the row handed to client cells;
      // safeDecrypt returns null for legacy/corrupt rows (no throw).
      const dlPlain = safeDecrypt(e.driversLicenseNumber);
      const haystack = [
        e.firstName,
        e.lastName,
        e.email,
        e.phone,
        ssnToken,
        e.addressLine1,
        e.addressLine2,
        e.city,
        e.state,
        e.zip,
        dlPlain,
        e.site,
        ...e.certifications.map((c) => c.name),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    // Status filter.
    if (status === "approved" && !e.approved) return false;
    if (status === "pending" && e.approved) return false;
    if (status === "missing_docs" && e.documents.length > 0) return false;
    if (status === "active" && !e.active) return false;
    if (status === "inactive" && e.active) return false;
    if (status === "duplicates" && !duplicateIds.has(e.id)) return false;
    return true;
  });

  const displayName = (e: { firstName: string | null; lastName: string | null }) =>
    [e.firstName, e.lastName].filter(Boolean).join(" ").trim();
  const employees = sortByName
    ? [...filtered].sort((a, b) => {
        const an = displayName(a);
        const bn = displayName(b);
        // Unnamed rows always sink to the bottom.
        if (!an || !bn) return an ? -1 : bn ? 1 : 0;
        const c = an.localeCompare(bn, undefined, { sensitivity: "base" });
        return nameDir === "asc" ? c : -c;
      })
    : filtered;

  // Header link: first click sorts A-Z, then toggles Z-A / A-Z. Keeps the
  // current search/filter.
  const nameSortHref = (() => {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (typeof v === "string" && v) sp.set(k, v);
    sp.set("sort", "name");
    sp.set("dir", sortByName && nameDir === "asc" ? "desc" : "asc");
    return `/admin/grid?${sp.toString()}`;
  })();

  // Grid columns in display order, each mapped to an access key.
  const gridCols = [
    "name",
    "site",
    "active",
    "address",
    "email",
    "phone",
    "ssn",
    "dob",
    "ktn",
    "driverLicense",
    "safetyExpiry",
    "twicExpiry",
    "certification",
    "utilityBill",
    "hireDate",
    "frc",
    "creditCard",
    "emailNeeded",
    "benefits",
    "approved",
    "archived",
  ];
  // Pay Rate and Bill Rate are separately access-controlled columns.
  const visibleCount =
    gridCols.filter(show).length + (show("payRate") ? 1 : 0) + (show("billRate") ? 1 : 0);

  // Same royal/compact look as the Invoices and Users pages (display only).
  const cardClass =
    "rounded-xl border border-sky-400/15 bg-gradient-to-b from-[#0f1d36]/95 to-[#0b1529]/95 shadow-xl shadow-black/40 ring-1 ring-white/[0.03] backdrop-blur";
  const chip =
    "flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-white/10 bg-[#0a1426] px-2 text-[10px] uppercase tracking-wider text-slate-400";
  const th =
    "sticky top-0 z-10 whitespace-nowrap border-b border-r border-white/[0.07] bg-[#0d1a31] px-2.5 py-2 text-left text-[11px] font-bold uppercase tracking-[0.08em] text-sky-300/90 shadow-[0_1px_0_rgba(255,255,255,0.08)]";
  const td = "border-b border-r border-white/[0.06] px-2 py-1 align-middle text-[13px] text-slate-300";
  // Frozen first (Employee) column. The body cell needs an OPAQUE background so
  // horizontally-scrolled cells don't bleed through, and explicit z-index so it
  // sits above the scrolling body but below the sticky header. z-layering:
  //   header corner (top-left)  z-30  — highest, pinned on both axes
  //   sticky header row          z-20  (thead is sticky via `sticky top-0`)
  //   frozen body cell           z-10  — above scrolling body, below header
  // The right-edge shadow signals the freeze on horizontal scroll.
  const freezeShadow = "shadow-[2px_0_6px_-2px_rgba(0,0,0,0.6)]";
  const thFrozen = `${th} sticky left-0 z-30 bg-[#0d1a31] ${freezeShadow}`;
  const tdFrozenBase = `${td} sticky left-0 z-10 ${freezeShadow}`;
  // Document columns: attachment links and the attach buttons share one line.
  const docRow = "mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5";

  // Build every visible cell for one employee row ONCE so the wide table and
  // the stacked mobile card consume identical content (same cell components,
  // same field/label/canReveal, same computed strings). Only the surrounding
  // markup differs between the two views, so no business logic is duplicated.
  // The returned nodes never carry ciphertext — only server-computed strings.
  type RowCell = { key: string; label: string; node: React.ReactNode };
  function buildRow(e: (typeof employees)[number]) {
    const name = [e.firstName, e.lastName].filter(Boolean).join(" ") || "(unnamed)";
    const address = [e.addressLine1, e.addressLine2, e.city, e.state, e.zip].filter(Boolean).join(", ");
    const certNames = e.certifications.map((c) => c.name).join(", ");
    const isDuplicate = duplicateIds.has(e.id);

    // Employee identity cell (also the card header). Rendered once, reused.
    const nameNode = (
      <>
        {editable("name") ? (
          <NameCell
            id={e.id}
            firstName={e.firstName}
            lastName={e.lastName}
            canOpenLibrary={canOpenDetailsFor(e)}
          />
        ) : canOpenDetailsFor(e) ? (
          <Link href={`/admin/employee/${e.id}`} className="font-semibold text-sky-300 hover:text-sky-200 hover:underline">
            {name}
          </Link>
        ) : (
          <span>{name}</span>
        )}
        {isDuplicate && (
          <span
            title="Another employee shares this name or email — possible duplicate onboarding."
            className="ml-1 inline-block rounded-md border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-300"
          >
            Duplicate
          </span>
        )}
        {canLibrary && e.documents.length > 0 && (
          <PinUnlockLink
            href={`/api/documents-export/${e.id}`}
            scope="export"
            title={`Download ${name}'s documents`}
            className="ml-1 text-xs font-normal text-slate-500 hover:text-sky-300"
          >
            ⬇
          </PinUnlockLink>
        )}
      </>
    );

    const activeNode = editable("active") ? (
      <PinConfirmButton
        action={setActive}
        fields={{ employeeId: e.id, active: (!e.active).toString() }}
        confirmMessage={e.active ? "Deactivate this employee?" : "Activate this employee?"}
        className={
          e.active
            ? "rounded-md bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-300 hover:bg-emerald-500/25"
            : "rounded-md bg-slate-700 px-2 py-0.5 text-[11px] font-medium text-slate-300 hover:bg-slate-600"
        }
      >
        {e.active ? "Active" : "Inactive"}
      </PinConfirmButton>
    ) : (
      <span
        className={
          e.active
            ? "rounded-md bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-300"
            : "rounded-md bg-slate-700 px-2 py-0.5 text-[11px] font-medium text-slate-300"
        }
      >
        {e.active ? "Active" : "Inactive"}
      </span>
    );

    const cells: RowCell[] = [];
    const push = (key: string, label: string, node: React.ReactNode) => {
      if (show(key)) cells.push({ key, label, node });
    };

    push("site", "Site", editable("site") ? <SiteCell id={e.id} site={e.site} /> : <span>{e.site || "—"}</span>);
    push("active", "Status", activeNode);
    push(
      "address",
      "Address",
      editable("address") ? (
        // AddressCell no longer edits line 2 (master dropped it from Addr);
        // the stored value is preserved server-side when the form omits it.
        <AddressCell
          id={e.id}
          addr={{
            addressLine1: e.addressLine1,
            city: e.city,
            state: e.state,
            zip: e.zip,
          }}
        />
      ) : (
        address || "—"
      ),
    );
    push(
      "email",
      "Email",
      editable("email") ? (
        <EditableCell id={e.id} column="email" value={e.email} type="email" width="w-44" />
      ) : e.email ? (
        <a href={`mailto:${e.email}`} className="text-sky-300 hover:text-sky-200 hover:underline">
          {e.email}
        </a>
      ) : (
        "—"
      ),
    );
    push(
      "phone",
      "Phone",
      editable("phone") ? <EditableCell id={e.id} column="phone" value={e.phone} type="tel" width="w-28" /> : e.phone || "—",
    );
    push(
      "ssn",
      "SS#",
      editable("ssn") ? (
        <SecretEditCell employeeId={e.id} maskedValue={maskSsn(safeDecrypt(e.ssn))} field="ssn" label="SSN" canReveal={show("ssn")} />
      ) : (
        <SecretField maskedValue={maskSsn(safeDecrypt(e.ssn))} employeeId={e.id} field="ssn" label="SSN" canReveal={show("ssn")} />
      ),
    );
    push(
      "dob",
      "Date of Birth",
      editable("dob") ? (
        <EditableCell id={e.id} column="dob" value={dateInputValue(e.dateOfBirth)} type="date" width="w-36" />
      ) : (
        <span>{fmtDate(e.dateOfBirth)}</span>
      ),
    );
    push(
      "ktn",
      "Known Traveler #",
      editable("ktn") ? (
        <SecretEditCell
          employeeId={e.id}
          maskedValue={maskLast4(safeDecrypt(e.knownTravelerNumber))}
          field="ktn"
          label="Known Traveler #"
          canReveal={show("ktn")}
        />
      ) : (
        <SecretField
          maskedValue={maskLast4(safeDecrypt(e.knownTravelerNumber))}
          employeeId={e.id}
          field="ktn"
          label="Known Traveler #"
          canReveal={show("ktn")}
        />
      ),
    );
    push(
      "driverLicense",
      "Driver License",
      <>
        {editable("driverLicense") ? (
          <SecretEditCell
            employeeId={e.id}
            maskedValue={maskLast4(safeDecrypt(e.driversLicenseNumber))}
            field="driversLicense"
            label="Driver's license"
            canReveal={show("driverLicense")}
          />
        ) : (
          <SecretField
            maskedValue={maskLast4(safeDecrypt(e.driversLicenseNumber))}
            employeeId={e.id}
            field="driversLicense"
            label="Driver's license"
            canReveal={show("driverLicense")}
          />
        )}
        <div className={docRow}>
          <DocLinks employeeId={e.id} docs={e.documents} category="LICENSE" canManage={canManageDocs} />
          {editable("driverLicense") && <UploadCell id={e.id} column="driverLicense" />}
        </div>
      </>,
    );
    push(
      "safetyExpiry",
      "Safety Expiry",
      <>
        {editable("safetyExpiry") ? (
          <EditableCell id={e.id} column="safetyExpiry" value={dateInputValue(e.safetyCouncilExpiry)} type="date" width="w-36" />
        ) : (
          <div>{fmtDate(e.safetyCouncilExpiry)}</div>
        )}
        <div className={docRow}>
          <DocLinks employeeId={e.id} docs={e.documents} category="SAFETY_COUNCIL" canManage={canManageDocs} />
          {editable("safetyExpiry") && <UploadCell id={e.id} column="safetyExpiry" />}
        </div>
      </>,
    );
    push(
      "twicExpiry",
      "TWIC # / Expiry",
      <>
        {editable("twicExpiry") ? (
          <SecretEditCell
            employeeId={e.id}
            maskedValue={maskLast4(safeDecrypt(e.twicNumber))}
            field="twic"
            label="TWIC #"
            canReveal={show("twicExpiry")}
          />
        ) : (
          <SecretField
            maskedValue={maskLast4(safeDecrypt(e.twicNumber))}
            employeeId={e.id}
            field="twic"
            label="TWIC #"
            canReveal={show("twicExpiry")}
          />
        )}
        {editable("twicExpiry") ? (
          <EditableCell id={e.id} column="twicExpiry" value={dateInputValue(e.twicExpiry)} type="date" width="w-36" />
        ) : (
          <div>{fmtDate(e.twicExpiry)}</div>
        )}
        <div className={docRow}>
          <DocLinks employeeId={e.id} docs={e.documents} category="TWIC" canManage={canManageDocs} />
          {editable("twicExpiry") && <UploadCell id={e.id} column="twicExpiry" />}
        </div>
      </>,
    );
    push(
      "certification",
      "Certification",
      <>
        <div className="text-xs text-slate-400">{certNames}</div>
        <div className={docRow}>
          <DocLinks employeeId={e.id} docs={e.documents} category="CERTIFICATION" canManage={canManageDocs} />
          {editable("certification") && <UploadCell id={e.id} column="certification" certNames={e.certifications.map((c) => c.name)} />}
        </div>
      </>,
    );
    push(
      "utilityBill",
      "Utility Bill",
      <>
        <div className={docRow}>
          <DocLinks employeeId={e.id} docs={e.documents} category="UTILITY_BILL" canManage={canManageDocs} />
          {editable("utilityBill") && <UploadCell id={e.id} column="utilityBill" />}
        </div>
      </>,
    );
    push(
      "payRate",
      "Pay Rate",
      editable("payRate") ? <RateCell id={e.id} field="payRate" value={e.payRate} /> : <span>{formatCurrency(e.payRate)}</span>,
    );
    push(
      "billRate",
      "Bill Rate",
      editable("billRate") ? <RateCell id={e.id} field="billRate" value={e.billRate} /> : <span>{formatCurrency(e.billRate)}</span>,
    );
    push(
      "hireDate",
      "Hire Date",
      editable("hireDate") ? (
        <EditableCell id={e.id} column="hireDate" value={dateInputValue(e.hireDate)} type="date" width="w-36" />
      ) : (
        <span>{fmtDate(e.hireDate)}</span>
      ),
    );
    push(
      "frc",
      "FRC",
      editable("frc") ? (
        <FrcCell id={e.id} needed={e.frcNeeded} size={e.frcSize} />
      ) : (
        <span>
          {e.frcNeeded == null ? "—" : e.frcNeeded ? `Yes${e.frcSize ? ` · ${e.frcSize}` : ""}` : "No"}
        </span>
      ),
    );
    push(
      "creditCard",
      "Credit Card",
      editable("creditCard") ? <FlagCell id={e.id} column="creditCard" value={e.creditCardApproved} /> : <span>{yesNo(e.creditCardApproved)}</span>,
    );
    push(
      "emailNeeded",
      "Email Needed",
      editable("emailNeeded") ? <FlagCell id={e.id} column="emailNeeded" value={e.emailNeeded} /> : <span>{yesNo(e.emailNeeded)}</span>,
    );
    push("benefits", "Benefits", <span>{yesNo(hasBenefits(e.employmentType))}</span>);
    push(
      "hrReviewed",
      "HR Reviewed",
      approvable("hrReviewed") ? (
        <form action={setHrReviewed}>
          <input type="hidden" name="employeeId" value={e.id} />
          <input type="hidden" name="hrReviewed" value={(!e.hrReviewed).toString()} />
          <button
            type="submit"
            className={
              e.hrReviewed
                ? "rounded-md bg-emerald-500 px-2.5 py-0.5 text-[11px] font-semibold text-white hover:bg-emerald-400"
                : "rounded-md border border-white/10 px-2.5 py-0.5 text-[11px] font-medium text-slate-300 hover:bg-white/5"
            }
          >
            {e.hrReviewed ? "Reviewed ✓" : "Mark reviewed"}
          </button>
        </form>
      ) : (
        <span
          className={
            e.hrReviewed
              ? "rounded-md bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-300"
              : "rounded-md bg-white/5 px-2.5 py-0.5 text-[11px] font-medium text-slate-400"
          }
        >
          {e.hrReviewed ? "Reviewed ✓" : "Pending"}
        </span>
      ),
    );
    push(
      "approved",
      "Approved",
      approvable("approved") ? (
        <form action={setApproved}>
          <input type="hidden" name="employeeId" value={e.id} />
          <input type="hidden" name="approved" value={(!e.approved).toString()} />
          <button
            type="submit"
            className={
              e.approved
                ? "rounded-md bg-emerald-500 px-2.5 py-0.5 text-[11px] font-semibold text-white hover:bg-emerald-400"
                : "rounded-md border border-white/10 px-2.5 py-0.5 text-[11px] font-medium text-slate-300 hover:bg-white/5"
            }
          >
            {e.approved ? "Approved ✓" : "Approve"}
          </button>
        </form>
      ) : (
        <StatusPill
          label={e.approved ? "Approved ✓" : "Pending"}
          tone={e.approved ? "active" : "inactive"}
        />
      ),
    );
    push(
      "archived",
      "Archived",
      editable("archived") ? (
        <PinConfirmButton
          action={setArchived}
          fields={{ employeeId: e.id, archived: (!e.archived).toString() }}
          confirmMessage={e.archived ? "Unarchive this employee?" : "Archive this employee?"}
          className={
            e.archived
              ? "rounded-md bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-300 hover:bg-amber-500/25"
              : "rounded-md border border-white/10 px-2 py-0.5 text-[11px] font-medium text-slate-300 hover:bg-white/5"
          }
        >
          {e.archived ? "Unarchive" : "Archive"}
        </PinConfirmButton>
      ) : (
        <span className={e.archived ? "rounded-md bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-300" : "text-slate-500"}>
          {e.archived ? "Archived" : "—"}
        </span>
      ),
    );

    return { nameNode, cells, isDuplicate, name };
  }

  // Display-only counts for the header stat chips (same archived view as the
  // "x of y employees" total below).
  const inView = all.filter((e) => e.archived === showArchived);
  const activeCount = inView.filter((e) => e.active).length;
  const approvedCount = inView.filter((e) => e.approved).length;
  const pendingCount = inView.length - approvedCount;
  const missingDocsCount = inView.filter((e) => e.documents.length === 0).length;

  return (
    // data-fit-screen: on lg+ the admin layout becomes exactly one screen tall
    // and this page fills what is left under the nav, so only the table scrolls.
    <main
      data-fit-screen
      className="mx-auto w-full max-w-[1400px] px-4 py-2 lg:flex lg:min-h-0 lg:flex-1 lg:flex-col"
    >
      <section className={`shrink-0 ${cardClass}`}>
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 xl:flex-nowrap">
          <div className="flex shrink-0 items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-gradient-to-br from-sky-400 to-blue-600 text-white shadow-lg shadow-blue-600/30">
              <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-4 w-4"><rect x="2.5" y="3.5" width="15" height="13" rx="1.5" /><path d="M2.5 8h15M2.5 12.5h15M8 3.5v13" /></svg>
            </span>
            <div>
              <h1 className="whitespace-nowrap text-[13px] font-bold uppercase tracking-[0.12em] text-white">Employee Data Grid</h1>
              <p className="hidden text-[10px] leading-tight text-slate-400 2xl:block">All employees with document attachments and approval status.</p>
            </div>
          </div>
          <div className="flex flex-1 flex-wrap items-center justify-center gap-1.5 lg:flex-nowrap">
            <span className="flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-sky-400/50 bg-sky-500/10 px-2 text-[10px] uppercase tracking-wider text-sky-200 shadow-inner shadow-sky-500/10">
              Total <span className="text-sm font-bold text-white">{inView.length}</span>
            </span>
            <span className={chip}>
              <span className="h-2 w-2 rounded-full bg-emerald-400 shadow shadow-emerald-400/60" />
              Active <span className="text-sm font-bold text-white">{activeCount}</span>
            </span>
            <span className={chip}>
              <span className="h-2 w-2 rounded-full bg-teal-300 shadow shadow-teal-300/60" />
              Approved <span className="text-sm font-bold text-white">{approvedCount}</span>
            </span>
            <span className={chip}>
              <span className="h-2 w-2 rounded-full bg-amber-400 shadow shadow-amber-400/60" />
              Pending <span className="text-sm font-bold text-white">{pendingCount}</span>
            </span>
            <span className={chip}>
              <span className="h-2 w-2 rounded-full bg-rose-400 shadow shadow-rose-400/60" />
              No docs <span className="text-sm font-bold text-white">{missingDocsCount}</span>
            </span>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 lg:ml-auto lg:flex-nowrap">
            <Link
              href="/admin"
              className="flex h-7 items-center whitespace-nowrap rounded-md border border-sky-400/25 bg-sky-400/[0.06] px-3 text-xs font-medium text-sky-200 transition-colors hover:bg-sky-400/15"
            >
              ← Admin home
            </Link>
            {canLibrary && (
              <PinUnlockLink
                href="/api/documents-export"
                scope="export"
                className="flex h-7 items-center whitespace-nowrap rounded-md bg-gradient-to-b from-sky-500 to-blue-600 px-3 text-xs font-semibold text-white shadow-lg shadow-blue-900/50 transition-colors hover:from-sky-400 hover:to-blue-500"
              >
                ⬇ Download all documents
              </PinUnlockLink>
            )}
          </div>
        </div>
      </section>

      <section className={`mt-2 overflow-hidden ${cardClass} lg:flex lg:min-h-0 lg:flex-1 lg:flex-col`}>
        <GridControls
          total={all.filter((e) => e.archived === showArchived).length}
          shown={employees.length}
          duplicateCount={duplicateIds.size}
          showArchived={showArchived}
          archivedCount={all.filter((e) => e.archived).length}
        />

        {/* Data table. The Employee column is frozen on horizontal scroll and
            the header stays sticky on vertical scroll; the pager shows one
            page of the already-rendered rows at a time. */}
        {/* On lg+ the table area takes whatever height is left on screen
            (flex-1), so the page itself never scrolls; rows scroll inside. */}
        <InvoicesPager heightClass="max-h-[70vh] lg:max-h-none lg:flex-1">
          <table className="w-full border-separate border-spacing-0 text-[13px]">
            <thead className="sticky top-0 z-20 bg-[#0d1a31]">
              <tr>
                {show("name") && (
                  <th className={thFrozen}>
                    <Link
                      href={nameSortHref}
                      title={sortByName && nameDir === "asc" ? "Sort Z to A" : "Sort A to Z"}
                      className="flex items-center gap-1 hover:text-white"
                    >
                      Employee
                      <span className={sortByName ? "text-sky-200" : "text-slate-600"}>
                        {sortByName ? (nameDir === "asc" ? "▲" : "▼") : "▲▼"}
                      </span>
                    </Link>
                  </th>
                )}
                {show("site") && <th className={th}>Site</th>}
                {show("active") && <th className={th}>Status</th>}
                {show("address") && <th className={th}>Address</th>}
                {show("email") && <th className={th}>Email</th>}
                {show("phone") && <th className={th}>Phone</th>}
                {show("ssn") && <th className={th}>SS#</th>}
                {show("dob") && <th className={th}>Date of Birth</th>}
                {show("ktn") && <th className={th}>Known Traveler #</th>}
                {show("driverLicense") && <th className={th}>Driver License</th>}
                {show("safetyExpiry") && <th className={th}>Safety Expiry</th>}
                {show("twicExpiry") && <th className={th}>TWIC # / Expiry</th>}
                {show("certification") && <th className={th}>Certification</th>}
                {show("utilityBill") && <th className={th}>Utility Bill</th>}
                {show("payRate") && <th className={th}>Pay Rate</th>}
                {show("billRate") && <th className={th}>Bill Rate</th>}
                {show("hireDate") && <th className={th}>Hire Date</th>}
                {show("frc") && <th className={th}>FRC</th>}
                {show("creditCard") && <th className={th}>Credit Card</th>}
                {show("emailNeeded") && <th className={th}>Email Needed</th>}
                {show("benefits") && <th className={th}>Benefits</th>}
                {show("hrReviewed") && <th className={th}>HR Reviewed</th>}
                {show("approved") && <th className={th}>Approved</th>}
                {show("archived") && <th className={th}>Archived</th>}
              </tr>
            </thead>
            <tbody>
              {employees.length === 0 && (
                <tr>
                  <td className="px-4 py-10 text-center text-sm text-slate-500" colSpan={visibleCount || 1}>
                    {all.length === 0 ? "No employees yet." : "No employees match your search/filter."}
                  </td>
                </tr>
              )}
              {employees.map((e) => {
                const { nameNode, cells } = buildRow(e);
                // The frozen body cell carries an OPAQUE background so scrolled
                // content can't bleed through; the approved-row highlight that
                // the <tr>'s emerald tint would normally show is instead
                // rendered on this opaque cell via an inset ring token (FEAT-003).
                const frozenBg = e.approved
                  ? "bg-[#0c1b2e] ring-inset ring-1 ring-emerald-500/25 group-hover:bg-[#10223a]"
                  : "bg-[#0c182d] group-hover:bg-[#10203a]";
                return (
                  <tr
                    key={e.id}
                    data-row
                    className={`group transition-colors hover:bg-sky-400/[0.05] ${e.approved ? "bg-emerald-500/[0.06]" : ""}`}
                  >
                    {show("name") && (
                      <td className={`${tdFrozenBase} ${frozenBg} whitespace-nowrap font-medium text-white`}>
                        {/* Phones: first/last name stack, so the frozen column stays narrow. */}
                        <div className="max-sm:w-[6.75rem] max-sm:whitespace-normal max-sm:break-words">{nameNode}</div>
                      </td>
                    )}
                    {cells.map((c) => (
                      <td key={c.key} className={td}>
                        {/* Phones: wide cells wrap, so each column fits beside the frozen one. */}
                        <div className="max-sm:max-w-[11.5rem]">{c.node}</div>
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </InvoicesPager>
      </section>
    </main>
  );
}
