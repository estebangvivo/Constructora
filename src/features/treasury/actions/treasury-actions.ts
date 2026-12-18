"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { requireSession } from "@/lib/auth";
import type { PaymentMethod } from "@prisma/client";
import {
  nextTreasuryNumber,
  sumAmounts,
  syncBudgetItemsFromTreasury,
} from "@/features/treasury/lib/helpers";
import {
  NoOpenCashError,
  postCashMovementFromTreasuryDoc,
  reverseCashMovementsForTreasuryDoc,
} from "@/features/treasury/lib/cash-from-treasury";
import {
  postBankMovementsFromTreasuryDoc,
  reverseBankMovementsForTreasuryDoc,
} from "@/features/treasury/lib/bank-from-treasury";
import { getOrganizationCurrency } from "@/features/settings/queries/get-organization";
import { toNumber } from "@/features/treasury/lib/cash-helpers";
import {
  cancelChecksFromReceipt,
  deliverChecksFromPostedPaymentOrder,
  ingestChecksFromPostedReceipt,
  returnChecksFromPaymentOrder,
} from "@/features/treasury/lib/check-portfolio";
import {
  applyPaymentOrderInvoiceBalances,
  applyReceiptCertificationBalances,
  replacePaymentOrderInvoiceApps,
  replaceReceiptCertificationApps,
  validateApplicationsSum,
  type DocumentApplicationInput,
} from "@/features/treasury/lib/document-applications";
import {
  cashAmountFromPayments,
  paymentCreateData,
  primaryPaymentMethod,
  validatePaymentsAgainstTotal,
  type TreasuryPaymentInput,
} from "@/features/treasury/lib/payments";
import { normalizeCheckNumber } from "@/features/treasury/lib/check-number";

export type TreasuryLineInput = {
  projectId?: string;
  budgetItemId?: string;
  description: string;
  amount: number;
};

export type CheckDetailsInput = {
  checkNumber?: string;
  checkBank?: string;
  checkIssueDate?: string;
  checkDueDate?: string;
  checkAccount?: string;
};

export type { TreasuryPaymentInput };

export type CreateReceiptInput = {
  issueDate: string;
  clientId?: string;
  partyName?: string;
  concept?: string;
  /** @deprecated Preferí `payments`. */
  paymentMethod?: PaymentMethod;
  currency?: string;
  notes?: string;
  /** @deprecated Preferí `payments`. */
  check?: CheckDetailsInput;
  lines: TreasuryLineInput[];
  payments?: TreasuryPaymentInput[];
  /** Aplicaciones a certificaciones (cobro parcial). */
  certificationApps?: DocumentApplicationInput[];
};

export type CreatePaymentOrderInput = {
  issueDate: string;
  supplierId?: string;
  partyName?: string;
  concept?: string;
  /** @deprecated Preferí `payments`. */
  paymentMethod?: PaymentMethod;
  currency?: string;
  notes?: string;
  /** @deprecated Preferí `payments`. */
  check?: CheckDetailsInput;
  lines: TreasuryLineInput[];
  payments?: TreasuryPaymentInput[];
  /** Aplicaciones a facturas de compra (pago parcial). */
  invoiceApps?: DocumentApplicationInput[];
};

export type ActionResult =
  | {
      ok: true;
      id: string;
      number: string;
      postError?: string;
      postCode?: "NO_OPEN_CASH";
      postCurrency?: string;
    }
  | {
      ok: false;
      error: string;
      code?: "NO_OPEN_CASH";
      currency?: string;
    };

function canManage(role: string) {
  return ["ADMIN", "DIRECTOR", "RESIDENT"].includes(role);
}

function failFromError(
  error: unknown,
  fallback: string,
): Extract<ActionResult, { ok: false }> {
  if (error instanceof NoOpenCashError) {
    return {
      ok: false,
      error: error.message,
      code: "NO_OPEN_CASH",
      currency: error.currency,
    };
  }
  return {
    ok: false,
    error: error instanceof Error ? error.message : fallback,
  };
}

function resolvePayments(
  input: {
    payments?: TreasuryPaymentInput[];
    paymentMethod?: PaymentMethod;
    check?: CheckDetailsInput;
  },
  totalAmount: number,
): TreasuryPaymentInput[] {
  if (input.payments && input.payments.length > 0) {
    return input.payments.filter((p) => Number(p.amount) > 0);
  }
  // Compatibilidad con documentos de un solo medio.
  const method = input.paymentMethod ?? "CASH";
  return [
    {
      method,
      amount: totalAmount,
      checkNumber: input.check?.checkNumber,
      checkBank: input.check?.checkBank,
      checkIssueDate: input.check?.checkIssueDate,
      checkDueDate: input.check?.checkDueDate,
      checkAccount: input.check?.checkAccount,
    },
  ];
}

