ALTER TABLE "User" ADD COLUMN verification_required boolean NOT NULL DEFAULT false;
UPDATE "User" u SET verification_required = true WHERE status = 'PENDING_VERIFICATION'
 OR (status = 'DISABLED' AND EXISTS (SELECT FROM "EmailVerificationToken" t WHERE t.user_id = u.id AND t.used_at IS NULL)
 AND NOT EXISTS (SELECT FROM "EmailVerificationToken" t WHERE t.user_id = u.id AND t.used_at IS NOT NULL));
