import type { ProjectStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { PROJECT_STATUS_LABEL } from "@/features/projects/lib/status";

const OPEN_STATUSES: ProjectStatus[] = ["DRAFT", "ACTIVE", "ON_HOLD"];
const CLOSED_STATUSES: ProjectStatus[] = ["COMPLETED", "CANCELLED"];

const STATUS_RANK: Record<string, number> = {
  ACTIVE: 0,
  ON_HOLD: 1,
  DRAFT: 2,
  COMPLETED: 3,
  CANCELLED: 4,
};

export type JarvisProjectScope = "open" | "closed" | "all";

export type JarvisProject = {
  id: string;
  code: string;
  name: string;
  status: ProjectStatus;
  statusLabel: string;
  city: string | null;
  address: string | null;
  clientName: string | null;
  progressPct: number;
};

export type OpenProject = {
  id: string;
  code: string;
  name: string;
  status: "DRAFT" | "ACTIVE" | "ON_HOLD";
  city: string | null;
};

export function parseProjectScope(
  value: string | null,
): JarvisProjectScope | "invalid" {
  const folded = (value ?? "").trim().toLowerCase();
  if (!folded || folded === "open" || folded === "abiertas") return "open";
  if (folded === "closed" || folded === "cerradas") return "closed";
  if (folded === "all" || folded === "todas") return "all";
  return "invalid";
}

function averageProgress(
  tasks: { progressPct: { toNumber(): number } | number }[],
) {
  if (tasks.length === 0) return 0;
  const sum = tasks.reduce((acc, task) => {
    const value =
      typeof task.progressPct === "number"
        ? task.progressPct
        : task.progressPct.toNumber();
    return acc + value;
  }, 0);
  return Math.round(sum / tasks.length);
}

export async function listJarvisProjects(
  organizationId: string,
  scope: JarvisProjectScope = "open",
): Promise<JarvisProject[]> {
  const statuses =
    scope === "closed"
      ? CLOSED_STATUSES
      : scope === "all"
        ? [...OPEN_STATUSES, ...CLOSED_STATUSES]
        : OPEN_STATUSES;

  const rows = await prisma.project.findMany({
    where: {
      organizationId,
      deletedAt: null,
      status: { in: statuses },
    },
    select: {
      id: true,
      code: true,
      name: true,
      status: true,
      city: true,
      address: true,
      client: { select: { name: true } },
      tasks: { select: { progressPct: true } },
    },
  });

  return rows
    .map((row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      status: row.status,
      statusLabel: PROJECT_STATUS_LABEL[row.status],
      city: row.city,
      address: row.address,
      clientName: row.client?.name ?? null,
      progressPct: averageProgress(row.tasks),
    }))
    .sort((a, b) => {
      const byStatus = (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9);
      if (byStatus !== 0) return byStatus;
      return a.name.localeCompare(b.name, "es");
    });
}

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
  const rows = await listJarvisProjects(organizationId, "open");
  return rows.map((row) => ({
    id: row.id,
    code: row.code,
    name: row.name,
    status: row.status as OpenProject["status"],
    city: row.city,
  }));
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

export type ResolvedJarvisProject =
  | { ok: true; project: JarvisProject }
  | {
      ok: false;
      status: number;
      error: string;
      projects?: JarvisProject[];
    };

/** Cualquier obra de la organización, abierta o cerrada. */
export async function resolveJarvisProject(
  organizationId: string,
  input: { projectId?: string | null; project?: string | null },
): Promise<ResolvedJarvisProject | null> {
  const projectId = input.projectId?.trim() ?? "";
  const query = input.project?.trim() ?? "";
  if (!projectId && !query) return null;

  const all = await listJarvisProjects(organizationId, "all");

  if (projectId) {
    const found = all.find((project) => project.id === projectId);
    if (!found) return { ok: false, status: 404, error: "No encontré esa obra." };
    return { ok: true, project: found };
  }

  const needle = fold(query);
  if (needle.length < 2) {
    return {
      ok: false,
      status: 400,
      error: "Indicá el código o el nombre de la obra.",
    };
  }

  const byCode = all.filter((project) => fold(project.code) === needle);
  const exact =
    byCode.length > 0
      ? byCode
      : all.filter((project) => fold(project.name) === needle);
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
    const partial = all.filter(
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
    error: "No encontré una obra con ese dato.",
  };
}
