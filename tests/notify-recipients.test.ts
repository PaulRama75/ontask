import { describe, it, expect, vi, beforeEach } from "vitest";

// Users ticked on the Users page for travel / IT / credit-card emails get them;
// with nobody ticked, the fixed fallback address is used.

type U = { email: string; active: boolean; receivesTravelEmails?: boolean; receivesItEmails?: boolean };

const db = vi.hoisted(() => ({ users: [] as U[] }));

vi.mock("../src/lib/prisma", () => ({
  prisma: {
    user: {
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        db.users.filter((u) => Object.entries(where).every(([k, v]) => (u as Record<string, unknown>)[k] === v)),
    },
  },
}));
vi.mock("../src/lib/email", () => ({ sendEmail: async () => true, emailButton: () => "" }));

import { flaggedRecipients } from "../src/lib/notifications";

describe("flaggedRecipients", () => {
  beforeEach(() => {
    db.users = [];
  });

  it("falls back to the default address when nobody is ticked", async () => {
    db.users = [{ email: "a@x.test", active: true }];
    expect(await flaggedRecipients("receivesTravelEmails", "fallback@x.test")).toEqual(["fallback@x.test"]);
  });

  it("sends to every active ticked user, skipping disabled ones and other kinds", async () => {
    db.users = [
      { email: "t1@x.test", active: true, receivesTravelEmails: true },
      { email: "t2@x.test", active: true, receivesTravelEmails: true },
      { email: "off@x.test", active: false, receivesTravelEmails: true },
      { email: "it@x.test", active: true, receivesItEmails: true },
    ];
    expect(await flaggedRecipients("receivesTravelEmails", "fallback@x.test")).toEqual(["t1@x.test", "t2@x.test"]);
    expect(await flaggedRecipients("receivesItEmails", "fallback@x.test")).toEqual(["it@x.test"]);
  });

  it("uses the fallback when the only ticked user is disabled", async () => {
    db.users = [{ email: "off@x.test", active: false, receivesTravelEmails: true }];
    expect(await flaggedRecipients("receivesTravelEmails", "fallback@x.test")).toEqual(["fallback@x.test"]);
  });
});