function legacyCheckFromPayments(payments: TreasuryPaymentInput[]) {
  const check = payments.find((p) => p.method === "CHECK");
  if (!check) {
    return {
      checkNumber: null as string | null,
      checkBank: null as string | null,
      checkIssueDate: null as Date | null,
      checkDueDate: null as Date | null,
      checkAccount: null as string | null,
    };
  }
  const isElectronic = Boolean(check.isElectronicCheck);
  return {
    checkNumber:
      normalizeCheckNumber(check.checkNumber, isElectronic) || null,
    checkBank: check.checkBank?.trim() || null,
    checkIssueDate: check.checkIssueDate
      ? new Date(check.checkIssueDate)
      : null,
    checkDueDate: check.checkDueDate ? new Date(check.checkDueDate) : null,
    checkAccount: check.checkAccount?.trim() || null,
  };
}

function revalidateTreasury(projectIds: string[], doc?: { kind: "receipt" | "payment-order"; id: string }) {
  revalidatePath("/treasury");
  revalidatePath("/treasury/receipts");
  revalidatePath("/treasury/payment-orders");
  revalidatePath("/treasury/checks");
  revalidatePath("/treasury/banks");
  revalidatePath("/treasury/cash");
  revalidatePath("/treasury/cash/treasury");
  if (doc) {
    revalidatePath(
      doc.kind === "receipt"
        ? `/treasury/receipts/${doc.id}`
        : `/treasury/payment-orders/${doc.id}`,
    );
  }
  for (const projectId of [...new Set(projectIds.filter(Boolean))]) {
    revalidatePath(`/projects/${projectId}`);
    revalidatePath(`/projects/${projectId}/budget`);
  }
}

async function assertBudgetItemsMatchProjects(
  lines: { projectId?: string; budgetItemId?: string }[],
) {
  const ids = [
    ...new Set(lines.map((line) => line.budgetItemId?.trim() ?? "").filter(Boolean)),
  ];
  if (ids.length === 0) return null;
  const items = await prisma.budgetItem.findMany({
    where: { id: { in: ids } },
    select: { id: true, budget: { select: { projectId: true } } },
  });
  const projectByItem = new Map(items.map((item) => [item.id, item.budget.projectId]));
  for (const line of lines) {
    const budgetItemId = line.budgetItemId?.trim();
    if (!budgetItemId) continue;
    if (projectByItem.get(budgetItemId) !== line.projectId) {
      return "La partida no pertenece a la obra de la línea.";
    }
  }
  return null;
}

async function assertProjectsInOrg(
  organizationId: string,
  projectIds: string[],
) {
  const ids = [...new Set(projectIds.filter(Boolean))];
  if (ids.length === 0) return;
  const count = await prisma.project.count({
    where: {
      id: { in: ids },
      organizationId,
      deletedAt: null,
    },
  });
  if (count !== ids.length) {
    throw new Error("Una o más obras no pertenecen a tu organización.");
  }
}

