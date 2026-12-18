import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { normalizeCurrency } from "@/config/currencies";
import { toNumber } from "@/features/treasury/lib/cash-helpers";
import { round2 } from "@/features/treasury/lib/cash-labels";
import { NoOpenCashError, postCashMovementFromTreasuryDoc } from "@/features/treasury/lib/cash-from-treasury";
import { postBankMovementsFromTreasuryDoc } from "@/features/treasury/lib/bank-from-treasury";
import {
  deliverChecksFromPostedPaymentOrder,
  ingestChecksFromPostedReceipt,
} from "@/features/treasury/lib/check-portfolio";
import {
  applyPaymentOrderInvoiceBalances,
  applyReceiptCertificationBalances,
} from "@/features/treasury/lib/document-applications";
import { nextTreasuryNumber, syncBudgetItemsFromTreasury } from "@/features/treasury/lib/helpers";
import {
  recordDailyCashMovement,
  type DailyCashKind,
} from "@/features/treasury/lib/record-daily-cash-movement";
import type { JarvisActor } from "@/features/jarvis/lib/auth";
import {
  resolveOpenProject,
  type OpenProject,
} from "@/features/jarvis/lib/projects";
import {
  resolveBudgetItem,
  resolveReceiptBudgetItem,
} from "@/features/jarvis/lib/budget-items";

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

export type JarvisProjectRef = {
  id: string;
  code: string;
  name: string;
};

export type JarvisTreasuryDocRef = {
  id: string;
  number: string;
  budgetItemAssigned: boolean;
};

function isUniqueConflict(error: unknown) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"
  );
}

function todayArgentinaDate() {
  return new Date(`${todayArgentina()}T12:00:00.000Z`);
}

async function loadLinkedDocument(movementId: string, organizationId: string) {
  const movement = await prisma.cashMovement.findFirst({
    where: { id: movementId, organizationId },
    select: { paymentOrderId: true, receiptId: true },
  });
  if (!movement) {
    return { project: null, paymentOrder: null, receipt: null };
  }
  if (movement.paymentOrderId) {
    const order = await prisma.paymentOrder.findFirst({
      where: { id: movement.paymentOrderId, organizationId },
      select: {
        id: true,
        number: true,
        lines: {
          take: 1,
          select: {
            budgetItemId: true,
            budgetItem: { select: { id: true, code: true, description: true } },
            project: { select: { id: true, code: true, name: true } },
          },
        },
      },
    });
    const line = order?.lines[0];
    return {
      project: line?.project ?? null,
      paymentOrder: order
        ? {
            id: order.id,
            number: order.number,
            budgetItemAssigned: Boolean(line?.budgetItemId),
            budgetItem: line?.budgetItem ?? null,
          }
        : null,
      receipt: null,
    };
  }

  if (movement.receiptId) {
    const receipt = await prisma.receipt.findFirst({
      where: { id: movement.receiptId, organizationId },
      select: {
        id: true,
        number: true,
        lines: {
          take: 1,
          select: {
            budgetItemId: true,
            budgetItem: { select: { id: true, code: true, description: true } },
            project: { select: { id: true, code: true, name: true } },
          },
        },
      },
    });
    const line = receipt?.lines[0];
    return {
      project: line?.project ?? null,
      paymentOrder: null,
      receipt: receipt
        ? {
            id: receipt.id,
            number: receipt.number,
            budgetItemAssigned: Boolean(line?.budgetItemId),
            budgetItem: line?.budgetItem ?? null,
          }
        : null,
    };
  }

  return { project: null, paymentOrder: null, receipt: null };
}

