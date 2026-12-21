-- AlterTable
ALTER TABLE "OrganizationCourseAccess" ADD COLUMN     "expires_at" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "PlanChange" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "actor_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "seats" INTEGER NOT NULL,
    "renew_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlanChange_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MaintenanceWindow" (
    "id" UUID NOT NULL,
    "message" TEXT NOT NULL,
    "starts_at" TIMESTAMPTZ(3) NOT NULL,
    "ends_at" TIMESTAMPTZ(3) NOT NULL,
    "cancelled_at" TIMESTAMPTZ(3),

    CONSTRAINT "MaintenanceWindow_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReportExport" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "actor_id" UUID NOT NULL,
    "filters" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "result" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReportExport_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PlanChange_organization_id_created_at_idx" ON "PlanChange"("organization_id", "created_at");

-- CreateIndex
CREATE INDEX "MaintenanceWindow_ends_at_idx" ON "MaintenanceWindow"("ends_at");

-- CreateIndex
CREATE INDEX "ReportExport_organization_id_actor_id_created_at_idx" ON "ReportExport"("organization_id", "actor_id", "created_at");

-- CreateIndex
CREATE INDEX "ReportExport_status_created_at_idx" ON "ReportExport"("status", "created_at");

-- AddForeignKey
ALTER TABLE "PlanChange" ADD CONSTRAINT "PlanChange_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReportExport" ADD CONSTRAINT "ReportExport_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "MaintenanceWindow" ADD CONSTRAINT maintenance_range CHECK (ends_at>starts_at);
ALTER TABLE "PlanChange" ADD CONSTRAINT valid_seats CHECK (seats>=0);
CREATE INDEX licensed_until ON "OrganizationCourseAccess"(expires_at) WHERE expires_at IS NOT NULL;
ALTER TABLE "ReportExport" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ReportExport" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ReportExport" USING (organization_id = NULLIF(current_setting('app.current_org_id',true),'')::uuid OR current_setting('app.bypass_rls',true)='true');
ALTER TABLE "PlanChange" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PlanChange" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "PlanChange" USING (current_setting('app.bypass_rls',true)='true');
ALTER TABLE "MaintenanceWindow" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "MaintenanceWindow" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "MaintenanceWindow" USING (current_setting('app.bypass_rls',true)='true');