export async function createReceipt(
  input: CreateReceiptInput,
): Promise<ActionResult> {
  try {
    const session = await requireSession();
    if (!canManage(session.organizationRole)) {
      return { ok: false, error: "No tienes permiso para emitir recibos." };
    }

    const lines = input.lines.filter(
      (l) => l.description.trim() && Number(l.amount) > 0,
    );
    if (lines.length === 0) {
      return { ok: false, error: "Agregá al menos una línea con monto." };
    }
    if (lines.some((l) => !l.projectId?.trim())) {
      return {
        ok: false,
        error: "Cada línea del recibo debe tener una obra.",
      };
    }

    await assertProjectsInOrg(
      session.organizationId,
      lines.map((l) => l.projectId ?? ""),
    );
    const partidaError = await assertBudgetItemsMatchProjects(lines);
    if (partidaError) return { ok: false, error: partidaError };

    const totalAmount = Number(sumAmounts(lines).toString());
    const payments = resolvePayments(input, totalAmount);
    const paymentError = validatePaymentsAgainstTotal(payments, totalAmount);
    if (paymentError) return { ok: false, error: paymentError };

    const certApps = (input.certificationApps ?? [])
      .map((a) => ({
        documentId: a.documentId,
        amount: Number(a.amount) || 0,
      }))
      .filter((a) => a.amount > 0);
    const appsError = validateApplicationsSum(
      certApps,
      totalAmount,
      "certificaciones",
    );
    if (appsError) return { ok: false, error: appsError };

    const currency =
      input.currency?.trim() || (await getOrganizationCurrency());
    const primaryMethod = primaryPaymentMethod(payments);
    const checkData = legacyCheckFromPayments(payments);

    const receipt = await prisma.$transaction(async (tx) => {
      const number = await nextTreasuryNumber(
        session.organizationId,
        "REC",
        tx,
      );
      const created = await tx.receipt.create({
        data: {
          organizationId: session.organizationId,
          createdById: session.user.id,
          clientId: input.clientId || null,
          partyName: input.partyName?.trim() || null,
          number,
          issueDate: new Date(input.issueDate),
          status: "DRAFT",
          paymentMethod: primaryMethod,
          concept: input.concept?.trim() || null,
          currency,
          totalAmount,
          notes: input.notes?.trim() || null,
          ...checkData,
          lines: {
            create: lines.map((line, index) => ({
              projectId: line.projectId || null,
              budgetItemId: line.budgetItemId || null,
              description: line.description.trim(),
              amount: line.amount,
              sortOrder: index,
            })),
          },
          payments: {
            create: paymentCreateData(payments),
          },
        },
      });
      await replaceReceiptCertificationApps(tx, created.id, certApps);
      return created;
    });

    revalidateTreasury(lines.map((l) => l.projectId ?? ""), {
      kind: "receipt",
      id: receipt.id,
    });

    // Al aceptar el alta, imputar automáticamente al presupuesto (POSTED).
    const posted = await postReceipt(receipt.id);
    if (!posted.ok) {
      return {
        ok: true,
        id: receipt.id,
        number: receipt.number,
        postError:
          posted.error ??
          "El recibo quedó en borrador: no se pudo imputar al presupuesto.",
        postCode: posted.code,
        postCurrency: posted.currency,
      };
    }

    return { ok: true, id: receipt.id, number: receipt.number };
  } catch (error) {
    console.error("createReceipt", error);
    return {
      ok: false,
      error:
        error instanceof Error ? error.message : "No se pudo crear el recibo.",
    };
  }
}

