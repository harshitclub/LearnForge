-- CreateEnum
CREATE TYPE "AssignmentOutcome" AS ENUM ('PENDING', 'ASSIGNED', 'ALREADY_ASSIGNED', 'COMPLETED', 'REVOKED', 'INACTIVE', 'UNAVAILABLE');

-- AlterTable
ALTER TABLE "CourseEnrollment" ADD COLUMN     "batch_id" UUID,
ADD COLUMN     "due_at" TIMESTAMPTZ(6),
ADD COLUMN     "mandatory" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "video_completed_at" TIMESTAMPTZ(6);

-- CreateTable
CREATE TABLE "AssignmentBatch" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "actor_id" UUID NOT NULL,
    "course_version_id" UUID NOT NULL,
    "team_ids" UUID[],
    "department_ids" UUID[],
    "mandatory" BOOLEAN NOT NULL,
    "due_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(6),

    CONSTRAINT "AssignmentBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AssignmentResult" (
    "organization_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "outcome" "AssignmentOutcome" NOT NULL DEFAULT 'PENDING',

    CONSTRAINT "AssignmentResult_pkey" PRIMARY KEY ("batch_id","user_id")
);

-- CreateIndex
CREATE INDEX "AssignmentBatch_finished_at_created_at_idx" ON "AssignmentBatch"("finished_at", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "AssignmentBatch_organization_id_id_key" ON "AssignmentBatch"("organization_id", "id");

-- CreateIndex
CREATE INDEX "AssignmentResult_batch_id_outcome_user_id_idx" ON "AssignmentResult"("batch_id", "outcome", "user_id");

-- CreateIndex
CREATE INDEX "CourseEnrollment_organization_id_status_due_at_idx" ON "CourseEnrollment"("organization_id", "status", "due_at");

-- AddForeignKey
ALTER TABLE "AssignmentBatch" ADD CONSTRAINT "AssignmentBatch_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssignmentBatch" ADD CONSTRAINT "AssignmentBatch_course_version_id_fkey" FOREIGN KEY ("course_version_id") REFERENCES "CourseVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssignmentResult" ADD CONSTRAINT "AssignmentResult_organization_id_batch_id_fkey" FOREIGN KEY ("organization_id", "batch_id") REFERENCES "AssignmentBatch"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssignmentResult" ADD CONSTRAINT "AssignmentResult_organization_id_user_id_fkey" FOREIGN KEY ("organization_id", "user_id") REFERENCES "User"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CourseEnrollment" ADD CONSTRAINT "CourseEnrollment_organization_id_batch_id_fkey" FOREIGN KEY ("organization_id", "batch_id") REFERENCES "AssignmentBatch"("organization_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "AssignmentBatch" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AssignmentBatch" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AssignmentBatch"
 USING (organization_id = NULLIF(current_setting('app.current_org_id',true),'')::uuid OR current_setting('app.bypass_rls',true)='true');
ALTER TABLE "AssignmentResult" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AssignmentResult" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AssignmentResult"
 USING (organization_id = NULLIF(current_setting('app.current_org_id',true),'')::uuid OR current_setting('app.bypass_rls',true)='true');
