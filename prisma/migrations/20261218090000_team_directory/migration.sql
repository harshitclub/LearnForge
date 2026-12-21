-- AlterTable
ALTER TABLE "User" ADD COLUMN     "department_id" UUID,
ADD COLUMN     "manager_id" UUID;

-- AlterTable
ALTER TABLE "Invitation" ADD COLUMN     "department_id" UUID,
ADD COLUMN     "team_id" UUID;

-- CreateTable
CREATE TABLE "Department" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "Department_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Team" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "department_id" UUID NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "Team_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TeamMembership" (
    "organization_id" UUID NOT NULL,
    "department_id" UUID NOT NULL,
    "team_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,

    CONSTRAINT "TeamMembership_pkey" PRIMARY KEY ("team_id","user_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Department_organization_id_id_key" ON "Department"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Team_organization_id_department_id_id_key" ON "Team"("organization_id", "department_id", "id");

-- CreateIndex
CREATE INDEX "TeamMembership_organization_id_user_id_idx" ON "TeamMembership"("organization_id", "user_id");

-- CreateIndex
CREATE INDEX "User_organization_id_manager_id_idx" ON "User"("organization_id", "manager_id");

-- CreateIndex
CREATE UNIQUE INDEX "User_organization_id_department_id_id_key" ON "User"("organization_id", "department_id", "id");

-- AddForeignKey
ALTER TABLE "Department" ADD CONSTRAINT "Department_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Team" ADD CONSTRAINT "Team_organization_id_department_id_fkey" FOREIGN KEY ("organization_id", "department_id") REFERENCES "Department"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamMembership" ADD CONSTRAINT "TeamMembership_organization_id_department_id_team_id_fkey" FOREIGN KEY ("organization_id", "department_id", "team_id") REFERENCES "Team"("organization_id", "department_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "TeamMembership" ADD CONSTRAINT "TeamMembership_organization_id_department_id_user_id_fkey" FOREIGN KEY ("organization_id", "department_id", "user_id") REFERENCES "User"("organization_id", "department_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "User" ADD CONSTRAINT "User_organization_id_department_id_fkey" FOREIGN KEY ("organization_id", "department_id") REFERENCES "Department"("organization_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "User" ADD CONSTRAINT "User_organization_id_manager_id_fkey" FOREIGN KEY ("organization_id", "manager_id") REFERENCES "User"("organization_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "Invitation" ADD CONSTRAINT "Invitation_organization_id_department_id_fkey" FOREIGN KEY ("organization_id", "department_id") REFERENCES "Department"("organization_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "Invitation" ADD CONSTRAINT "Invitation_organization_id_department_id_team_id_fkey" FOREIGN KEY ("organization_id", "department_id", "team_id") REFERENCES "Team"("organization_id", "department_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;


ALTER TABLE "User" ADD CONSTRAINT no_self_manager CHECK (manager_id <> id);
ALTER TABLE "Invitation" ADD CONSTRAINT team_needs_department CHECK (team_id IS NULL OR department_id IS NOT NULL);
CREATE UNIQUE INDEX department_name_unique ON "Department"(organization_id,lower(name));
CREATE UNIQUE INDEX team_name_unique ON "Team"(organization_id,department_id,lower(name));
ALTER TABLE "Department" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Department" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Department"
 USING (organization_id = NULLIF(current_setting('app.current_org_id',true),'')::uuid OR current_setting('app.bypass_rls',true)='true');
ALTER TABLE "Team" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Team" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Team"
 USING (organization_id = NULLIF(current_setting('app.current_org_id',true),'')::uuid OR current_setting('app.bypass_rls',true)='true');
ALTER TABLE "TeamMembership" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TeamMembership" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "TeamMembership"
 USING (organization_id = NULLIF(current_setting('app.current_org_id',true),'')::uuid OR current_setting('app.bypass_rls',true)='true');