export async function createPaymentOrder(
  input: CreatePaymentOrderInput,
): Promise<ActionResult> {
  try {
    const session = await requireSession();
    if (!canManage(session.organizationRole)) {
      return {
        ok: false,
        error: "No tienes permiso para emitir órdenes de pago.",
      };
    }

    const lines = input.lines.filter(
      (l) => l.description.trim() && Number(l.amount) > 0,
    );
    if (lines.length === 0) {
      return { ok: false, error: "Agregá al menos una línea con monto." };
    }
    if (lines.some((l) => !l.projectId?.trim())) {
      return {
        ok: false,
        error: "Cada línea de la orden de pago debe tener una obra.",
      };
    }
    if (lines.some((l) => !l.budgetItemId?.trim())) {
      return {
        ok: false,
        error:
          "Cada línea de la orden de pago debe tener una partida del presupuesto para imputar.",
      };
    }

    await assertProjectsInOrg(
      session.organizationId,
      lines.map((l) => l.projectId ?? ""),
    );

    const totalAmount = Number(sumAmounts(lines).toString());
    const payments = resolvePayments(input, totalAmount);
    const paymentError = validatePaymentsAgainstTotal(payments, totalAmount, {
      requirePortfolioChecks: true,
    });
    if (paymentError) return { ok: false, error: paymentError };

    const invoiceApps = (input.invoiceApps ?? [])
      .map((a) => ({
        documentId: a.documentId,
        amount: Number(a.amount) || 0,
      }))
      .filter((a) => a.amount > 0);
    const appsError = validateApplicationsSum(
      invoiceApps,
      totalAmount,
      "facturas",
    );
    if (appsError) return { ok: false, error: appsError };

    const currency =
      input.currency?.trim() || (await getOrganizationCurrency());
    const primaryMethod = primaryPaymentMethod(payments);
    const checkData = legacyCheckFromPayments(payments);

    const order = await prisma.$transaction(async (tx) => {
      const number = await nextTreasuryNumber(session.organizationId, "OP", tx);

      // Resolver datos de cheques de cartera antes de crear.
      const paymentRows = paymentCreateData(payments, {
        forPaymentOrder: true,
      });
      for (const row of paymentRows) {
        if (row.method !== "CHECK" || row.isOwnCheck || !row.checkInstrumentId)
          continue;
        const check = await tx.checkInstrument.findFirst({
          where: {
            id: row.checkInstrumentId,
            organizationId: session.organizationId,
            status: "IN_PORTFOLIO",
            kind: "THIRD_PARTY",
          },
        });
        if (!check) {
          throw new Error(
            "Uno de los cheques elegidos no está disponible en cartera.",
          );
        }
        const alreadyLinked = await tx.paymentOrderPayment.findFirst({
          where: {
            checkInstrumentId: check.id,
            paymentOrder: {
              organizationId: session.organizationId,
              status: { not: "CANCELLED" },
            },
          },
        });
        if (alreadyLinked) {
          throw new Error(
            `El cheque ${check.number} (${check.bank}) ya está usado en otra orden de pago.`,
          );
        }
        row.amount = toNumber(check.amount);
        row.checkNumber = check.number;
        row.checkBank = check.bank;
        row.checkIssueDate = check.issueDate;
        row.checkDueDate = check.dueDate;
        row.checkAccount = check.account;
      }

      const paymentsSum = paymentRows.reduce(
        (acc, p) => acc + Number(p.amount),
        0,
      );
      if (Math.abs(paymentsSum - totalAmount) > 0.009) {
        throw new Error(
          "La suma de medios (con montos de cheques de cartera) no coincide con el total de líneas.",
        );
      }

      const created = await tx.paymentOrder.create({
        data: {
          organizationId: session.organizationId,
          createdById: session.user.id,
          supplierId: input.supplierId || null,
          partyName: input.partyName?.trim() || null,
          number,
          issueDate: new Date(input.issueDate),
          status: "DRAFT",
          paymentMethod: primaryMethod,
          concept: input.concept?.trim() || null,
          currency,
          totalAmount,
          notes: input.notes?.trim() || null,
          ...checkData,
          lines: {
            create: lines.map((line, index) => ({
              projectId: line.projectId || null,
              budgetItemId: line.budgetItemId || null,
              description: line.description.trim(),
              amount: line.amount,
              sortOrder: index,
            })),
          },
          payments: {
            create: paymentRows,
          },
        },
      });
      await replacePaymentOrderInvoiceApps(tx, created.id, invoiceApps);
      return created;
    });

    revalidateTreasury(lines.map((l) => l.projectId ?? ""), {
      kind: "payment-order",
      id: order.id,
    });

    // Al aceptar el alta, imputar automáticamente al presupuesto (POSTED).
    const posted = await postPaymentOrder(order.id);
    if (!posted.ok) {
      return {
        ok: true,
        id: order.id,
        number: order.number,
        postError:
          posted.error ??
          "La orden quedó en borrador: no se pudo imputar al presupuesto.",
        postCode: posted.code,
        postCurrency: posted.currency,
      };
    }

    return { ok: true, id: order.id, number: order.number };
  } catch (error) {
    console.error("createPaymentOrder", error);
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : "No se pudo crear la orden de pago.",
    };
  }
}

export async function issueReceipt(id: string): Promise<ActionResult> {
  try {
    const session = await requireSession();
    if (!canManage(session.organizationRole)) {
      return { ok: false, error: "Sin permiso." };
    }

    const doc = await prisma.receipt.findFirst({
      where: { id, organizationId: session.organizationId },
      include: { lines: true },
    });
    if (!doc) return { ok: false, error: "Recibo no encontrado." };
    if (doc.status !== "DRAFT") {
      return { ok: false, error: "Solo se pueden emitir borradores." };
    }

    await prisma.receipt.update({
      where: { id },
      data: { status: "ISSUED" },
    });

    revalidateTreasury(doc.lines.map((l) => l.projectId ?? ""), {
      kind: "receipt",
      id,
    });
    return { ok: true, id, number: doc.number };
  } catch (error) {
    console.error("issueReceipt", error);
    return { ok: false, error: "No se pudo emitir el recibo." };
  }
}

