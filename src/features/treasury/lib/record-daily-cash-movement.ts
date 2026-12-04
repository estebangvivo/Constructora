import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { toNumber } from "@/features/treasury/lib/cash-helpers";
import { round2 } from "@/features/treasury/lib/cash-labels";

export type DailyCashKind = "INCOME" | "EXPENSE" | "ADJUSTMENT";

export type RecordedCashMovement = {
  movementId: string;
  sessionId: string;
  sessionNumber: string;
  currency: string;
  type: DailyCashKind;
  signed: number;
  balanceAfter: number;
  description: string;
  replayed: boolean;
};

export type RecordCashResult =
  | ({ ok: true } & RecordedCashMovement)
  | { ok: false; error: string };

function isUniqueConflict(error: unknown) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"
  );
}

function signedAmount(kind: DailyCashKind, amount: number): number | null {
  if (kind === "ADJUSTMENT") {
    const signed = round2(Number(amount) || 0);
    return signed === 0 ? null : signed;
  }
  const abs = round2(Math.abs(Number(amount) || 0));
  if (abs <= 0) return null;
  return kind === "EXPENSE" ? -abs : abs;
}

export async function recordDailyCashMovement(input: {
  organizationId: string;
  userId: string;
  sessionId: string;
  kind: DailyCashKind;
  amount: number;
  description: string;
  idempotencyKey?: string | null;
}): Promise<RecordCashResult> {
  const description = input.description.trim().slice(0, 240);
  if (!description) return { ok: false, error: "La descripción es obligatoria." };

  const signed = signedAmount(input.kind, input.amount);
  if (signed == null) {
    return {
      ok: false,
      error:
        input.kind === "ADJUSTMENT"
          ? "El ajuste no puede ser 0."
          : "El monto debe ser mayor a 0.",
    };
  }
  if (Math.abs(signed) > 999_999_999.99) {
    return { ok: false, error: "El monto es demasiado grande." };
  }

  const cashSession = await prisma.cashSession.findFirst({
    where: {
      id: input.sessionId,
      organizationId: input.organizationId,
    },
  });
  if (!cashSession) return { ok: false, error: "Sesión no encontrada." };
  if (cashSession.status !== "OPEN") {
    return { ok: false, error: "La caja no está abierta." };
  }

  const key = input.idempotencyKey?.trim() || null;

  try {
    return await prisma.$transaction(async (tx) => {
      if (key) {
        const prior = await tx.jarvisCashIdempotency.findUnique({
          where: {
            organizationId_key: {
              organizationId: input.organizationId,
              key,
            },
          },
        });
        if (prior) {
          const movement = await tx.cashMovement.findFirst({
            where: {
              id: prior.movementId,
              organizationId: input.organizationId,
            },
          });
          if (
            movement &&
            (movement.type === "INCOME" ||
              movement.type === "EXPENSE" ||
              movement.type === "ADJUSTMENT")
          ) {
            return {
              ok: true as const,
              movementId: movement.id,
              sessionId: cashSession.id,
              sessionNumber: cashSession.number,
              currency: cashSession.currency,
              type: movement.type,
              signed: toNumber(movement.amount),
              balanceAfter: movement.balanceAfter
                ? toNumber(movement.balanceAfter)
                : toNumber(movement.amount),
              description: movement.description,
              replayed: true,
            };
          }
        }
      }

      const register = await tx.cashRegister.findUniqueOrThrow({
        where: { id: cashSession.registerId },
      });
      const balanceAfter = round2(toNumber(register.balance) + signed);
      const movement = await tx.cashMovement.create({
        data: {
          organizationId: input.organizationId,
          registerId: cashSession.registerId,
          sessionId: cashSession.id,
          type: input.kind,
          amount: signed,
          balanceAfter,
          description,
          createdById: input.userId,
        },
      });
      await tx.cashRegister.update({
        where: { id: cashSession.registerId },
        data: { balance: balanceAfter },
      });
      if (key) {
        await tx.jarvisCashIdempotency.create({
          data: {
            organizationId: input.organizationId,
            key,
            movementId: movement.id,
          },
        });
      }
      return {
        ok: true as const,
        movementId: movement.id,
        sessionId: cashSession.id,
        sessionNumber: cashSession.number,
        currency: cashSession.currency,
        type: input.kind,
        signed,
        balanceAfter,
        description,
        replayed: false,
      };
    });
  } catch (error) {
    if (key && isUniqueConflict(error)) {
      const prior = await prisma.jarvisCashIdempotency.findUnique({
        where: {
          organizationId_key: {
            organizationId: input.organizationId,
            key,
          },
        },
      });
      if (prior) {
        const movement = await prisma.cashMovement.findFirst({
          where: { id: prior.movementId, organizationId: input.organizationId },
        });
        if (
          movement &&
          (movement.type === "INCOME" ||
            movement.type === "EXPENSE" ||
            movement.type === "ADJUSTMENT")
        ) {
          return {
            ok: true,
            movementId: movement.id,
            sessionId: cashSession.id,
            sessionNumber: cashSession.number,
            currency: cashSession.currency,
            type: movement.type,
            signed: toNumber(movement.amount),
            balanceAfter: movement.balanceAfter
              ? toNumber(movement.balanceAfter)
              : toNumber(movement.amount),
            description: movement.description,
            replayed: true,
          };
        }
      }
    }
    throw error;
  }
}
