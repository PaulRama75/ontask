import { describe, it, expect, beforeEach, vi } from "vitest";

// ---------- in-memory DB ----------
type U = { id: string; email: string; name: string; role: string; active: boolean; receivesInvoiceAdminEmails: boolean };
const db: { users: U[]; invoices: any[] } = { users: [], invoices: [] };
let me: U | null = null;

const matchUser = (u: U, w: any = {}) =>
  Object.entries(w).every(([k, v]: any) => (v && typeof v === "object" && "in" in v ? v.in.includes((u as any)[k]) : (u as any)[k] === v));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findMany: async ({ where }: any) => db.users.filter((u) => matchUser(u, where)),
      findUnique: async ({ where }: any) => db.users.find((u) => u.id === where.id) ?? null,
    },
    invoice: {
      findUnique: async ({ where }: any) => {
        const inv = db.invoices.find((i) => i.id === where.id);
        return inv ? structuredClone(inv) : null;
      },
      update: async ({ where, data }: any) => {
        const inv = db.invoices.find((i) => i.id === where.id);
        Object.assign(inv, data);
        return inv;
      },
    },
  },
}));
vi.mock("@/lib/auth", () => ({ getCurrentUser: async () => me }));
vi.mock("@/lib/storage", () => ({ saveInvoiceFile: vi.fn(), getFile: async () => ({ buffer: Buffer.from("PDF") }) }));
vi.mock("@/lib/crypto", () => ({ maskSsn: (x: any) => x, safeDecrypt: (x: any) => x }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({ redirect: () => {} }));
vi.mock("exceljs", () => ({ default: {} }));

// ---------- provider mocks (Resend via fetch, SMTP via nodemailer) ----------
// EMAIL_TEST_PROVIDER=smtp runs every test through the SMTP path instead.
const PROVIDER = process.env.EMAIL_TEST_PROVIDER === "smtp" ? "smtp" : "resend";
vi.mock("nodemailer", async () => {
  const real: any = await vi.importActual("nodemailer");
  return {
    default: {
      createTransport: (opts: any) => {
        const realTransport = LIVE ? real.default.createTransport(opts) : null;
        return {
          sendMail: async (mail: any) => {
            const override = resendScript.shift();
            const r = override ? override(mail) : null;
            if (r instanceof Error) throw r;
            if (r) {
              // Translate the scripted HTTP status into an SMTP failure.
              const status = (r as Response).status;
              throw Object.assign(new Error(`smtp ${status}`), { responseCode: status === 429 ? 421 : 550 });
            }
            if (LIVE) {
              if (!ALLOWED(String(mail.to))) throw new Error(`BLOCKED: refusing to email ${mail.to} in live test`);
              await realTransport.sendMail(mail);
            }
            sent.push({ to: mail.to, subject: mail.subject, html: mail.html, attachments: mail.attachments });
            return { messageId: "x" };
          },
        };
      },
    },
  };
});

// ---------- Resend mock ----------
type Sent = { to: string; subject: string; html: string; attachments?: any[] };
let sent: Sent[] = [];
let resendScript: ((body: any) => Response | Error | null)[] = []; // per-call overrides
// LIVE_EMAIL_TEST=1 → emails really go out through Resend, but ONLY to the
// two test mailboxes below; anything else throws before a request is made.
const LIVE = process.env.LIVE_EMAIL_TEST === "1";
const REAL_KEY = process.env.RESEND_API_KEY;
const REAL_SMTP = { host: process.env.SMTP_HOST, user: process.env.SMTP_USER, pass: process.env.SMTP_PASS };
const realFetch = globalThis.fetch;
const ALLOWED = (addr: string) => {
  const a = addr.toLowerCase();
  return a === "pitam@ramiscope.us" || /^pitampandey1(\+[a-z0-9]+)?@gmail\.com$/.test(a);
};
globalThis.fetch = vi.fn(async (url: any, init: any) => {
  if (PROVIDER === "smtp") throw new Error("Resend must not be called when SMTP is configured");
  expect(String(url)).toBe("https://api.resend.com/emails");
  const body = JSON.parse(init.body);
  const override = resendScript.shift();
  const r = override ? override(body) : null;
  if (r instanceof Error) throw r;
  if (r) return r;
  if (LIVE) {
    if (!ALLOWED(String(body.to))) throw new Error(`BLOCKED: refusing to email ${body.to} in live test`);
    const res = await realFetch(url, init);
    if (res.ok) sent.push(body);
    else console.error("[live] Resend rejected", body.to, res.status, await res.clone().text());
    return res;
  }
  sent.push(body);
  return new Response(JSON.stringify({ id: "x" }), { status: 200 });
}) as any;

if (LIVE && PROVIDER === "resend" && !REAL_KEY) throw new Error("LIVE_EMAIL_TEST needs RESEND_API_KEY (and EMAIL_FROM) in .env");
if (LIVE && PROVIDER === "smtp" && !(REAL_SMTP.host && REAL_SMTP.user && REAL_SMTP.pass))
  throw new Error("LIVE_EMAIL_TEST with EMAIL_TEST_PROVIDER=smtp needs SMTP_HOST, SMTP_USER, SMTP_PASS (and SMTP_FROM) in .env");
const A = await import("@/app/admin/invoices/actions");

// The two addresses Purnima asked to use (plus Gmail "+" aliases of the second, same mailbox).
const PM = "pitam@ramiscope.us";
const AM = "pitampandey1@gmail.com";
const ADMIN = "pitampandey1+admin@gmail.com";
const ADMIN2 = "pitampandey1+admin2@gmail.com";
const CLIENT = "pitampandey1+client@gmail.com";

const user = (id: string, email: string, role: string, extra: Partial<U> = {}): U => ({
  id, email, name: id, role, active: true, receivesInvoiceAdminEmails: false, ...extra,
});
const fd = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };
const to = (subjectPart: string) => sent.filter((s) => s.subject.includes(subjectPart)).map((s) => s.to).sort();

