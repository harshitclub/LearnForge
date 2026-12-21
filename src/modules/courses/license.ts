// Historical reports deliberately retain expired grants and their enrollments.
export function activeLicense(organizationId?: string) {
  return {
    organizationId,
    OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
  };
}