async function postExpenseOnProject(input: {
  actor: JarvisActor;
  project: OpenProject;
  amount: number;
  description: string;
  currency: string;
  idempotencyKey?: string | null;
  budgetItemId?: string | null;
  budgetItem?: string | null;
}) {
  const description = input.description.trim().slice(0, 240);
  if (!description) {
    return { ok: false as const, status: 400, error: "La descripción es obligatoria." };
  }
  const abs = round2(Math.abs(Number(input.amount) || 0));
  if (abs <= 0) {
    return { ok: false as const, status: 400, error: "El monto debe ser mayor a 0." };
  }
  if (abs > 999_999_999.99) {
    return { ok: false as const, status: 400, error: "El monto es demasiado grande." };
  }

  const key = input.idempotencyKey?.trim() || null;
  const budgetItem = await resolveBudgetItem(input.project.id, {
    budgetItemId: input.budgetItemId,
    budgetItem: input.budgetItem,
  });
  if (!budgetItem.ok) return budgetItem;
  const budgetItemId = budgetItem.budgetItemId;

  try {
    const created = await prisma.$transaction(async (tx) => {
      if (key) {
        const prior = await tx.jarvisCashIdempotency.findUnique({
          where: {
            organizationId_key: {
              organizationId: input.actor.organizationId,
              key,
            },
          },
        });
        if (prior) return { replayed: true as const, movementId: prior.movementId };
      }

      const number = await nextTreasuryNumber(input.actor.organizationId, "OP", tx);
      const order = await tx.paymentOrder.create({
        data: {
          organizationId: input.actor.organizationId,
          createdById: input.actor.userId,
          number,
          issueDate: todayArgentinaDate(),
          status: "DRAFT",
          paymentMethod: "CASH",
          concept: description,
          currency: input.currency,
          totalAmount: abs,
          notes: "Cargado desde Jarvis.",
          lines: {
            create: {
              projectId: input.project.id,
              budgetItemId,
              description,
              amount: abs,
              sortOrder: 0,
            },
          },
          payments: {
            create: {
              method: "CASH",
              amount: abs,
              sortOrder: 0,
            },
          },
        },
        include: { lines: true, payments: true },
      });

      await postCashMovementFromTreasuryDoc(tx, {
        organizationId: input.actor.organizationId,
        currency: input.currency,
        amount: abs,
        kind: "EXPENSE",
        description: `OP ${order.number} · ${description}`,
        paymentOrderId: order.id,
        createdById: input.actor.userId,
      });
      await deliverChecksFromPostedPaymentOrder(tx, {
        organizationId: input.actor.organizationId,
        paymentOrderId: order.id,
        currency: input.currency,
        payments: order.payments.map((payment) => ({
          id: payment.id,
          method: payment.method,
          amount: payment.amount,
          checkInstrumentId: payment.checkInstrumentId,
        })),
      });
      await postBankMovementsFromTreasuryDoc(tx, {
        organizationId: input.actor.organizationId,
        currency: input.currency,
        kind: "EXPENSE",
        description: `OP ${order.number} · ${description}`,
        paymentOrderId: order.id,
        createdById: input.actor.userId,
        payments: order.payments,
      });
      await applyPaymentOrderInvoiceBalances(
        tx,
        input.actor.organizationId,
        order.id,
        1,
      );
      await tx.paymentOrder.update({
        where: { id: order.id },
        data: { status: "POSTED", postedAt: new Date() },
      });
      await syncBudgetItemsFromTreasury(
        tx,
        input.actor.organizationId,
        order.lines.map((line) => line.budgetItemId),
      );

      const movement = await tx.cashMovement.findFirst({
        where: {
          organizationId: input.actor.organizationId,
          paymentOrderId: order.id,
        },
        orderBy: { createdAt: "desc" },
      });
      if (!movement) throw new Error("No se registró el egreso en caja.");

      if (key) {
        await tx.jarvisCashIdempotency.create({
          data: {
            organizationId: input.actor.organizationId,
            key,
            movementId: movement.id,
          },
        });
      }

      return { replayed: false as const, movementId: movement.id };
    });

    return shapeRecorded(input.actor, created.movementId, created.replayed);
  } catch (error) {
    if (isUniqueConflict(error) && key) {
      const prior = await prisma.jarvisCashIdempotency.findUnique({
        where: {
          organizationId_key: {
            organizationId: input.actor.organizationId,
            key,
          },
        },
      });
      if (prior) return shapeRecorded(input.actor, prior.movementId, true);
    }
    if (error instanceof NoOpenCashError) {
      return {
        ok: false as const,
        status: 409,
        error: `No hay una caja ${input.currency} abierta.`,
      };
    }
    throw error;
  }
}

