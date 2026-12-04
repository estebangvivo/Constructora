import type { OrganizationRole } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { ProjectCandidate } from "@/features/telegram/lib/match-projects";

export const TELEGRAM_PURCHASE_ROLES: OrganizationRole[] = [
  "ADMIN",
  "DIRECTOR",
  "RESIDENT",
];

export type AccessibleProject = ProjectCandidate & {
  organizationId: string;
};

export async function userCanUseTelegramPurchases(
  userId: string,
): Promise<boolean> {
  const count = await prisma.organizationMember.count({
    where: { userId, role: { in: TELEGRAM_PURCHASE_ROLES } },
  });
  return count > 0;
}

export async function listTelegramOrganizations(userId: string): Promise<
  Array<{ id: string; name: string }>
> {
  const memberships = await prisma.organizationMember.findMany({
    where: { userId, role: { in: TELEGRAM_PURCHASE_ROLES } },
    select: { organization: { select: { id: true, name: true } } },
    orderBy: { organization: { name: "asc" } },
  });
  return memberships.map((row) => row.organization);
}

export async function listTelegramProjects(
  userId: string,
): Promise<AccessibleProject[]> {
  const memberships = await prisma.organizationMember.findMany({
    where: { userId, role: { in: TELEGRAM_PURCHASE_ROLES } },
    select: { organizationId: true },
  });
  const organizationIds = memberships.map((row) => row.organizationId);
  if (organizationIds.length === 0) return [];

  const projects = await prisma.project.findMany({
    where: {
      organizationId: { in: organizationIds },
      deletedAt: null,
      status: { not: "CANCELLED" },
    },
    select: {
      id: true,
      name: true,
      code: true,
      organizationId: true,
      organization: { select: { name: true } },
    },
    orderBy: [{ name: "asc" }],
    take: 200,
  });

  return projects.map((project) => ({
    id: project.id,
    name: project.name,
    code: project.code,
    organizationId: project.organizationId,
    organizationName: project.organization.name,
  }));
}

export function formatProjectLines(
  projects: Array<Pick<ProjectCandidate, "name" | "code" | "organizationName">>,
  limit = 25,
): string {
  const shown = projects.slice(0, limit);
  const lines = shown.map(
    (project) =>
      `· ${project.name} (${project.code}) — ${project.organizationName}`,
  );
  if (projects.length > shown.length) {
    lines.push(`… y ${projects.length - shown.length} más.`);
  }
  return lines.join("\n");
}
