-- Per-user recipients for travel / IT / credit-card notifications, picked on
-- the Users page. Additive only; nobody is ticked, so emails keep going to the
-- current fixed addresses until an admin picks someone.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "receivesTravelEmails" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "receivesItEmails" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "receivesCreditCardEmails" BOOLEAN NOT NULL DEFAULT false;
