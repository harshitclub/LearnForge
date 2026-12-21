BEGIN;
DROP TABLE "MfaRecoveryCode";
ALTER TABLE "User" DROP COLUMN "mfa_enabled", DROP COLUMN "mfa_secret_enc";
COMMIT;
