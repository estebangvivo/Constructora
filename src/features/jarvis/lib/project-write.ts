import type { OrganizationRole, ProjectStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { resolveParty } from "@/features/jarvis/lib/parties";
import { resolveJarvisProject } from "@/features/jarvis/lib/projects";
import { text } from "@/features/jarvis/lib/text";
import type { JarvisActor } from "@/features/jarvis/lib/auth";

const STATUSES: ProjectStatus[] = [
  "DRAFT",
  "ACTIVE",
  "ON_HOLD",
  "COMPLETED",
  "CANCELLED",
];

function canCreateProject(role: string) {
  return role === "ADMIN" || role === "DIRECTOR";
}

async function resolveClient(organizationId: string, client: string) {
  if (!client) return { ok: true as const, clientId: null as string | null };
  const resolved = await resolveParty(organizationId, "client", client);
  if (!resolved.ok) return resolved;
  return { ok: true as const, clientId: resolved.party.id };
}

export async function createJarvisProject(
  actor: JarvisActor,
  input: {
    code?: unknown;
    name?: unknown;
    city?: unknown;
    address?: unknown;
    description?: unknown;
    client?: unknown;
    clientId?: unknown;
  },
) {
  if (!canCreateProject(actor.role)) {
    return {
      ok: false as const,
      status: 403,
      error: "Solo Admin o Dirección pueden crear obras.",
    };
  }

  const code = text(input.code).toUpperCase();
  const name = text(input.name);
  const missing = [
    ...(!code ? ["code"] : []),
    ...(!name ? ["name"] : []),
  ];
  if (missing.length > 0) {
    return {
      ok: false as const,
      status: 400,
      error: "Para crear la obra necesito el código y el nombre.",
      missing,
      optional: ["city", "address", "description", "client"],
    };
  }

  const taken = await prisma.project.findUnique({
    where: {
      organizationId_code: { organizationId: actor.organizationId, code },
    },
    select: { id: true },
  });
  if (taken) {
    return {
      ok: false as const,
      status: 409,
      error: `Ya existe una obra con código ${code}.`,
    };
  }

  const clientQuery = text(input.client);
  const clientIdRaw = text(input.clientId);
  let clientId: string | null = null;
  if (clientIdRaw) {
    const client = await prisma.client.findFirst({
      where: { id: clientIdRaw, organizationId: actor.organizationId, isActive: true },
      select: { id: true },
    });
    if (!client) return { ok: false as const, status: 404, error: "Cliente no válido." };
    clientId = client.id;
  } else if (clientQuery) {
    const resolved = await resolveClient(actor.organizationId, clientQuery);
    if (!resolved.ok) return resolved;
    clientId = resolved.clientId;
  }

  const org = await prisma.organization.findUnique({
    where: { id: actor.organizationId },
    select: { currency: true },
  });

  const project = await prisma.project.create({
    data: {
      organizationId: actor.organizationId,
      createdById: actor.userId,
      clientId,
      code,
      name,
      city: text(input.city) || null,
      address: text(input.address) || null,
      description: text(input.description) || null,
      status: "ACTIVE",
      currency: org?.currency ?? "ARS",
      members: {
        create: {
          userId: actor.userId,
          role: actor.role as OrganizationRole,
        },
      },
    },
    select: { id: true, code: true, name: true, status: true },
  });

  return { ok: true as const, project };
}

export async function updateJarvisProject(
  actor: JarvisActor,
  input: {
    project?: unknown;
    projectId?: unknown;
    code?: unknown;
    name?: unknown;
    city?: unknown;
    address?: unknown;
    description?: unknown;
    client?: unknown;
    clientId?: unknown;
    status?: unknown;
  },
) {
  if (!canCreateProject(actor.role)) {
    return {
      ok: false as const,
      status: 403,
      error: "Solo Admin o Dirección pueden editar obras.",
    };
  }

  const resolved = await resolveJarvisProject(actor.organizationId, {
    projectId: text(input.projectId),
    project: text(input.project),
  });
  if (!resolved) {
    return {
      ok: false as const,
      status: 400,
      error: "Indicá qué obra querés editar.",
      missing: ["project"],
    };
  }
  if (!resolved.ok) return resolved;

  const data: {
    code?: string;
    name?: string;
    city?: string | null;
    address?: string | null;
    description?: string | null;
    clientId?: string | null;
    status?: ProjectStatus;
  } = {};

  if (typeof input.code === "string") {
    const code = input.code.trim().toUpperCase();
    if (!code) return { ok: false as const, status: 400, error: "El código no puede quedar vacío." };
    data.code = code;
  }
  if (typeof input.name === "string") {
    const name = input.name.trim();
    if (!name) return { ok: false as const, status: 400, error: "El nombre no puede quedar vacío." };
    data.name = name;
  }
  if (typeof input.city === "string") data.city = input.city.trim() || null;
  if (typeof input.address === "string") data.address = input.address.trim() || null;
  if (typeof input.description === "string") {
    data.description = input.description.trim() || null;
  }
  if (typeof input.status === "string") {
    const status = input.status.trim().toUpperCase() as ProjectStatus;
    if (!STATUSES.includes(status)) {
      return { ok: false as const, status: 400, error: "Estado de obra inválido." };
    }
    data.status = status;
  }
  if (typeof input.clientId === "string" && input.clientId.trim()) {
    const client = await prisma.client.findFirst({
      where: {
        id: input.clientId.trim(),
        organizationId: actor.organizationId,
        isActive: true,
      },
      select: { id: true },
    });
    if (!client) return { ok: false as const, status: 404, error: "Cliente no válido." };
    data.clientId = client.id;
  } else if (typeof input.client === "string") {
    const query = input.client.trim();
    if (!query) data.clientId = null;
    else {
      const client = await resolveClient(actor.organizationId, query);
      if (!client.ok) return client;
      data.clientId = client.clientId;
    }
  }

  if (Object.keys(data).length === 0) {
    return {
      ok: false as const,
      status: 400,
      error: "Indicá qué dato de la obra querés cambiar.",
      optional: ["name", "code", "city", "address", "description", "client", "status"],
    };
  }

  try {
    const project = await prisma.project.update({
      where: { id: resolved.project.id },
      data,
      select: { id: true, code: true, name: true, status: true },
    });
    return { ok: true as const, project };
  } catch {
    return {
      ok: false as const,
      status: 409,
      error: "Ya existe otra obra con ese código.",
    };
  }
}