export async function postReceipt(id: string): Promise<ActionResult> {
  try {
    const session = await requireSession();
    if (!canManage(session.organizationRole)) {
      return { ok: false, error: "Sin permiso." };
    }

    const result = await prisma.$transaction(async (tx) => {
      const doc = await tx.receipt.findFirst({
        where: { id, organizationId: session.organizationId },
        include: {
          lines: true,
          payments: true,
          client: { select: { name: true } },
        },
      });
      if (!doc) throw new Error("Recibo no encontrado.");
      if (doc.status !== "DRAFT" && doc.status !== "ISSUED") {
        throw new Error("El recibo no se puede imputar en este estado.");
      }

      const cashAmount =
        doc.payments.length > 0
          ? cashAmountFromPayments(
              doc.payments.map((p) => ({
                method: p.method,
                amount: toNumber(p.amount),
              })),
            )
          : doc.paymentMethod === "CASH"
            ? toNumber(doc.totalAmount)
            : 0;

      if (cashAmount > 0) {
        await postCashMovementFromTreasuryDoc(tx, {
          organizationId: session.organizationId,
          currency: doc.currency,
          amount: cashAmount,
          kind: "INCOME",
          description: `Recibo ${doc.number}${
            doc.client?.name || doc.partyName
              ? ` · ${doc.client?.name ?? doc.partyName}`
              : ""
          }`,
          receiptId: doc.id,
          createdById: session.user.id,
        });
      }

      await ingestChecksFromPostedReceipt(tx, {
        organizationId: session.organizationId,
        receiptId: doc.id,
        currency: doc.currency,
        drawerName: doc.client?.name ?? doc.partyName,
        payments:
          doc.payments.length > 0
            ? doc.payments
            : doc.paymentMethod === "CHECK"
              ? [
                  {
                    method: "CHECK" as const,
                    amount: doc.totalAmount,
                    checkNumber: doc.checkNumber,
                    checkBank: doc.checkBank,
                    checkIssueDate: doc.checkIssueDate,
                    checkDueDate: doc.checkDueDate,
                    checkAccount: doc.checkAccount,
                  },
                ]
              : [],
      });

      await postBankMovementsFromTreasuryDoc(tx, {
        organizationId: session.organizationId,
        currency: doc.currency,
        kind: "INCOME",
        description: `Recibo ${doc.number}${
          doc.client?.name || doc.partyName
            ? ` · ${doc.client?.name ?? doc.partyName}`
            : ""
        }`,
        receiptId: doc.id,
        createdById: session.user.id,
        payments: doc.payments,
      });

      await applyReceiptCertificationBalances(
        tx,
        session.organizationId,
        doc.id,
        1,
      );

      await tx.receipt.update({
        where: { id },
        data: { status: "POSTED", postedAt: new Date() },
      });

      await syncBudgetItemsFromTreasury(
        tx,
        session.organizationId,
        doc.lines.map((l) => l.budgetItemId),
      );

      return doc;
    });

    revalidateTreasury(result.lines.map((l) => l.projectId ?? ""), {
      kind: "receipt",
      id,
    });
    return { ok: true, id, number: result.number };
  } catch (error) {
    console.error("postReceipt", error);
    return failFromError(error, "No se pudo imputar el recibo.");
  }
}

export async function cancelReceipt(id: string): Promise<ActionResult> {
  try {
    const session = await requireSession();
    if (!canManage(session.organizationRole)) {
      return { ok: false, error: "Sin permiso." };
    }

    const result = await prisma.$transaction(async (tx) => {
      const doc = await tx.receipt.findFirst({
        where: { id, organizationId: session.organizationId },
        include: { lines: true },
      });
      if (!doc) throw new Error("Recibo no encontrado.");
      if (doc.status === "CANCELLED") {
        throw new Error("El recibo ya está anulado.");
      }

      if (doc.status === "POSTED") {
        await applyReceiptCertificationBalances(
          tx,
          session.organizationId,
          doc.id,
          -1,
        );
        await cancelChecksFromReceipt(
          tx,
          session.organizationId,
          doc.id,
        );
        await reverseBankMovementsForTreasuryDoc(tx, {
          organizationId: session.organizationId,
          receiptId: doc.id,
          createdById: session.user.id,
        });
        const cashMovements = await tx.cashMovement.count({
          where: { receiptId: doc.id, type: { in: ["INCOME", "EXPENSE"] } },
        });
        if (cashMovements > 0) {
          await reverseCashMovementsForTreasuryDoc(tx, {
            organizationId: session.organizationId,
            receiptId: doc.id,
            createdById: session.user.id,
          });
        }
      }

      await tx.receipt.update({
        where: { id },
        data: { status: "CANCELLED", cancelledAt: new Date() },
      });

      if (doc.status === "POSTED") {
        await syncBudgetItemsFromTreasury(
          tx,
          session.organizationId,
          doc.lines.map((l) => l.budgetItemId),
        );
      }

      return doc;
    });

    revalidateTreasury(result.lines.map((l) => l.projectId ?? ""), {
      kind: "receipt",
      id,
    });
    return { ok: true, id, number: result.number };
  } catch (error) {
    console.error("cancelReceipt", error);
    return {
      ok: false,
      error:
        error instanceof Error ? error.message : "No se pudo anular el recibo.",
    };
  }
}

