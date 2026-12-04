"use server";

import { randomBytes } from "crypto";
import { requireSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { hashJarvisToken } from "@/features/jarvis/lib/auth";

const CASH_ROLES = ["ADMIN", "DIRECTOR", "RESIDENT"];

export type JarvisTokenView = {
  prefix: string;
  createdAtIso: string;
  lastUsedAtIso: string | null;
};

export type JarvisTokenActionResult =
  | { ok: true; view: JarvisTokenView | null; token?: string }
  | { ok: false; error: string };

function canManage(role: string) {
  return CASH_ROLES.includes(role);
}

export async function getJarvisTokenView(
  organizationId: string,
  userId: string,
): Promise<JarvisTokenView | null> {
  const row = await prisma.jarvisAccessToken.findFirst({
    where: { organizationId, userId, revokedAt: null },
    orderBy: { createdAt: "desc" },
  });
  if (!row) return null;
  return {
    prefix: row.tokenPrefix,
    createdAtIso: row.createdAt.toISOString(),
    lastUsedAtIso: row.lastUsedAt?.toISOString() ?? null,
  };
}

async function gate() {
  const session = await requireSession();
  if (!canManage(session.organizationRole)) {
    return { session, error: "Sin permiso para conectar Jarvis." } as const;
  }
  return { session, error: null } as const;
}

export async function createJarvisToken(): Promise<JarvisTokenActionResult> {
  try {
    const access = await gate();
    if (access.error) return { ok: false, error: access.error };

    const token = `sobra_${randomBytes(32).toString("base64url")}`;
    const now = new Date();
    await prisma.$transaction([
      prisma.jarvisAccessToken.updateMany({
        where: {
          organizationId: access.session.organizationId,
          userId: access.session.user.id,
          revokedAt: null,
        },
        data: { revokedAt: now },
      }),
      prisma.jarvisAccessToken.create({
        data: {
          organizationId: access.session.organizationId,
          userId: access.session.user.id,
          tokenHash: hashJarvisToken(token),
          tokenPrefix: token.slice(0, 14),
        },
      }),
    ]);

    const view = await getJarvisTokenView(
      access.session.organizationId,
      access.session.user.id,
    );
    return { ok: true, token, view };
  } catch (error) {
    console.error("createJarvisToken", error);
    return { ok: false, error: "No se pudo generar el token." };
  }
}

export async function revokeJarvisToken(): Promise<JarvisTokenActionResult> {
  try {
    const access = await gate();
    if (access.error) return { ok: false, error: access.error };
    await prisma.jarvisAccessToken.updateMany({
      where: {
        organizationId: access.session.organizationId,
        userId: access.session.user.id,
        revokedAt: null,
      },
      data: { revokedAt: new Date() },
    });
    return { ok: true, view: null };
  } catch (error) {
    console.error("revokeJarvisToken", error);
    return { ok: false, error: "No se pudo revocar el token." };
  }
}
