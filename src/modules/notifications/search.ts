import {activeLicense} from "../courses/license.js";
import {
  withSuperAdminBypassTx,
  withTenantTx,
  type TxClient,
} from "../../infra/prisma.js";
import type { AuthenticatedActor } from "../../shared/plugins/tenant.js";

export function search(
  { role, organizationId, userId }: AuthenticatedActor,
  q: string,
) {
  const platform = role === "SUPER_ADMIN",
    learner = role === "EMPLOYEE";
  const match = {
    contains: q.replace(/[\\_%]/g, "\\$&"),
    mode: "insensitive" as const,
  };
  const find = async (tx: TxClient) => {
    const courses = await tx.course.findMany({
      take: 8,
      orderBy: { title: "asc" },
      select: { id: true, title: true },
      where: {
        title: match,
        ...(platform
          ? {}
          : {
              accesses: { some: activeLicense(organizationId) },
              versions: {
                some: {
                  status: "PUBLISHED",
                  ...(learner
                    ? {
                        enrollments: {
                          some: {
                            organizationId,
                            userId,
                            status: { in: ["ACTIVE", "COMPLETED"] },
                          },
                        },
                      }
                    : {}),
                },
              },
            }),
      },
    });
    const people = learner
      ? []
      : await tx.user.findMany({
          take: 8,
          orderBy: { fullName: "asc" },
          where: {
            ...(platform ? {} : { organizationId }),
            role: "EMPLOYEE",
            OR: [{ fullName: match }, { email: match }],
          },
          select: {
            id: true,
            organizationId: true,
            fullName: true,
            email: true,
          },
        });
    const orgs = platform
      ? await tx.organization.findMany({
          where: { name: match },
          take: 8,
          orderBy: { name: "asc" },
          select: { id: true, name: true },
        })
      : [];
    const base = platform
      ? "/platform"
      : learner
        ? "/learn"
        : "/admin/" + organizationId;
    return {
      items: [
        ...courses.map((c) => ({
          label: c.title,
          kind: "Course",
          href: base + "/courses/" + c.id,
        })),
        ...people.map((p) => ({
          label: p.fullName + " · " + p.email,
          kind: "Employee",
          href: "/admin/" + p.organizationId + "/people/" + p.id,
        })),
        ...orgs.map((o) => ({
          label: o.name,
          kind: "Organization",
          href: "/platform/organizations/" + o.id,
        })),
      ],
    };
  };
  return platform
    ? withSuperAdminBypassTx(find)
    : withTenantTx(organizationId, find);
}