export async function issuePaymentOrder(id: string): Promise<ActionResult> {
  try {
    const session = await requireSession();
    if (!canManage(session.organizationRole)) {
      return { ok: false, error: "Sin permiso." };
    }

    const doc = await prisma.paymentOrder.findFirst({
      where: { id, organizationId: session.organizationId },
      include: { lines: true },
    });
    if (!doc) return { ok: false, error: "Orden de pago no encontrada." };
    if (doc.status !== "DRAFT") {
      return { ok: false, error: "Solo se pueden emitir borradores." };
    }

    await prisma.paymentOrder.update({
      where: { id },
      data: { status: "ISSUED" },
    });

    revalidateTreasury(doc.lines.map((l) => l.projectId ?? ""), {
      kind: "payment-order",
      id,
    });
    return { ok: true, id, number: doc.number };
  } catch (error) {
    console.error("issuePaymentOrder", error);
    return { ok: false, error: "No se pudo emitir la orden de pago." };
  }
}

export async function postPaymentOrder(id: string): Promise<ActionResult> {
  try {
    const session = await requireSession();
    if (!canManage(session.organizationRole)) {
      return { ok: false, error: "Sin permiso." };
    }

    const result = await prisma.$transaction(async (tx) => {
      const doc = await tx.paymentOrder.findFirst({
        where: { id, organizationId: session.organizationId },
        include: { lines: true, payments: true },
      });
      if (!doc) throw new Error("Orden de pago no encontrada.");
      if (doc.status !== "DRAFT" && doc.status !== "ISSUED") {
        throw new Error("La orden no se puede imputar en este estado.");
      }

      const cashAmount =
        doc.payments.length > 0
          ? cashAmountFromPayments(
              doc.payments.map((p) => ({
                method: p.method,
                amount: toNumber(p.amount),
              })),
            )
          : doc.paymentMethod === "CASH"
            ? toNumber(doc.totalAmount)
            : 0;

      if (cashAmount > 0) {
        await postCashMovementFromTreasuryDoc(tx, {
          organizationId: session.organizationId,
          currency: doc.currency,
          amount: cashAmount,
          kind: "EXPENSE",
          description: `OP ${doc.number}${doc.partyName ? ` · ${doc.partyName}` : ""}`,
          paymentOrderId: doc.id,
          createdById: session.user.id,
        });
      }

      await deliverChecksFromPostedPaymentOrder(tx, {
        organizationId: session.organizationId,
        paymentOrderId: doc.id,
        currency: doc.currency,
        payments: doc.payments.map((p) => ({
          id: p.id,
          method: p.method,
          amount: p.amount,
          checkInstrumentId: p.checkInstrumentId,
          isOwnCheck: p.isOwnCheck,
          isElectronicCheck: p.isElectronicCheck,
          bankAccountId: p.bankAccountId,
          checkNumber: p.checkNumber,
          checkBank: p.checkBank,
          checkIssueDate: p.checkIssueDate,
          checkDueDate: p.checkDueDate,
          checkAccount: p.checkAccount,
        })),
      });

      await postBankMovementsFromTreasuryDoc(tx, {
        organizationId: session.organizationId,
        currency: doc.currency,
        kind: "EXPENSE",
        description: `OP ${doc.number}${doc.partyName ? ` · ${doc.partyName}` : ""}`,
        paymentOrderId: doc.id,
        createdById: session.user.id,
        payments: doc.payments,
      });

      await applyPaymentOrderInvoiceBalances(
        tx,
        session.organizationId,
        doc.id,
        1,
      );

      await tx.paymentOrder.update({
        where: { id },
        data: { status: "POSTED", postedAt: new Date() },
      });

      await syncBudgetItemsFromTreasury(
        tx,
        session.organizationId,
        doc.lines.map((l) => l.budgetItemId),
      );

      return doc;
    });

    revalidateTreasury(result.lines.map((l) => l.projectId ?? ""), {
      kind: "payment-order",
      id,
    });
    return { ok: true, id, number: result.number };
  } catch (error) {
    console.error("postPaymentOrder", error);
    return failFromError(error, "No se pudo imputar la orden de pago.");
  }
}

