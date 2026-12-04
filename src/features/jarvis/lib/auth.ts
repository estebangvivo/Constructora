import { createHash } from "crypto";
import { prisma } from "@/lib/prisma";
import { isPlatformSuperadminEmail } from "@/features/auth/lib/platform-admin";

const CASH_ROLES = ["ADMIN", "DIRECTOR", "RESIDENT"] as const;

export type JarvisActor = {
  tokenId: string;
  organizationId: string;
  userId: string;
  name: string;
  role: string;
};

export function hashJarvisToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export type JarvisAuthFailure = { ok: false; error: string };
export type JarvisAuthSuccess = { ok: true; actor: JarvisActor };
export type JarvisAuthResult = JarvisAuthSuccess | JarvisAuthFailure;

export function readBearer(request: Request) {
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return "";
  return header.slice(7).trim();
}

export async function authenticateJarvis(
  request: Request,
): Promise<JarvisAuthResult> {
  const token = readBearer(request);
  if (token.length < 20) {
    return { ok: false, error: "Falta el token." };
  }

  const row = await prisma.jarvisAccessToken.findUnique({
    where: { tokenHash: hashJarvisToken(token) },
    include: {
      user: {
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          isActive: true,
        },
      },
    },
  });
  if (!row) return { ok: false, error: "Token desconocido." };
  if (row.revokedAt) return { ok: false, error: "El token fue revocado." };
  if (!row.user.isActive) return { ok: false, error: "El usuario está inactivo." };

  const member = await prisma.organizationMember.findUnique({
    where: {
      organizationId_userId: {
        organizationId: row.organizationId,
        userId: row.userId,
      },
    },
    select: { role: true },
  });

  // El superadmin de plataforma entra a cualquier empresa sin fila de membresía.
  // La pantalla le deja generar el token; la API tiene que aceptarlo igual.
  let role = member?.role ?? null;
  if (!role && isPlatformSuperadminEmail(row.user.email)) {
    const org = await prisma.organization.findUnique({
      where: { id: row.organizationId },
      select: { id: true },
    });
    if (org) role = "ADMIN";
  }
  if (!role || !CASH_ROLES.includes(role as (typeof CASH_ROLES)[number])) {
    return {
      ok: false,
      error: "Ese usuario no puede usar Jarvis en esta empresa.",
    };
  }

  await prisma.jarvisAccessToken.update({
    where: { id: row.id },
    data: { lastUsedAt: new Date() },
  });

  const name =
    [row.user.firstName, row.user.lastName].filter(Boolean).join(" ").trim() ||
    row.user.email;

  return {
    ok: true,
    actor: {
      tokenId: row.id,
      organizationId: row.organizationId,
      userId: row.userId,
      name,
      role,
    },
  };
}
