export const brandingFields = {
  name: true,
  displayName: true,
  logoInitials: true,
} as const;
export function brandOf(org: {
  name: string;
  displayName: string | null;
  logoInitials: string | null;
}) {
  return { name: org.displayName ?? org.name, logo: org.logoInitials };
}
