-- CreateEnum
CREATE TYPE "ResourceKind" AS ENUM ('READING', 'PDF', 'PRACTICE');

-- AlterTable
ALTER TABLE "CourseVersionVideo" ADD COLUMN     "module_name" TEXT NOT NULL DEFAULT 'Lessons';

-- AlterTable
ALTER TABLE "Question" ADD COLUMN     "explanation" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "points" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "CourseResource" (
    "id" UUID NOT NULL,
    "course_version_id" UUID NOT NULL,
    "module_name" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "kind" "ResourceKind" NOT NULL,
    "content" TEXT,
    "file" BYTEA,
    "quiz" JSONB,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CourseResource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ResourceProgress" (
    "organization_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "resource_id" UUID NOT NULL,
    "completed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "best_score" INTEGER,

    CONSTRAINT "ResourceProgress_pkey" PRIMARY KEY ("user_id","resource_id")
);

-- CreateTable
CREATE TABLE "BankQuestion" (
    "id" UUID NOT NULL,
    "series_id" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "prompt" TEXT NOT NULL,
    "explanation" TEXT NOT NULL,
    "points" INTEGER NOT NULL,
    "options" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BankQuestion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CourseResource_course_version_id_created_at_idx" ON "CourseResource"("course_version_id", "created_at");

-- CreateIndex
CREATE INDEX "ResourceProgress_organization_id_user_id_idx" ON "ResourceProgress"("organization_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "BankQuestion_series_id_revision_key" ON "BankQuestion"("series_id", "revision");

-- AddForeignKey
ALTER TABLE "CourseResource" ADD CONSTRAINT "CourseResource_course_version_id_fkey" FOREIGN KEY ("course_version_id") REFERENCES "CourseVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ResourceProgress" ADD CONSTRAINT "ResourceProgress_organization_id_user_id_fkey" FOREIGN KEY ("organization_id", "user_id") REFERENCES "User"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ResourceProgress" ADD CONSTRAINT "ResourceProgress_resource_id_fkey" FOREIGN KEY ("resource_id") REFERENCES "CourseResource"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE "ResourceProgress" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ResourceProgress" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ResourceProgress"
 USING (organization_id = NULLIF(current_setting('app.current_org_id',true),'')::uuid OR current_setting('app.bypass_rls',true)='true');
ALTER TABLE "CourseResource" ADD CONSTRAINT resource_payload CHECK (
 (kind='PDF' AND file IS NOT NULL AND content IS NULL AND quiz IS NULL)
 OR (kind='READING' AND file IS NULL AND content IS NOT NULL AND quiz IS NULL)
 OR (kind='PRACTICE' AND file IS NULL AND content IS NULL AND quiz IS NOT NULL)
);
