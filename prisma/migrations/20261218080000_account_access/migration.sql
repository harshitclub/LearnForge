ALTER TABLE "User" ADD COLUMN "training_announcements" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "RefreshToken" ADD COLUMN "device" TEXT NOT NULL DEFAULT 'Unknown browser';
CREATE INDEX "RefreshToken_active_family" ON "RefreshToken" ("user_id", "family_id", "expires_at")
  WHERE "used_at" IS NULL AND "revoked_at" IS NULL;