export async function cancelPaymentOrder(id: string): Promise<ActionResult> {
  try {
    const session = await requireSession();
    if (!canManage(session.organizationRole)) {
      return { ok: false, error: "Sin permiso." };
    }

    const result = await prisma.$transaction(async (tx) => {
      const doc = await tx.paymentOrder.findFirst({
        where: { id, organizationId: session.organizationId },
        include: { lines: true },
      });
      if (!doc) throw new Error("Orden de pago no encontrada.");
      if (doc.status === "CANCELLED") {
        throw new Error("La orden ya está anulada.");
      }

      if (doc.status === "POSTED") {
        await applyPaymentOrderInvoiceBalances(
          tx,
          session.organizationId,
          doc.id,
          -1,
        );
        await returnChecksFromPaymentOrder(
          tx,
          session.organizationId,
          doc.id,
        );
        await reverseBankMovementsForTreasuryDoc(tx, {
          organizationId: session.organizationId,
          paymentOrderId: doc.id,
          createdById: session.user.id,
        });
        const cashMovements = await tx.cashMovement.count({
          where: {
            paymentOrderId: doc.id,
            type: { in: ["INCOME", "EXPENSE"] },
          },
        });
        if (cashMovements > 0) {
          await reverseCashMovementsForTreasuryDoc(tx, {
            organizationId: session.organizationId,
            paymentOrderId: doc.id,
            createdById: session.user.id,
          });
        }
      }

      await tx.paymentOrder.update({
        where: { id },
        data: { status: "CANCELLED", cancelledAt: new Date() },
      });

      if (doc.status === "POSTED") {
        await syncBudgetItemsFromTreasury(
          tx,
          session.organizationId,
          doc.lines.map((l) => l.budgetItemId),
        );
      }

      return doc;
    });

    revalidateTreasury(result.lines.map((l) => l.projectId ?? ""), {
      kind: "payment-order",
      id,
    });
    return { ok: true, id, number: result.number };
  } catch (error) {
    console.error("cancelPaymentOrder", error);
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : "No se pudo anular la orden de pago.",
    };
  }
}

/**
 * Corrige el medio de pago a Efectivo y, si el doc ya está imputado,
 * registra el movimiento faltante en la caja diaria abierta.
 */
export async function syncPostedDocumentToCash(
  kind: "receipt" | "payment-order",
  id: string,
): Promise<ActionResult> {
  try {
    const session = await requireSession();
    if (!canManage(session.organizationRole)) {
      return { ok: false, error: "Sin permiso." };
    }

    const result = await prisma.$transaction(async (tx) => {
      if (kind === "receipt") {
        const doc = await tx.receipt.findFirst({
          where: { id, organizationId: session.organizationId },
          include: { lines: true },
        });
        if (!doc) throw new Error("Recibo no encontrado.");
        if (doc.status !== "POSTED") {
          throw new Error("Solo se puede sincronizar un recibo ya imputado.");
        }

        if (doc.paymentMethod !== "CASH") {
          await tx.receipt.update({
            where: { id },
            data: { paymentMethod: "CASH" },
          });
        }

        const existing = await tx.cashMovement.findFirst({
          where: { receiptId: id, type: { in: ["INCOME", "EXPENSE"] } },
        });
        if (!existing) {
          await postCashMovementFromTreasuryDoc(tx, {
            organizationId: session.organizationId,
            currency: doc.currency,
            amount: toNumber(doc.totalAmount),
            kind: "INCOME",
            description: `Recibo ${doc.number}${doc.partyName ? ` · ${doc.partyName}` : ""}`,
            receiptId: doc.id,
            createdById: session.user.id,
          });
        }

        return { id: doc.id, number: doc.number, projectIds: doc.lines.map((l) => l.projectId ?? "") };
      }

      const doc = await tx.paymentOrder.findFirst({
        where: { id, organizationId: session.organizationId },
        include: { lines: true },
      });
      if (!doc) throw new Error("Orden de pago no encontrada.");
      if (doc.status !== "POSTED") {
        throw new Error("Solo se puede sincronizar una OP ya imputada.");
      }

      if (doc.paymentMethod !== "CASH") {
        await tx.paymentOrder.update({
          where: { id },
          data: { paymentMethod: "CASH" },
        });
      }

      const existing = await tx.cashMovement.findFirst({
        where: { paymentOrderId: id, type: { in: ["INCOME", "EXPENSE"] } },
      });
      if (!existing) {
        await postCashMovementFromTreasuryDoc(tx, {
          organizationId: session.organizationId,
          currency: doc.currency,
          amount: toNumber(doc.totalAmount),
          kind: "EXPENSE",
          description: `OP ${doc.number}${doc.partyName ? ` · ${doc.partyName}` : ""}`,
          paymentOrderId: doc.id,
          createdById: session.user.id,
        });
      }

      return {
        id: doc.id,
        number: doc.number,
        projectIds: doc.lines.map((l) => l.projectId ?? ""),
      };
    });

    revalidateTreasury(result.projectIds, { kind, id });
    return { ok: true, id: result.id, number: result.number };
  } catch (error) {
    console.error("syncPostedDocumentToCash", error);
    return failFromError(error, "No se pudo registrar el movimiento en caja.");
  }
}

