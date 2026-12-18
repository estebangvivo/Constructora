import { prisma } from "@/lib/prisma";
import { normalizeCurrency } from "@/config/currencies";
import { nextTreasuryNumber, syncBudgetItemsFromTreasury } from "@/features/treasury/lib/helpers";
import { ingestChecksFromPostedReceipt } from "@/features/treasury/lib/check-portfolio";
import { normalizeCheckNumber } from "@/features/treasury/lib/check-number";
import { applyReceiptCertificationBalances } from "@/features/treasury/lib/document-applications";
import { resolveJarvisProject } from "@/features/jarvis/lib/projects";
import { resolveReceiptBudgetItem } from "@/features/jarvis/lib/budget-items";
import { resolveParty } from "@/features/jarvis/lib/parties";
import { text } from "@/features/jarvis/lib/text";
import type { JarvisActor } from "@/features/jarvis/lib/auth";
import type { ReadCheck } from "@/features/jarvis/lib/check-read";
import { saveProjectUploadFile } from "@/lib/uploads";

function day(value: string | null) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  return new Date(`${value}T12:00:00.000Z`);
}

export async function createJarvisCheckReceipt(
  actor: JarvisActor,
  input: ReadCheck & {
    project?: string | null;
    projectId?: string | null;
    client?: string | null;
    clientId?: string | null;
    budgetItem?: string | null;
    budgetItemId?: string | null;
    skipBudgetItem?: boolean | null;
    description?: string | null;
    currency?: string | null;
    file?: File | null;
  },
) {
  const resolved = await resolveJarvisProject(actor.organizationId, {
    projectId: input.projectId,
    project: input.project,
  });
  const read = {
    amount: input.amount,
    checkNumber: input.checkNumber,
    checkBank: input.checkBank,
    checkIssueDate: input.checkIssueDate,
    checkDueDate: input.checkDueDate,
  };
  const amount = input.amount && input.amount > 0 ? input.amount : null;
  const checkNumber = text(input.checkNumber);
  const checkBank = text(input.checkBank);
  const missing = [
    ...(!resolved ? ["obra"] : []),
    ...(!amount ? ["amount"] : []),
    ...(!checkNumber ? ["checkNumber"] : []),
    ...(!checkBank ? ["checkBank"] : []),
  ];
  if (!resolved) {
    return {
      ok: false as const,
      status: 400,
      error: "Para cargar el cheque necesito la obra y los datos que no pude leer.",
      missing,
      read,
    };
  }
  if (!resolved.ok) return { ...resolved, read };
  if (!amount || !checkNumber || !checkBank) {
    return {
      ok: false as const,
      status: 400,
      error: "Me falta algún dato del cheque. Pedile al usuario lo que no se leyó en la foto.",
      missing,
      read,
    };
  }

  const projectRow = await prisma.project.findFirst({
    where: { id: resolved.project.id, organizationId: actor.organizationId, deletedAt: null },
    select: { id: true, clientId: true, currency: true, client: { select: { id: true, name: true } } },
  });
  if (!projectRow) return { ok: false as const, status: 404, error: "Obra no encontrada." };

  let clientId = projectRow.clientId;
  let clientName = projectRow.client?.name ?? null;
  const clientQuery = text(input.client);
  const clientIdRaw = text(input.clientId);
  if (clientIdRaw || clientQuery) {
    if (clientIdRaw) {
      const client = await prisma.client.findFirst({
        where: { id: clientIdRaw, organizationId: actor.organizationId, isActive: true },
        select: { id: true, name: true },
      });
      if (!client) return { ok: false as const, status: 404, error: "Cliente no válido.", read };
      clientId = client.id;
      clientName = client.name;
    } else {
      const party = await resolveParty(actor.organizationId, "client", clientQuery);
      if (!party.ok) return { ...party, read };
      clientId = party.party.id;
      clientName = party.party.name;
    }
  }
  if (!clientId) {
    return {
      ok: false as const,
      status: 400,
      error: "Esta obra no tiene cliente. Preguntale a qué cliente cargar el cheque.",
      missing: ["cliente"],
      read,
    };
  }

  const budgetItem = await resolveReceiptBudgetItem(projectRow.id, {
    budgetItemId: input.budgetItemId,
    budgetItem: input.budgetItem,
    skipBudgetItem: input.skipBudgetItem,
  });
  if (!budgetItem.ok) return { ...budgetItem, read };

  const currency = normalizeCurrency(input.currency || projectRow.currency || "ARS");
  const number = normalizeCheckNumber(checkNumber, checkNumber.toUpperCase().startsWith("E-"));
  const description = text(input.description) || `Cheque ${number} ${checkBank}`;
  let fileNote = "";
  if (input.file && input.file.size > 0) {
    try {
      const saved = await saveProjectUploadFile({
        projectId: projectRow.id,
        file: input.file,
        folder: "documents",
        allowedKinds: "documents",
      });
      fileNote = ` Foto: ${saved.fileUrl}`;
    } catch (error) {
      return {
        ok: false as const,
        status: 400,
        error: error instanceof Error ? error.message : "No pude guardar la foto.",
      };
    }
  }
  const issueDate = day(input.checkIssueDate) ?? new Date(`${new Date().toISOString().slice(0, 10)}T12:00:00.000Z`);
  const dueDate = day(input.checkDueDate);

  const receipt = await prisma.$transaction(async (tx) => {
    const docNumber = await nextTreasuryNumber(actor.organizationId, "REC", tx);
    const created = await tx.receipt.create({
      data: {
        organizationId: actor.organizationId,
        createdById: actor.userId,
        clientId,
        number: docNumber,
        issueDate,
        status: "DRAFT",
        paymentMethod: "CHECK",
        concept: description,
        currency,
        totalAmount: amount,
        checkNumber: number,
        checkBank,
        checkIssueDate: issueDate,
        checkDueDate: dueDate,
        notes: `Cargado desde Jarvis con foto de cheque.${fileNote}`,
        lines: {
          create: {
            projectId: projectRow.id,
            budgetItemId: budgetItem.budgetItemId,
            description,
            amount,
            sortOrder: 0,
          },
        },
        payments: {
          create: {
          method: "CHECK",
          amount,
          checkNumber: number,
          checkBank,
            checkIssueDate: issueDate,
            checkDueDate: dueDate,
            sortOrder: 0,
          },
        },
      },
      include: { payments: true, lines: true },
    });

    await ingestChecksFromPostedReceipt(tx, {
      organizationId: actor.organizationId,
      receiptId: created.id,
      currency,
      drawerName: clientName,
      payments: created.payments.map((payment) => ({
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
    await applyReceiptCertificationBalances(tx, actor.organizationId, created.id, 1);
    await tx.receipt.update({
      where: { id: created.id },
      data: { status: "POSTED", postedAt: new Date() },
    });
    await syncBudgetItemsFromTreasury(
      tx,
      actor.organizationId,
      created.lines.map((line) => line.budgetItemId),
    );
    return created;
  });

  return {
    ok: true as const,
    receipt: {
      id: receipt.id,
      number: receipt.number,
      amount,
      currency,
      checkNumber: number,
      checkBank,
    },
    project: { id: resolved.project.id, code: resolved.project.code, name: resolved.project.name },
    client: { id: clientId, name: clientName },
  };
}
