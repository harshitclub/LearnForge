-- CreateTable
CREATE TABLE "Notification" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "source_id" UUID NOT NULL,
    "generation" TIMESTAMPTZ(3) NOT NULL,
    "message" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "read_at" TIMESTAMPTZ(6),

    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportRequest" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "subject" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "response" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMPTZ(6),

    CONSTRAINT "SupportRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Notification_organization_id_user_id_created_at_id_idx" ON "Notification"("organization_id", "user_id", "created_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Notification_source_id_kind_generation_key" ON "Notification"("source_id", "kind", "generation");

-- CreateIndex
CREATE INDEX "SupportRequest_organization_id_user_id_created_at_id_idx" ON "SupportRequest"("organization_id", "user_id", "created_at", "id");

-- CreateIndex
CREATE INDEX "SupportRequest_resolved_at_created_at_id_idx" ON "SupportRequest"("resolved_at", "created_at", "id");

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_organization_id_user_id_fkey" FOREIGN KEY ("organization_id", "user_id") REFERENCES "User"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportRequest" ADD CONSTRAINT "SupportRequest_organization_id_user_id_fkey" FOREIGN KEY ("organization_id", "user_id") REFERENCES "User"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Notification" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Notification" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Notification"
 USING (organization_id = NULLIF(current_setting('app.current_org_id',true),'')::uuid OR current_setting('app.bypass_rls',true)='true');
ALTER TABLE "SupportRequest" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SupportRequest" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "SupportRequest"
 USING (organization_id = NULLIF(current_setting('app.current_org_id',true),'')::uuid OR current_setting('app.bypass_rls',true)='true');
CREATE INDEX enrollment_reminder_due ON "CourseEnrollment"(due_at,id) WHERE status='ACTIVE' AND due_at IS NOT NULL;