beforeEach(() => {
  if (PROVIDER === "smtp") {
    delete process.env.RESEND_API_KEY;
    process.env.SMTP_HOST = LIVE ? REAL_SMTP.host : "smtp.test";
    process.env.SMTP_USER = LIVE ? REAL_SMTP.user : "u";
    process.env.SMTP_PASS = LIVE ? REAL_SMTP.pass : "p";
  } else {
    delete process.env.SMTP_HOST;
    process.env.RESEND_API_KEY = LIVE ? REAL_KEY : "test-key";
  }
  process.env.APP_BASE_URL = "https://app.example";
  sent = []; resendScript = [];
  db.users = [user("pm", PM, "PROJECT_MANAGER"), user("am", AM, "ACCOUNT_MANAGER"), user("ad", ADMIN, "ADMIN"), user("ad2", ADMIN2, "SUPER_ADMIN")];
  db.invoices = [{
    id: "inv1", invoiceNumber: "1001", site: "Houston <Plant>", clientName: "Acme", status: "DRAFT",
    createdByUserId: "pm", client: { email: CLIENT, name: "Acme" },
    lineItems: [{ description: "Labor", amount: 1500 }], attachments: [{ fileName: "ts.pdf", storageKey: "k" }],
  }];
});

async function as(id: string, fn: () => Promise<any>) { me = db.users.find((u) => u.id === id)!; return fn(); }

// Runs one step and returns everyone that step emailed.
async function step(id: string, fn: () => Promise<any>) {
  sent = [];
  expect(await as(id, fn)).toEqual({ ok: true });
  return sent.map((s) => s.to).sort();
}

