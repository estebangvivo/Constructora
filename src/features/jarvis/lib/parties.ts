import { prisma } from "@/lib/prisma";
import { fold, text } from "@/features/jarvis/lib/text";

type PartyKind = "client" | "supplier";

type PartyInput = {
  name?: unknown;
  taxId?: unknown;
  email?: unknown;
  phone?: unknown;
  address?: unknown;
  contactName?: unknown;
  notes?: unknown;
  isActive?: unknown;
};

type PartyPatch = {
  name?: string;
  taxId?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  contactName?: string | null;
  notes?: string | null;
  isActive?: boolean;
};

const partySelect = {
  id: true,
  name: true,
  taxId: true,
  email: true,
  phone: true,
  address: true,
  contactName: true,
} as const;

function clean(input: PartyInput) {
  return {
    name: text(input.name),
    taxId: text(input.taxId) || null,
    email: text(input.email) || null,
    phone: text(input.phone) || null,
    address: text(input.address) || null,
    contactName: text(input.contactName) || null,
    notes: text(input.notes) || null,
  };
}

export async function listJarvisParties(
  organizationId: string,
  kind: PartyKind,
  query: string | null,
) {
  const needle = query?.trim() ?? "";
  const where = {
    organizationId,
    isActive: true,
    ...(needle ? { name: { contains: needle, mode: "insensitive" as const } } : {}),
  };
  if (kind === "client") {
    return prisma.client.findMany({
      where,
      select: partySelect,
      orderBy: { name: "asc" },
      take: 40,
    });
  }
  return prisma.supplier.findMany({
    where,
    select: partySelect,
    orderBy: { name: "asc" },
    take: 40,
  });
}

export async function createJarvisParty(
  organizationId: string,
  kind: PartyKind,
  input: PartyInput,
) {
  const data = clean(input);
  if (!data.name) {
    return {
      ok: false as const,
      status: 400,
      error: `Para cargar un ${kind === "client" ? "cliente" : "proveedor"} necesito el nombre.`,
      missing: ["name"],
    };
  }
  const payload = { organizationId, ...data };
  const created =
    kind === "client"
      ? await prisma.client.create({ data: payload, select: { id: true, name: true } })
      : await prisma.supplier.create({ data: payload, select: { id: true, name: true } });
  return { ok: true as const, party: created };
}

export async function updateJarvisParty(
  organizationId: string,
  kind: PartyKind,
  id: string,
  input: PartyInput,
) {
  const existing =
    kind === "client"
      ? await prisma.client.findFirst({ where: { id, organizationId }, select: { id: true } })
      : await prisma.supplier.findFirst({ where: { id, organizationId }, select: { id: true } });
  if (!existing) {
    return {
      ok: false as const,
      status: 404,
      error: kind === "client" ? "Cliente no encontrado." : "Proveedor no encontrado.",
    };
  }

  const data: PartyPatch = {};
  if (typeof input.name === "string") {
    const name = input.name.trim();
    if (!name) {
      return {
        ok: false as const,
        status: 400,
        error: "El nombre no puede quedar vacío.",
        missing: ["name"],
      };
    }
    data.name = name;
  }
  if (typeof input.taxId === "string") data.taxId = input.taxId.trim() || null;
  if (typeof input.email === "string") data.email = input.email.trim() || null;
  if (typeof input.phone === "string") data.phone = input.phone.trim() || null;
  if (typeof input.address === "string") data.address = input.address.trim() || null;
  if (typeof input.contactName === "string") data.contactName = input.contactName.trim() || null;
  if (typeof input.notes === "string") data.notes = input.notes.trim() || null;
  if (typeof input.isActive === "boolean") data.isActive = input.isActive;
  if (Object.keys(data).length === 0) {
    return {
      ok: false as const,
      status: 400,
      error: "Indicá qué dato querés cambiar.",
    };
  }

  const updated =
    kind === "client"
      ? await prisma.client.update({ where: { id }, data, select: { id: true, name: true } })
      : await prisma.supplier.update({ where: { id }, data, select: { id: true, name: true } });
  return { ok: true as const, party: updated };
}

export async function resolveParty(
  organizationId: string,
  kind: PartyKind,
  query: string,
) {
  const rows =
    kind === "client"
      ? await prisma.client.findMany({
          where: { organizationId, isActive: true },
          select: { id: true, name: true },
          orderBy: { name: "asc" },
        })
      : await prisma.supplier.findMany({
          where: { organizationId, isActive: true },
          select: { id: true, name: true },
          orderBy: { name: "asc" },
        });
  const needle = fold(query);
  const exact = rows.filter((row) => fold(row.name) === needle);
  const matches =
    exact.length > 0
      ? exact
      : needle.length >= 3
        ? rows.filter((row) => fold(row.name).includes(needle))
        : [];
  if (matches.length === 1) return { ok: true as const, party: matches[0] };
  if (matches.length > 1) {
    return {
      ok: false as const,
      status: 409,
      error: `Hay más de un ${kind === "client" ? "cliente" : "proveedor"} con ese nombre.`,
      parties: matches,
    };
  }
  return {
    ok: false as const,
    status: 404,
    error: `No encontré ese ${kind === "client" ? "cliente" : "proveedor"}.`,
  };
}
