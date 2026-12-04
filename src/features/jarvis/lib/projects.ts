import type { ProjectStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";

const OPEN_STATUSES: ProjectStatus[] = ["DRAFT", "ACTIVE", "ON_HOLD"];

const STATUS_RANK: Record<string, number> = {
  ACTIVE: 0,
  ON_HOLD: 1,
  DRAFT: 2,
};

export type OpenProject = {
  id: string;
  code: string;
  name: string;
  status: "DRAFT" | "ACTIVE" | "ON_HOLD";
  city: string | null;
};

function fold(value: string) {
  return value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export async function listOpenProjects(
  organizationId: string,
): Promise<OpenProject[]> {
  const rows = await prisma.project.findMany({
    where: {
      organizationId,
      deletedAt: null,
      status: { in: OPEN_STATUSES },
    },
    select: { id: true, code: true, name: true, status: true, city: true },
  });

  return rows
    .map((row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      status: row.status as OpenProject["status"],
      city: row.city,
    }))
    .sort((a, b) => {
      const byStatus = (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9);
      if (byStatus !== 0) return byStatus;
      return a.name.localeCompare(b.name, "es");
    });
}

export type ResolvedProject =
  | { ok: true; project: OpenProject }
  | {
      ok: false;
      status: number;
      error: string;
      projects?: OpenProject[];
    };

export async function resolveOpenProject(
  organizationId: string,
  input: { projectId?: string | null; project?: string | null },
): Promise<ResolvedProject | null> {
  const projectId = input.projectId?.trim() ?? "";
  const query = input.project?.trim() ?? "";
  if (!projectId && !query) return null;

  if (projectId) {
    const row = await prisma.project.findFirst({
      where: { id: projectId, organizationId },
      select: {
        id: true,
        code: true,
        name: true,
        status: true,
        city: true,
        deletedAt: true,
      },
    });
    if (!row || row.deletedAt) {
      return { ok: false, status: 404, error: "No encontré esa obra." };
    }
    if (!OPEN_STATUSES.includes(row.status)) {
      return { ok: false, status: 409, error: "Esa obra no está abierta." };
    }
    return {
      ok: true,
      project: {
        id: row.id,
        code: row.code,
        name: row.name,
        status: row.status as OpenProject["status"],
        city: row.city,
      },
    };
  }

  const open = await listOpenProjects(organizationId);
  const needle = fold(query);
  if (needle.length < 2) {
    return {
      ok: false,
      status: 400,
      error: "Indicá el código o el nombre de la obra.",
    };
  }

  const byCode = open.filter((project) => fold(project.code) === needle);
  const exact = byCode.length > 0 ? byCode : open.filter((project) => fold(project.name) === needle);
  if (exact.length === 1) return { ok: true, project: exact[0] };
  if (exact.length > 1) {
    return {
      ok: false,
      status: 409,
      error: "Hay más de una obra con ese nombre.",
      projects: exact,
    };
  }

  if (needle.length >= 3) {
    const partial = open.filter(
      (project) =>
        fold(project.name).includes(needle) || fold(project.code).includes(needle),
    );
    if (partial.length === 1) return { ok: true, project: partial[0] };
    if (partial.length > 1) {
      return {
        ok: false,
        status: 409,
        error: "Hay más de una obra que coincide.",
        projects: partial,
      };
    }
  }

  return {
    ok: false,
    status: 404,
    error: "No encontré una obra abierta con ese dato.",
  };
}