async function postIncomeOnProject(input: {
  actor: JarvisActor;
  project: OpenProject;
  amount: number;
  description: string;
  currency: string;
  idempotencyKey?: string | null;
  budgetItemId?: string | null;
  budgetItem?: string | null;
  skipBudgetItem?: boolean | null;
}) {
  const description = input.description.trim().slice(0, 240);
  if (!description) {
    return { ok: false as const, status: 400, error: "La descripción es obligatoria." };
  }
  const abs = round2(Math.abs(Number(input.amount) || 0));
  if (abs <= 0) {
    return { ok: false as const, status: 400, error: "El monto debe ser mayor a 0." };
  }
  if (abs > 999_999_999.99) {
    return { ok: false as const, status: 400, error: "El monto es demasiado grande." };
  }

  const key = input.idempotencyKey?.trim() || null;
  const budgetItem = await resolveReceiptBudgetItem(input.project.id, {
    budgetItemId: input.budgetItemId,
    budgetItem: input.budgetItem,
    skipBudgetItem: input.skipBudgetItem,
  });
  if (!budgetItem.ok) return budgetItem;
  const budgetItemId = budgetItem.budgetItemId;

  try {
    const created = await prisma.$transaction(async (tx) => {
      if (key) {
        const prior = await tx.jarvisCashIdempotency.findUnique({
          where: {
            organizationId_key: {
              organizationId: input.actor.organizationId,
              key,
            },
          },
        });
        if (prior) return { replayed: true as const, movementId: prior.movementId };
      }

      const number = await nextTreasuryNumber(input.actor.organizationId, "REC", tx);
      const receipt = await tx.receipt.create({
        data: {
          organizationId: input.actor.organizationId,
          createdById: input.actor.userId,
          number,
          issueDate: todayArgentinaDate(),
          status: "DRAFT",
          paymentMethod: "CASH",
          concept: description,
          currency: input.currency,
          totalAmount: abs,
          notes: "Cargado desde Jarvis.",
          lines: {
            create: {
              projectId: input.project.id,
              budgetItemId,
              description,
              amount: abs,
              sortOrder: 0,
            },
          },
          payments: {
            create: {
              method: "CASH",
              amount: abs,
              sortOrder: 0,
            },
          },
        },
        include: { lines: true, payments: true },
      });

      await postCashMovementFromTreasuryDoc(tx, {
        organizationId: input.actor.organizationId,
        currency: input.currency,
        amount: abs,
        kind: "INCOME",
        description: `Recibo ${receipt.number} · ${description}`,
        receiptId: receipt.id,
        createdById: input.actor.userId,
      });
      await ingestChecksFromPostedReceipt(tx, {
        organizationId: input.actor.organizationId,
        receiptId: receipt.id,
        currency: input.currency,
        drawerName: null,
        payments: receipt.payments.map((payment) => ({
          method: payment.method,
          amount: payment.amount,
          checkNumber: payment.checkNumber,
          checkBank: payment.checkBank,
          checkIssueDate: payment.checkIssueDate,
          checkDueDate: payment.checkDueDate,
          checkAccount: payment.checkAccount,
          isElectronicCheck: payment.isElectronicCheck,
        })),
      });
      await postBankMovementsFromTreasuryDoc(tx, {
        organizationId: input.actor.organizationId,
        currency: input.currency,
        kind: "INCOME",
        description: `Recibo ${receipt.number} · ${description}`,
        receiptId: receipt.id,
        createdById: input.actor.userId,
        payments: receipt.payments,
      });
      await applyReceiptCertificationBalances(
        tx,
        input.actor.organizationId,
        receipt.id,
        1,
      );
      await tx.receipt.update({
        where: { id: receipt.id },
        data: { status: "POSTED", postedAt: new Date() },
      });
      await syncBudgetItemsFromTreasury(
        tx,
        input.actor.organizationId,
        receipt.lines.map((line) => line.budgetItemId),
      );

      const movement = await tx.cashMovement.findFirst({
        where: {
          organizationId: input.actor.organizationId,
          receiptId: receipt.id,
        },
        orderBy: { createdAt: "desc" },
      });
      if (!movement) throw new Error("No se registró el ingreso en caja.");

      if (key) {
        await tx.jarvisCashIdempotency.create({
          data: {
            organizationId: input.actor.organizationId,
            key,
            movementId: movement.id,
          },
        });
      }

      return { replayed: false as const, movementId: movement.id };
    });

    return shapeRecorded(input.actor, created.movementId, created.replayed);
  } catch (error) {
    if (isUniqueConflict(error) && key) {
      const prior = await prisma.jarvisCashIdempotency.findUnique({
        where: {
          organizationId_key: {
            organizationId: input.actor.organizationId,
            key,
          },
        },
      });
      if (prior) return shapeRecorded(input.actor, prior.movementId, true);
    }
    if (error instanceof NoOpenCashError) {
      return {
        ok: false as const,
        status: 409,
        error: `No hay una caja ${input.currency} abierta.`,
      };
    }
    throw error;
  }
}

