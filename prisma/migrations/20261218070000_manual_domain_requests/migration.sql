-- Only approved domains belong in OrganizationDomain. A request does not reserve a domain.
CREATE TABLE "DomainRequest" (
  "id" UUID PRIMARY KEY,
  "organization_id" UUID NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "domain" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "DomainRequest_organization_id_domain_key" ON "DomainRequest" ("organization_id", "domain");
ALTER TABLE "DomainRequest" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "DomainRequest" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "DomainRequest"
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), '')::uuid
         OR current_setting('app.bypass_rls', true) = 'true');
