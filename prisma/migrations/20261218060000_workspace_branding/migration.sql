ALTER TABLE "Organization"
  ADD COLUMN "display_name" TEXT,
  ADD COLUMN "logo_initials" TEXT,
  ADD COLUMN "training_alerts" BOOLEAN NOT NULL DEFAULT true;