async function shapeRecorded(
  actor: JarvisActor,
  movementId: string,
  replayed: boolean,
) {
  const movement = await prisma.cashMovement.findFirst({
    where: { id: movementId, organizationId: actor.organizationId },
    include: { session: { select: { id: true, number: true, currency: true } } },
  });
  if (!movement || !movement.session) {
    return {
      ok: false as const,
      status: 500,
      error: "No se pudo leer el movimiento.",
    };
  }
  const linked = await loadLinkedDocument(movement.id, actor.organizationId);
  return {
    ok: true as const,
    replayed,
    movement: {
      id: movement.id,
      type: movement.type,
      amount: toNumber(movement.amount),
      balanceAfter: movement.balanceAfter ? toNumber(movement.balanceAfter) : 0,
      description: movement.description,
      currency: movement.session.currency,
      sessionId: movement.session.id,
      sessionNumber: movement.session.number,
      createdBy: { id: actor.userId, name: actor.name },
    },
    project: linked.project,
    paymentOrder: linked.paymentOrder,
    receipt: linked.receipt,
  };
}

export async function postJarvisCashMovement(input: {
  actor: JarvisActor;
  direction: DailyCashKind;
  amount: number;
  description: string;
  currency?: string | null;
  idempotencyKey?: string | null;
  projectId?: string | null;
  project?: string | null;
  budgetItemId?: string | null;
  budgetItem?: string | null;
  skipBudgetItem?: boolean | null;
}) {
  const currency = normalizeCurrency(input.currency ?? "ARS");
  const wantsProject = Boolean(input.projectId?.trim() || input.project?.trim());

  const snapshot = await readOpenCash(input.actor, currency);
  if (!snapshot.session) {
    return {
      ok: false as const,
      status: 409,
      error: `No hay una caja ${currency} abierta.`,
    };
  }

  if (wantsProject) {
    const resolved = await resolveOpenProject(input.actor.organizationId, {
      projectId: input.projectId,
      project: input.project,
    });
    if (!resolved) {
      return {
        ok: false as const,
        status: 400,
        error: "Indicá el código o el nombre de la obra.",
      };
    }
    if (!resolved.ok) return resolved;
    if (input.direction === "ADJUSTMENT") {
      return {
        ok: false as const,
        status: 400,
        error: "La obra se asocia a un ingreso o a un egreso.",
      };
    }
    if (input.direction === "EXPENSE") {
      return postExpenseOnProject({
        actor: input.actor,
        project: resolved.project,
        amount: input.amount,
        description: input.description,
        currency,
        idempotencyKey: input.idempotencyKey,
        budgetItemId: input.budgetItemId,
        budgetItem: input.budgetItem,
      });
    }
    return postIncomeOnProject({
      actor: input.actor,
      project: resolved.project,
      amount: input.amount,
      description: input.description,
      currency,
      idempotencyKey: input.idempotencyKey,
      budgetItemId: input.budgetItemId,
      budgetItem: input.budgetItem,
      skipBudgetItem: input.skipBudgetItem,
    });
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

  return shapeRecorded(input.actor, recorded.movementId, recorded.replayed);
}