describe("full happy path Submit → AM → Admin → Sent", () => {
  it("emails exactly the right people at every step and never the client", async () => {
    const all: Sent[] = [];

    expect(await step("pm", () => A.submitInvoice(fd({ invoiceId: "inv1" })))).toEqual([AM]);
    expect(db.invoices[0].status).toBe("SUBMITTED");
    expect(sent[0].subject).toContain("ready for review");
    all.push(...sent);

    expect(await step("am", () => A.approveInvoice(fd({ invoiceId: "inv1" })))).toEqual([ADMIN, ADMIN2].sort());
    expect(db.invoices[0].status).toBe("AM_APPROVED");
    expect(sent[0].subject).toContain("ready for final approval");
    all.push(...sent);

    expect(await step("ad", () => A.approveInvoiceFinal(fd({ invoiceId: "inv1" })))).toEqual([AM]);
    expect(db.invoices[0].status).toBe("ADMIN_APPROVED");
    expect(sent[0].subject).toContain("Invoice approved —");
    all.push(...sent);

    expect(await step("ad", () => A.sendInvoiceToClient(fd({ invoiceId: "inv1" })))).toEqual([PM]);
    expect(db.invoices[0].status).toBe("SENT");
    expect(db.invoices[0].sentAt).toBeInstanceOf(Date);
    expect(db.invoices[0].lastModifiedByUserId).toBe("ad");
    expect(sent[0].subject).toContain("Your invoice was marked as Sent");
    all.push(...sent);

    expect(all.map((m) => m.to)).not.toContain(CLIENT);
    for (const m of all) {
      expect(`${m.subject} ${m.html}`).not.toMatch(/to (the )?client/i);
      expect(m.attachments ?? []).toHaveLength(0);
    }
  });

  it("every workflow email has invoice number, escaped site and Open invoice link", async () => {
    await as("pm", () => A.submitInvoice(fd({ invoiceId: "inv1" })));
    const m = sent[0];
    expect(m.subject).toContain("#1001");
    expect(m.html).toContain("Houston &lt;Plant&gt;");
    expect(m.html).not.toContain("<Plant>");
    expect(m.html).toContain("https://app.example/admin/invoices/inv1");
  });

  it("Admin sending directly from AM_APPROVED reaches SENT and emails only the creator", async () => {
    db.invoices[0].status = "AM_APPROVED";
    expect(await step("ad", () => A.sendInvoiceToClient(fd({ invoiceId: "inv1" })))).toEqual([PM]);
    expect(db.invoices[0].status).toBe("SENT");
  });
});

const mockOnly = LIVE ? describe.skip : describe;

mockOnly("recipient lookup", () => {
  it("designated invoice admin gets admin emails alone", async () => {
    db.users.find((u) => u.id === "ad2")!.receivesInvoiceAdminEmails = true;
    db.invoices[0].status = "SUBMITTED";
    await as("am", () => A.approveInvoice(fd({ invoiceId: "inv1" })));
    expect(to("ready for final approval")).toEqual([ADMIN2]);
  });
  it("every active Account Manager gets the Submit and Admin-approved emails, disabled ones don't", async () => {
    const AM2 = "pitampandey1+am2@gmail.com";
    db.users.push(user("am2", AM2, "ACCOUNT_MANAGER"));
    db.users.push(user("am3", "pitampandey1+off@gmail.com", "ACCOUNT_MANAGER", { active: false }));
    expect(await step("pm", () => A.submitInvoice(fd({ invoiceId: "inv1" })))).toEqual([AM, AM2].sort());
    db.invoices[0].status = "AM_APPROVED";
    expect(await step("ad", () => A.approveInvoiceFinal(fd({ invoiceId: "inv1" })))).toEqual([AM, AM2].sort());
  });
  it("no active Account Manager → nobody is emailed (no admin fallback), only a warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      db.users.find((u) => u.id === "am")!.active = false;
      expect(await step("pm", () => A.submitInvoice(fd({ invoiceId: "inv1" })))).toEqual([]);
      expect(db.invoices[0].status).toBe("SUBMITTED");
      db.invoices[0].status = "AM_APPROVED";
      expect(await step("ad", () => A.approveInvoiceFinal(fd({ invoiceId: "inv1" })))).toEqual([]);
      expect(db.invoices[0].status).toBe("ADMIN_APPROVED");
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
  it("inactive creator → Send still works and nobody is emailed", async () => {
    db.invoices[0].status = "ADMIN_APPROVED";
    db.users.find((u) => u.id === "pm")!.active = false;
    expect(await step("ad", () => A.sendInvoiceToClient(fd({ invoiceId: "inv1" })))).toEqual([]);
    expect(db.invoices[0].status).toBe("SENT");
  });
  it("creator who presses Send themselves still gets the confirmation, once", async () => {
    db.invoices[0].createdByUserId = "ad";
    db.invoices[0].status = "ADMIN_APPROVED";
    expect(await step("ad", () => A.sendInvoiceToClient(fd({ invoiceId: "inv1" })))).toEqual([ADMIN]);
  });
  it("two Account Managers sharing a mailbox get one email", async () => {
    db.invoices[0].status = "AM_APPROVED";
    db.users.push(user("am2", AM.toUpperCase(), "ACCOUNT_MANAGER")); // same mailbox, different case
    expect(await step("ad", () => A.approveInvoiceFinal(fd({ invoiceId: "inv1" })))).toEqual([AM]);
  });
});

describe("reject / reply", () => {
  it("AM rejects → creator emailed with reason, back to DRAFT; reply goes to rejector", async () => {
    db.invoices[0].status = "SUBMITTED";
    expect(await as("am", () => A.rejectInvoice(fd({ invoiceId: "inv1", reason: "Wrong <hours>" })))).toEqual({ ok: true });
    expect(db.invoices[0].status).toBe("DRAFT");
    expect(to("Invoice rejected")).toEqual([PM]);
    expect(sent[0].html).toContain("Wrong &lt;hours&gt;");
    await as("pm", () => A.replyToRejection(fd({ invoiceId: "inv1", message: "fixed" })));
    expect(to("Reply —")).toEqual([AM]);
  });
  it("Admin rejects at AM_APPROVED → creator emailed", async () => {
    db.invoices[0].status = "AM_APPROVED";
    await as("ad", () => A.rejectInvoice(fd({ invoiceId: "inv1", reason: "x" })));
    expect(to("Invoice rejected")).toEqual([PM]);
  });
});

mockOnly("delivery failures", () => {
  it("Resend 429 is retried and the email still arrives", async () => {
    resendScript = [() => new Response("rate", { status: 429, headers: { "retry-after": "0" } })];
    await as("pm", () => A.submitInvoice(fd({ invoiceId: "inv1" })));
    expect(to("ready for review")).toEqual([AM]);
  });
  it("one recipient permanently failing does not stop the others or the status change", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    db.invoices[0].status = "SUBMITTED";
    resendScript = [() => new Response("bad", { status: 422 })]; // first admin email rejected
    expect(await as("am", () => A.approveInvoice(fd({ invoiceId: "inv1" })))).toEqual({ ok: true });
    expect(db.invoices[0].status).toBe("AM_APPROVED");
    expect(to("ready for final approval")).toHaveLength(1);
  });
  it("network error (fetch throws 3x) does not crash the action", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const boom = () => new Error("ECONNRESET");
    resendScript = [boom, boom, boom];
    expect(await as("pm", () => A.submitInvoice(fd({ invoiceId: "inv1" })))).toEqual({ ok: true });
    expect(db.invoices[0].status).toBe("SUBMITTED");
  });
  it("creator email failure is logged but the invoice still becomes SENT", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    error.mockClear();
    db.invoices[0].status = "ADMIN_APPROVED";
    resendScript = [() => new Response("bad", { status: 403 })];
    expect(await step("ad", () => A.sendInvoiceToClient(fd({ invoiceId: "inv1" })))).toEqual([]);
    expect(db.invoices[0].status).toBe("SENT");
    expect(db.invoices[0].sentAt).toBeInstanceOf(Date);
    expect(error).toHaveBeenCalledWith(
      "[invoice-notify] email not delivered",
      expect.objectContaining({ invoiceId: "inv1", to: PM }),
    );
  });
});

