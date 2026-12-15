import {
  encryptSensitiveText,
  generateRandomToken,
  normalizeEmail,
  sha256Hex,
} from "../../infra/crypto.js";
import {
  withSuperAdminBypassTx,
  withTenantTx,
  type TxClient,
} from "../../infra/prisma.js";
import { ConflictError, NotFoundError } from "../../shared/errors/AppError.js";
import { writeOutboxEvent } from "../../shared/outbox/outbox.js";
import {
  resolveTenantContext,
  type AuthenticatedActor,
} from "../../shared/plugins/tenant.js";
import { invalidateOrgAuthz } from "../auth/authzCache.js";
import type { CreateOrgInput, UpdateOrgInput } from "./organizations.schemas.js";
import { getOrgSeatStats } from "./seatAllocator.js";

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export async function createOrganizationInTx(
  tx: TxClient,
  actor: AuthenticatedActor,
  input: CreateOrgInput,
) {
  const adminEmail = normalizeEmail(input.initialAdminEmail);
  const domains = [...new Set(input.allowedDomains.map((d) => d.toLowerCase()))];
  const rawInviteToken = generateRandomToken(32);
  const tokenHash = sha256Hex(rawInviteToken);

  const existingSlug = await tx.organization.findUnique({
    where: { slug: input.slug },
    select: { id: true },
  });
  if (existingSlug) {
    throw new ConflictError("ORG_SLUG_EXISTS", "Organization slug already exists");
  }

  const existingUser = await tx.user.findUnique({
    where: { email: adminEmail },
    select: { id: true },
  });
  if (existingUser) {
    throw new ConflictError(
      "EMAIL_ALREADY_REGISTERED",
      "Initial admin email is already registered",
    );
  }

  if (domains.length > 0) {
    const existingDomains = await tx.organizationDomain.findMany({
      where: { domain: { in: domains } },
      select: { domain: true },
    });
    if (existingDomains.length > 0) {
      throw new ConflictError(
        "DOMAIN_ALREADY_CLAIMED",
        "One or more domains are already claimed by another organization",
        { domains: existingDomains.map((d) => d.domain) },
      );
    }
  }

  const org = await tx.organization.create({
    data: {
      name: input.name,
      slug: input.slug,
      maxEmployees: input.maxEmployees,
      canUploadCourses: input.canUploadCourses,
      domains: {
        create: domains.map((domain) => ({ domain })),
      },
    },
    include: { domains: true },
  });

  // Initial CLIENT_ADMIN invitation does NOT consume an employee seat
  const invitation = await tx.invitation.create({
    data: {
      organizationId: org.id,
      email: adminEmail,
      role: "CLIENT_ADMIN",
      tokenHash,
      status: "PENDING",
      invitedById: actor.userId,
      expiresAt: new Date(Date.now() + INVITE_TTL_MS),
    },
  });

  await writeOutboxEvent(tx, {
    organizationId: org.id,
    eventType: "SEND_INVITE_EMAIL",
    payload: {
      invitationId: invitation.id,
      recipientEmail: adminEmail,
      role: "CLIENT_ADMIN",
      organizationName: org.name,
      encryptedToken: encryptSensitiveText(rawInviteToken),
    },
  });

  await tx.auditLog.create({
    data: {
      organizationId: org.id,
      actorId: actor.userId,
      action: "ORGANIZATION_CREATED",
      targetType: "Organization",
      targetId: org.id,
      metadata: {
        maxEmployees: org.maxEmployees,
        canUploadCourses: org.canUploadCourses,
        initialAdminEmail: adminEmail,
      },
    },
  });

  const seatStats = await getOrgSeatStats(tx, org.id, org.maxEmployees);

  return {
    id: org.id,
    name: org.name,
    slug: org.slug,
    status: org.status,
    maxEmployees: org.maxEmployees,
    canUploadCourses: org.canUploadCourses,
    domains: org.domains.map((d) => d.domain),
    seatStats,
    createdAt: org.createdAt.toISOString(),
  };
}

export async function listOrganizations(query: {
  cursor?: string;
  limit: number;
}) {
  return withSuperAdminBypassTx(async (tx) => {
    const orgs = await tx.organization.findMany({
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      include: { domains: true },
    });

    const hasMore = orgs.length > query.limit;
    const items = hasMore ? orgs.slice(0, query.limit) : orgs;
    const nextCursor = hasMore ? items[items.length - 1]?.id ?? null : null;

    const data = await Promise.all(
      items.map(async (org) => ({
        id: org.id,
        name: org.name,
        slug: org.slug,
        status: org.status,
        maxEmployees: org.maxEmployees,
        canUploadCourses: org.canUploadCourses,
        domains: org.domains.map((d) => d.domain),
        seatStats: await getOrgSeatStats(tx, org.id, org.maxEmployees),
        createdAt: org.createdAt.toISOString(),
      })),
    );

    return { data, nextCursor };
  });
}

export async function getOrganization(
  actor: AuthenticatedActor,
  requestedOrgId?: string,
) {
  const targetOrgId = resolveTenantContext(actor, requestedOrgId);

  const runner =
    actor.role === "SUPER_ADMIN"
      ? withSuperAdminBypassTx
      : <T>(fn: Parameters<typeof withTenantTx<T>>[1]) =>
          withTenantTx(targetOrgId, fn);

  return runner(async (tx) => {
    const org = await tx.organization.findUnique({
      where: { id: targetOrgId },
      include: { domains: true },
    });
    if (!org) {
      throw new NotFoundError("ORG_NOT_FOUND", "Organization not found");
    }

    const seatStats = await getOrgSeatStats(tx, org.id, org.maxEmployees);

    return {
      id: org.id,
      name: org.name,
      slug: org.slug,
      status: org.status,
      maxEmployees: org.maxEmployees,
      canUploadCourses: org.canUploadCourses,
      domains: org.domains.map((d) => d.domain),
      seatStats,
      createdAt: org.createdAt.toISOString(),
    };
  });
}

export async function updateOrganization(
  actor: AuthenticatedActor,
  orgId: string,
  input: UpdateOrgInput,
) {
  const updated = await withSuperAdminBypassTx(async (tx) => {
    const rows = await tx.$queryRaw<
      Array<{ id: string; max_employees: number; status: string }>
    >`
      SELECT id, max_employees, status
      FROM "Organization"
      WHERE id = ${orgId}::uuid
      FOR UPDATE
    `;
    if (!rows[0]) {
      throw new NotFoundError("ORG_NOT_FOUND", "Organization not found");
    }

    const org = await tx.organization.update({
      where: { id: orgId },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.maxEmployees !== undefined
          ? { maxEmployees: input.maxEmployees }
          : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.canUploadCourses !== undefined
          ? { canUploadCourses: input.canUploadCourses }
          : {}),
      },
      include: { domains: true },
    });

    await tx.auditLog.create({
      data: {
        organizationId: org.id,
        actorId: actor.userId,
        action: "ORGANIZATION_UPDATED",
        targetType: "Organization",
        targetId: org.id,
        metadata: input,
      },
    });

    const seatStats = await getOrgSeatStats(tx, org.id, org.maxEmployees);

    return {
      id: org.id,
      name: org.name,
      slug: org.slug,
      status: org.status,
      maxEmployees: org.maxEmployees,
      canUploadCourses: org.canUploadCourses,
      domains: org.domains.map((d) => d.domain),
      seatStats,
      createdAt: org.createdAt.toISOString(),
    };
  });

  await invalidateOrgAuthz(orgId);
  return updated;
}
