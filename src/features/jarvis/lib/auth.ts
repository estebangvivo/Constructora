import { createHash } from "crypto";
import { prisma } from "@/lib/prisma";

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

export function readBearer(request: Request) {
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return "";
  return header.slice(7).trim();
}

export async function authenticateJarvis(
  request: Request,
): Promise<JarvisActor | null> {
  const token = readBearer(request);
  if (token.length < 20) return null;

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
  if (!row || row.revokedAt || !row.user.isActive) return null;

  const member = await prisma.organizationMember.findUnique({
    where: {
      organizationId_userId: {
        organizationId: row.organizationId,
        userId: row.userId,
      },
    },
    select: { role: true },
  });
  if (!member || !CASH_ROLES.includes(member.role as (typeof CASH_ROLES)[number])) {
    return null;
  }

  await prisma.jarvisAccessToken.update({
    where: { id: row.id },
    data: { lastUsedAt: new Date() },
  });

  const name =
    [row.user.firstName, row.user.lastName].filter(Boolean).join(" ").trim() ||
    row.user.email;

  return {
    tokenId: row.id,
    organizationId: row.organizationId,
    userId: row.userId,
    name,
    role: member.role,
  };
}