function roundMoney(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Imputa una línea de recibo ya cargada a una o varias partidas.
 * Lo que no se asigna queda en la misma línea, sin partida.
 * Si el recibo está imputado, recalcula el ingreso real de las partidas.
 */
export async function assignReceiptLinePartidas(input: {
  receiptId: string;
  lineId: string;
  allocations: { budgetItemId: string; amount: number }[];
}): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const session = await requireSession();
    if (!canManage(session.organizationRole)) {
      return { ok: false, error: "Sin permiso." };
    }

    const merged = new Map<string, number>();
    for (const raw of input.allocations) {
      const budgetItemId = raw.budgetItemId?.trim();
      const amount = roundMoney(Number(raw.amount) || 0);
      if (!budgetItemId || amount <= 0) continue;
      merged.set(budgetItemId, roundMoney((merged.get(budgetItemId) ?? 0) + amount));
    }
    const allocations = [...merged.entries()].map(([budgetItemId, amount]) => ({
      budgetItemId,
      amount,
    }));

    const result = await prisma.$transaction(async (tx) => {
      const receipt = await tx.receipt.findFirst({
        where: { id: input.receiptId, organizationId: session.organizationId },
        select: { id: true, status: true },
      });
      if (!receipt) return { ok: false as const, error: "Recibo no encontrado." };
      if (receipt.status === "CANCELLED") {
        return { ok: false as const, error: "El recibo está anulado." };
      }

      const line = await tx.receiptLine.findFirst({
        where: { id: input.lineId, receiptId: receipt.id },
      });
      if (!line) return { ok: false as const, error: "Línea no encontrada." };
      if (!line.projectId) {
        return { ok: false as const, error: "La línea no tiene obra." };
      }

      const lineAmount = roundMoney(toNumber(line.amount));
      const assigned = roundMoney(
        allocations.reduce((sum, item) => sum + item.amount, 0),
      );
      if (assigned - lineAmount > 0.009) {
        return {
          ok: false as const,
          error: "La suma de las partidas supera el monto de la línea.",
        };
      }

      if (allocations.length > 0) {
        const items = await tx.budgetItem.findMany({
          where: { id: { in: allocations.map((item) => item.budgetItemId) } },
          select: { id: true, budget: { select: { projectId: true } } },
        });
        const projectByItem = new Map(
          items.map((item) => [item.id, item.budget.projectId]),
        );
        if (
          allocations.some(
            (item) => projectByItem.get(item.budgetItemId) !== line.projectId,
          )
        ) {
          return {
            ok: false as const,
            error: "La partida no pertenece a la obra de la línea.",
          };
        }
      }

      const remainder = roundMoney(lineAmount - assigned);
      const chunks: { budgetItemId: string | null; amount: number }[] = [
        ...allocations,
      ];
      if (remainder > 0.009 || chunks.length === 0) {
        chunks.push({ budgetItemId: null, amount: chunks.length === 0 ? lineAmount : remainder });
      }

      const previousIds = [line.budgetItemId];
      const shift = chunks.length - 1;
      if (shift > 0) {
        const later = await tx.receiptLine.findMany({
          where: { receiptId: receipt.id, sortOrder: { gt: line.sortOrder } },
          select: { id: true, sortOrder: true },
        });
        for (const other of later) {
          await tx.receiptLine.update({
            where: { id: other.id },
            data: { sortOrder: other.sortOrder + shift },
          });
        }
      }

      await tx.receiptLine.update({
        where: { id: line.id },
        data: {
          budgetItemId: chunks[0].budgetItemId,
          amount: chunks[0].amount,
        },
      });
      for (let index = 1; index < chunks.length; index += 1) {
        await tx.receiptLine.create({
          data: {
            receiptId: receipt.id,
            projectId: line.projectId,
            budgetItemId: chunks[index].budgetItemId,
            description: line.description,
            amount: chunks[index].amount,
            sortOrder: line.sortOrder + index,
          },
        });
      }

      if (receipt.status === "POSTED") {
        await syncBudgetItemsFromTreasury(tx, session.organizationId, [
          ...previousIds,
          ...chunks.map((chunk) => chunk.budgetItemId),
        ]);
      }

      return { ok: true as const, projectId: line.projectId };
    });

    if (!result.ok) return result;
    revalidateTreasury([result.projectId], { kind: "receipt", id: input.receiptId });
    return { ok: true };
  } catch (error) {
    console.error("assignReceiptLinePartidas", error);
    return {
      ok: false,
      error: error instanceof Error ? error.message : "No se pudo asignar la partida.",
    };
  }
}
