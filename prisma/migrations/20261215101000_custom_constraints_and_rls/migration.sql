-- Custom SQL constraints, partial unique indexes, composite tenant FKs, and RLS policies
-- Append to the initial Prisma migration SQL before running `prisma migrate deploy`.

-- 1. Partial unique indexes
CREATE UNIQUE INDEX IF NOT EXISTS uq_attempt_in_progress
  ON "AssessmentAttempt" (user_id, assessment_id)
  WHERE status = 'IN_PROGRESS';

CREATE UNIQUE INDEX IF NOT EXISTS uq_pending_invite
  ON "Invitation" (organization_id, lower(email))
  WHERE status = 'PENDING';

-- 2. CHECK constraints
ALTER TABLE "Organization"
  ADD CONSTRAINT chk_org_max_employees CHECK (max_employees >= 0);

ALTER TABLE "User"
  ADD CONSTRAINT chk_user_email_lowercase CHECK (email = lower(email));

ALTER TABLE "Invitation"
  ADD CONSTRAINT chk_invitation_email_lowercase CHECK (email = lower(email));

ALTER TABLE "AssessmentVersion"
  ADD CONSTRAINT chk_assessment_passing_score CHECK (passing_score_percent BETWEEN 1 AND 100),
  ADD CONSTRAINT chk_assessment_max_attempts CHECK (max_attempts >= 1),
  ADD CONSTRAINT chk_assessment_time_limit CHECK (time_limit_minutes >= 1);

ALTER TABLE "VideoProgress"
  ADD CONSTRAINT chk_progress_non_negative CHECK (unique_watched_secs >= 0 AND last_position_secs >= 0);

-- 3. Composite tenant-aware foreign keys
ALTER TABLE "CourseEnrollment"
  ADD CONSTRAINT fk_enrollment_tenant_user
  FOREIGN KEY (organization_id, user_id)
  REFERENCES "User" (organization_id, id)
  ON DELETE RESTRICT;

ALTER TABLE "VideoProgress"
  ADD CONSTRAINT fk_progress_tenant_user
  FOREIGN KEY (organization_id, user_id)
  REFERENCES "User" (organization_id, id)
  ON DELETE RESTRICT;

ALTER TABLE "AssessmentAttempt"
  ADD CONSTRAINT fk_attempt_tenant_user
  FOREIGN KEY (organization_id, user_id)
  REFERENCES "User" (organization_id, id)
  ON DELETE RESTRICT;

ALTER TABLE "Certificate"
  ADD CONSTRAINT fk_certificate_tenant_user
  FOREIGN KEY (organization_id, user_id)
  REFERENCES "User" (organization_id, id)
  ON DELETE RESTRICT;

-- 4. PostgreSQL Row-Level Security (FORCE ROW LEVEL SECURITY)
-- Policy allows matching transaction-local `app.current_org_id` or audited `app.bypass_rls = 'true'`.
DO $$
DECLARE
  tbl text;
  tenant_tables text[] := ARRAY[
    'User',
    'Invitation',
    'CourseEnrollment',
    'PlaybackSession',
    'VideoProgress',
    'AssessmentAttempt',
    'Certificate',
    'BulkImportJob',
    'EmailDelivery',
    'AuditLog'
  ];
BEGIN
  FOREACH tbl IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %I;', tbl);
    EXECUTE format($pol$
      CREATE POLICY tenant_isolation_policy ON %I
      USING (
        organization_id = NULLIF(current_setting('app.current_org_id', true), '')::uuid
        OR current_setting('app.bypass_rls', true) = 'true'
      )
      WITH CHECK (
        organization_id = NULLIF(current_setting('app.current_org_id', true), '')::uuid
        OR current_setting('app.bypass_rls', true) = 'true'
      );
    $pol$, tbl);
  END LOOP;
END
$$;