mockOnly("permissions unchanged", () => {
  it("AM cannot give final approval; PM cannot approve", async () => {
    db.invoices[0].status = "AM_APPROVED";
    expect((await as("am", () => A.approveInvoiceFinal(fd({ invoiceId: "inv1" })))).ok).toBe(false);
    db.invoices[0].status = "SUBMITTED";
    expect((await as("pm", () => A.approveInvoice(fd({ invoiceId: "inv1" })))).ok).toBe(false);
    expect(sent).toHaveLength(0);
  });
  it("only Admin / Super Admin can Send", async () => {
    for (const status of ["AM_APPROVED", "ADMIN_APPROVED"]) {
      for (const id of ["pm", "am"]) {
        db.invoices[0].status = status;
        expect((await as(id, () => A.sendInvoiceToClient(fd({ invoiceId: "inv1" })))).ok).toBe(false);
        expect(db.invoices[0].status).toBe(status);
      }
    }
    expect(sent).toHaveLength(0);
    expect(await step("ad2", () => A.sendInvoiceToClient(fd({ invoiceId: "inv1" })))).toEqual([PM]);
    expect(db.invoices[0].status).toBe("SENT");
  });
  it("Send is refused before the Account Manager approves, and once already sent", async () => {
    for (const status of ["DRAFT", "SUBMITTED", "SENT", "PAID"]) {
      db.invoices[0].status = status;
      expect((await as("ad", () => A.sendInvoiceToClient(fd({ invoiceId: "inv1" })))).ok).toBe(false);
      expect(db.invoices[0].status).toBe(status);
    }
    expect(sent).toHaveLength(0);
  });
});
