import { prisma } from "@/lib/prisma";
import { normalizeCurrency } from "@/config/currencies";
import { toNumber } from "@/features/treasury/lib/cash-helpers";
import {
  recordDailyCashMovement,
  type DailyCashKind,
} from "@/features/treasury/lib/record-daily-cash-movement";
import type { JarvisActor } from "@/features/jarvis/lib/auth";

export function todayArgentina(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Argentina/Buenos_Aires",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function dateOnly(value: Date) {
  return value.toISOString().slice(0, 10);
}

export async function readOpenCash(actor: JarvisActor, currencyInput?: string | null) {
  const currency = normalizeCurrency(currencyInput ?? "ARS");
  const register = await prisma.cashRegister.findUnique({
    where: {
      organizationId_type_currency: {
        organizationId: actor.organizationId,
        type: "DAILY",
        currency,
      },
    },
  });
  const openSession = register
    ? await prisma.cashSession.findFirst({
        where: {
          organizationId: actor.organizationId,
          registerId: register.id,
          status: "OPEN",
        },
        orderBy: { openedAt: "desc" },
      })
    : null;
  const businessDate = openSession ? dateOnly(openSession.businessDate) : null;
  const balance = register ? toNumber(register.balance) : 0;

  return {
    ok: true as const,
    currency,
    open: Boolean(openSession),
    isToday: businessDate === todayArgentina(),
    balance,
    actor: { id: actor.userId, name: actor.name },
    session: openSession
      ? {
          id: openSession.id,
          number: openSession.number,
          businessDate,
          openedAt: openSession.openedAt.toISOString(),
          currency: openSession.currency,
          balance,
        }
      : null,
  };
}

export function parseCashDirection(value: unknown): DailyCashKind | null {
  if (typeof value !== "string") return null;
  const folded = value.trim().toUpperCase();
  if (folded === "INCOME" || folded === "INGRESO") return "INCOME";
  if (folded === "EXPENSE" || folded === "EGRESO") return "EXPENSE";
  return null;
}

export function readIdempotencyKey(request: Request) {
  const raw = request.headers.get("idempotency-key")?.trim() ?? "";
  if (!raw) return null;
  if (!/^[A-Za-z0-9._:-]{8,80}$/.test(raw)) return "invalid" as const;
  return raw;
}

export async function postJarvisCashMovement(input: {
  actor: JarvisActor;
  direction: DailyCashKind;
  amount: number;
  description: string;
  currency?: string | null;
  idempotencyKey?: string | null;
}) {
  const currency = normalizeCurrency(input.currency ?? "ARS");
  const snapshot = await readOpenCash(input.actor, currency);
  if (!snapshot.session) {
    return {
      ok: false as const,
      status: 409,
      error: `No hay una caja ${currency} abierta.`,
    };
  }

  const recorded = await recordDailyCashMovement({
    organizationId: input.actor.organizationId,
    userId: input.actor.userId,
    sessionId: snapshot.session.id,
    kind: input.direction,
    amount: input.amount,
    description: input.description,
    idempotencyKey: input.idempotencyKey,
  });
  if (!recorded.ok) {
    const status = recorded.error === "La caja no está abierta." ? 409 : 400;
    return { ok: false as const, status, error: recorded.error };
  }

  return {
    ok: true as const,
    replayed: recorded.replayed,
    movement: {
      id: recorded.movementId,
      type: recorded.type,
      amount: recorded.signed,
      balanceAfter: recorded.balanceAfter,
      description: recorded.description,
      currency: recorded.currency,
      sessionId: recorded.sessionId,
      sessionNumber: recorded.sessionNumber,
      createdBy: { id: input.actor.userId, name: input.actor.name },
    },
  };
}
