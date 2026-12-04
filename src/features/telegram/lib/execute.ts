import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { saveProjectUploadFile } from "@/lib/uploads";
import { createDraftPurchaseInvoice } from "@/features/purchases/lib/create-draft-invoice";
import { formatPurchaseMoney } from "@/features/purchases/lib/labels";
import { nextTreasuryNumber } from "@/features/treasury/lib/helpers";
import { matchProjects } from "@/features/telegram/lib/match-projects";
import { readPendingTelegramFile } from "@/features/telegram/lib/pending-file";
import type { AccessibleProject } from "@/features/telegram/lib/accessible-projects";
import type { BotIntent, BotSlots } from "@/features/telegram/lib/interpret";

function publicError(error: unknown) {
  if (!(error instanceof Error)) return "No pude guardar el registro. Probá de nuevo.";
  if (
    error.message.includes("prisma") ||
    error.message.includes("Invalid `") ||
    error.message.includes("\n")
  ) {
    return "No pude guardar el registro. Probá de nuevo.";
  }
  return error.message;
}

function refresh(path: string) {
  try {
    revalidatePath(path);
  } catch (error) {
    console.warn("revalidatePath", path, error);
  }
}

export type ExecuteResult = {
  ok: boolean;
  reply: string;
  clearFile: boolean;
  awaiting?: string;
};

function appBase() {
  return process.env.NEXT_PUBLIC_APP_URL?.replace(/\/$/, "") || "";
}

function link(path: string) {
  const base = appBase();
  return base ? `${base}${path}` : path;
}

function todayAR(): Date {
  const iso = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Argentina/Buenos_Aires",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  return new Date(`${iso}T12:00:00.000Z`);
}

function money(amount: number, currency: string) {
  return formatPurchaseMoney(amount, currency);
}

export async function executeIntent(input: {
  intent: BotIntent;
  userId: string;
  slots: BotSlots;
  project: AccessibleProject | null;
  organizationId: string;
}): Promise<ExecuteResult> {
  try {
    switch (input.intent) {
      case "invoice":
        return await runInvoice(input);
      case "receipt":
        return await runReceipt(input);
      case "payment":
        return await runPayment(input);
      case "certification":
        return await runCertification(input);
      case "daily":
        return await runDaily(input);
      case "punch":
        return await runPunch(input);
      case "inventory":
        return await runInventory(input);
      case "client":
        return await runParty(input, "client");
      case "supplier":
        return await runParty(input, "supplier");
      case "document":
        return await runDocument(input);
      case "cash":
        return await runCash(input);
      case "task":
        return await runTask(input);
      case "milestone":
        return await runMilestone(input);
      case "change_order":
        return await runChangeOrder(input);
      case "proposal":
        return await runProposal(input);
      case "budget_item":
        return await runBudgetItem(input);
      default:
        return {
          ok: false,
          clearFile: false,
          reply: "Esa carga todavía no la puedo hacer por acá.",
        };
    }
  } catch (error) {
    console.error("telegram execute", input.intent, error);
    return {
      ok: false,
      clearFile: false,
      reply: publicError(error),
    };
  }
}

async function pendingFile(userId: string) {
  const pending = await prisma.telegramPendingUpload.findUnique({
    where: { userId },
  });
  if (!pending || pending.expiresAt.getTime() <= Date.now()) {
    throw new Error("Se perdió el archivo. Mandalo de nuevo.");
  }
  const buffer = await readPendingTelegramFile(pending.relativePath);
  return { ...pending, buffer };
}

function asFile(buffer: Buffer, fileName: string, mimeType: string) {
  return new File([new Uint8Array(buffer)], fileName, {
    type: mimeType || "application/octet-stream",
  });
}

async function runInvoice(input: {
  userId: string;
  slots: BotSlots;
  project: AccessibleProject | null;
}): Promise<ExecuteResult> {
  const project = requireProject(input.project);
  const file = await pendingFile(input.userId);
  const invoice = await createDraftPurchaseInvoice({
    organizationId: project.organizationId,
    projectId: project.id,
    buffer: file.buffer,
    fileName: file.fileName,
    mimeType: file.mimeType,
    sourceNote: "Cargada desde Telegram.",
  });
  refresh(`/projects/${project.id}/purchases`);
  const total =
    invoice.totalAmount > 0
      ? money(invoice.totalAmount, invoice.currency)
      : "sin total leído";
  return {
    ok: true,
    clearFile: true,
    reply: [
      `Dejé la factura ${invoice.number} en borrador en ${project.name}.`,
      invoice.supplierName ? `Proveedor: ${invoice.supplierName}` : null,
      `Total: ${total}`,
      "Confirmala en Compras para que entre al inventario.",
      link(`/projects/${project.id}/purchases/${invoice.id}`),
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

async function runReceipt(input: {
  userId: string;
  slots: BotSlots;
  project: AccessibleProject | null;
  organizationId: string;
}): Promise<ExecuteResult> {
  const project = requireProject(input.project);
  const amount = requireAmount(input.slots);
  const currency = input.slots.currency ?? "ARS";
  const method = input.slots.method ?? "CASH";
  const partida = await resolveBudgetItem(project.id, input.slots.partida);
  if (partida.kind === "ask") {
    return { ok: false, clearFile: false, awaiting: "partida", reply: partida.reply };
  }
  const client = await resolveClient(input.organizationId, input.slots.party);

  const receipt = await prisma.$transaction(async (tx) => {
    const number = await nextTreasuryNumber(input.organizationId, "REC", tx);
    return tx.receipt.create({
      data: {
        organizationId: input.organizationId,
        createdById: input.userId,
        clientId: client?.id ?? null,
        partyName: client ? null : input.slots.party?.trim() || null,
        number,
        issueDate: todayAR(),
        status: "DRAFT",
        paymentMethod: method,
        concept: input.slots.concept ?? input.slots.partida ?? "Cobro cargado por Telegram",
        currency,
        totalAmount: amount,
        notes: "Cargado desde Telegram. Imputalo para que impacte caja y presupuesto.",
        lines: {
          create: {
            projectId: project.id,
            budgetItemId: partida.kind === "one" ? partida.id : null,
            description: input.slots.concept ?? "Cobro",
            amount,
            sortOrder: 0,
          },
        },
        payments: { create: { method, amount, sortOrder: 0 } },
      },
    });
  });

  refresh("/treasury/receipts");
  refresh(`/treasury/receipts/${receipt.id}`);
  return {
    ok: true,
    clearFile: false,
    reply: [
      `Dejé el cobro ${receipt.number} en borrador: ${money(amount, currency)} (${methodLabel(method)}).`,
      `Obra: ${project.name}.`,
      client ? `Cliente: ${client.name}.` : input.slots.party ? `Cliente: ${input.slots.party}.` : null,
      partida.kind === "one" ? null : "Sin partida: asignala antes de imputar.",
      "Abrilo para imputarlo. Recién ahí mueve la caja y el presupuesto.",
      link(`/treasury/receipts/${receipt.id}`),
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

async function runPayment(input: {
  userId: string;
  slots: BotSlots;
  project: AccessibleProject | null;
  organizationId: string;
}): Promise<ExecuteResult> {
  const project = requireProject(input.project);
  const amount = requireAmount(input.slots);
  const currency = input.slots.currency ?? "ARS";
  const method = input.slots.method ?? "CASH";
  const partida = await resolveBudgetItem(project.id, input.slots.partida);
  if (partida.kind === "ask") {
    return { ok: false, clearFile: false, awaiting: "partida", reply: partida.reply };
  }
  const supplier = await resolveSupplier(input.organizationId, input.slots.party);

  const order = await prisma.$transaction(async (tx) => {
    const number = await nextTreasuryNumber(input.organizationId, "OP", tx);
    return tx.paymentOrder.create({
      data: {
        organizationId: input.organizationId,
        createdById: input.userId,
        supplierId: supplier?.id ?? null,
        partyName: supplier ? null : input.slots.party?.trim() || null,
        number,
        issueDate: todayAR(),
        status: "DRAFT",
        paymentMethod: method,
        concept: input.slots.concept ?? "Pago cargado por Telegram",
        currency,
        totalAmount: amount,
        notes: "Cargado desde Telegram. Imputalo para que impacte caja y presupuesto.",
        lines: {
          create: {
            projectId: project.id,
            budgetItemId: partida.kind === "one" ? partida.id : null,
            description: input.slots.concept ?? "Pago",
            amount,
            sortOrder: 0,
          },
        },
        payments: { create: { method, amount, sortOrder: 0 } },
      },
    });
  });

  refresh("/treasury/payment-orders");
  return {
    ok: true,
    clearFile: false,
    reply: [
      `Dejé la orden ${order.number} en borrador: ${money(amount, currency)} (${methodLabel(method)}).`,
      `Obra: ${project.name}.`,
      supplier
        ? `Proveedor: ${supplier.name}.`
        : input.slots.party
          ? `Beneficiario: ${input.slots.party}.`
          : null,
      partida.kind === "one" ? null : "Sin partida: asignala antes de imputar.",
      method === "CHECK"
        ? "Completá los datos del cheque antes de imputar."
        : "Abrilo para imputarlo.",
      link(`/treasury/payment-orders/${order.id}`),
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

async function runCertification(input: {
  userId: string;
  slots: BotSlots;
  project: AccessibleProject | null;
}): Promise<ExecuteResult> {
  const project = requireProject(input.project);
  const partida = await resolveBudgetItem(project.id, input.slots.partida, true);
  if (partida.kind === "ask") {
    return { ok: false, clearFile: false, awaiting: "partida", reply: partida.reply };
  }
  if (partida.kind !== "one") {
    return {
      ok: false,
      clearFile: false,
      reply: "La obra no tiene partidas de presupuesto para certificar.",
    };
  }
  const percent = input.slots.percent ?? 0;
  const item = await prisma.budgetItem.findUniqueOrThrow({
    where: { id: partida.id },
    select: { id: true, description: true, totalCost: true, code: true },
  });
  const previousRows = await prisma.certificationItem.findMany({
    where: {
      budgetItemId: item.id,
      certification: { status: { in: ["SUBMITTED", "APPROVED", "PAID"] } },
    },
    select: { currentPct: true },
  });
  const previous = previousRows.reduce(
    (max, row) => Math.max(max, Number(row.currentPct)),
    0,
  );
  const current = Math.min(100, round2(previous + percent));
  const period = round2(current - previous);
  if (period <= 0) {
    return {
      ok: false,
      clearFile: false,
      reply: `La partida ${item.code} ya está certificada al ${previous}%.`,
    };
  }
  const amount = round2((Number(item.totalCost) * period) / 100);
  const day = todayAR();

  const cert = await prisma.$transaction(async (tx) => {
    const last = await tx.certification.findFirst({
      where: { projectId: project.id, number: { startsWith: "CERT-" } },
      orderBy: { number: "desc" },
      select: { number: true },
    });
    const seq = last ? Number(last.number.replace("CERT-", "")) + 1 : 1;
    const number = `CERT-${String(Number.isFinite(seq) && seq > 0 ? seq : 1).padStart(4, "0")}`;
    return tx.certification.create({
      data: {
        projectId: project.id,
        number,
        periodStart: day,
        periodEnd: day,
        status: "DRAFT",
        grossAmount: amount,
        retentionPct: 0,
        retentionAmount: 0,
        netAmount: amount,
        notes: "Cargada desde Telegram.",
        items: {
          create: {
            budgetItemId: item.id,
            previousPct: previous,
            currentPct: current,
            periodPct: period,
            amount,
          },
        },
      },
    });
  });

  refresh(`/projects/${project.id}/certifications`);
  return {
    ok: true,
    clearFile: false,
    reply: [
      `Dejé ${cert.number} en borrador en ${project.name}.`,
      `${item.code} ${item.description}: +${period}% (acumulado ${current}%).`,
      `Importe del período: ${money(amount, "ARS")}.`,
      link(`/projects/${project.id}/certifications/${cert.id}`),
    ].join("\n"),
  };
}

async function runDaily(input: {
  userId: string;
  slots: BotSlots;
  project: AccessibleProject | null;
}): Promise<ExecuteResult> {
  const project = requireProject(input.project);
  const day = todayAR();
  const existing = await prisma.dailyReport.findFirst({
    where: { projectId: project.id, reportDate: day },
  });
  const note = input.slots.notes?.trim() || "Parte cargado desde Telegram.";
  const workforce =
    input.slots.headcount && input.slots.headcount > 0
      ? {
          workerName: `${input.slots.headcount} ${input.slots.trade ?? "personas"}`,
          roleOrTrade: input.slots.trade ?? null,
          hoursWorked: 8,
        }
      : null;

  if (existing) {
    await prisma.dailyReport.update({
      where: { id: existing.id },
      data: {
        notes: [existing.notes, note].filter(Boolean).join("\n"),
        weather: input.slots.weather ?? existing.weather,
        ...(workforce ? { workforce: { create: workforce } } : {}),
      },
    });
    refresh(`/projects/${project.id}/daily-report`);
    return {
      ok: true,
      clearFile: false,
      reply: `Sumé el dato al parte de hoy de ${project.name}.\n${link(`/projects/${project.id}/daily-report/${existing.id}`)}`,
    };
  }

  const report = await prisma.dailyReport.create({
    data: {
      projectId: project.id,
      authorId: input.userId,
      reportDate: day,
      weather: input.slots.weather ?? null,
      notes: note,
      syncedAt: new Date(),
      ...(workforce ? { workforce: { create: workforce } } : {}),
    },
  });
  refresh(`/projects/${project.id}/daily-report`);
  return {
    ok: true,
    clearFile: false,
    reply: `Cargué el parte de hoy en ${project.name}.\n${link(`/projects/${project.id}/daily-report/${report.id}`)}`,
  };
}

async function runPunch(input: {
  userId: string;
  slots: BotSlots;
  project: AccessibleProject | null;
}): Promise<ExecuteResult> {
  const project = requireProject(input.project);
  const title = input.slots.title?.trim();
  if (!title) throw new Error("Falta el título de la observación.");
  const photoUrls: string[] = [];
  const pending = await prisma.telegramPendingUpload.findUnique({
    where: { userId: input.userId },
  });
  if (pending && pending.expiresAt.getTime() > Date.now()) {
    const buffer = await readPendingTelegramFile(pending.relativePath);
    const saved = await saveProjectUploadFile({
      projectId: project.id,
      file: asFile(buffer, pending.fileName, pending.mimeType),
      folder: "punch-list",
      allowedKinds: "invoices",
    });
    photoUrls.push(saved.fileUrl);
  }
  const item = await prisma.punchListItem.create({
    data: {
      projectId: project.id,
      createdById: input.userId,
      title: title.slice(0, 180),
      description: "Cargada desde Telegram.",
      priority: "MEDIUM",
      status: "PENDING",
      photoUrls,
    },
  });
  refresh(`/projects/${project.id}/punch-list`);
  return {
    ok: true,
    clearFile: photoUrls.length > 0,
    reply: `Anoté «${item.title}» en la punch list de ${project.name}.\n${link(`/projects/${project.id}/punch-list`)}`,
  };
}

async function runInventory(input: {
  userId: string;
  slots: BotSlots;
  project: AccessibleProject | null;
}): Promise<ExecuteResult> {
  const project = requireProject(input.project);
  const quantity = input.slots.quantity ?? 0;
  const query = input.slots.itemName?.trim() ?? "";
  if (!query || quantity <= 0) throw new Error("Indicá cantidad y artículo.");
  const items = await prisma.inventoryItem.findMany({
    where: { projectId: project.id },
    select: { id: true, name: true, unit: true, quantityOnHand: true, sku: true },
    take: 200,
  });
  const match = matchProjects(
    query,
    items.map((item) => ({
      id: item.id,
      name: item.name,
      code: item.sku ?? item.unit,
      organizationName: project.name,
    })),
  );
  if (match.kind === "none") {
    return {
      ok: false,
      clearFile: false,
      reply: `No encontré «${query}» en el inventario de ${project.name}.`,
    };
  }
  if (match.kind === "many") {
    return {
      ok: false,
      clearFile: false,
      awaiting: "item",
      reply: `Hay varios artículos parecidos:\n${match.projects.map((row) => `· ${row.name}`).join("\n")}\n\nRespondé cantidad y nombre, por ejemplo: 10 ${match.projects[0].name}.`,
    };
  }
  const item = items.find((row) => row.id === match.project.id);
  if (!item) throw new Error("Artículo no encontrado.");
  const onHand = Number(item.quantityOnHand);
  if (quantity > onHand + 0.0001) {
    throw new Error(
      `Stock insuficiente de «${item.name}» (disponible ${onHand} ${item.unit}).`,
    );
  }
  const day = todayAR();
  await prisma.$transaction(async (tx) => {
    await tx.inventoryItem.update({
      where: { id: item.id },
      data: { quantityOnHand: round4(onHand - quantity) },
    });
    await tx.inventoryMovement.create({
      data: {
        inventoryItemId: item.id,
        type: "OUT",
        quantity,
        reference: "Consumo Telegram",
        notes: "Cargado desde Telegram.",
        occurredAt: day,
      },
    });
  });
  refresh(`/projects/${project.id}/inventory`);
  return {
    ok: true,
    clearFile: false,
    reply: `Desconté ${quantity} ${item.unit} de «${item.name}» en ${project.name}. Quedan ${round4(onHand - quantity)}.\n${link(`/projects/${project.id}/inventory`)}`,
  };
}

async function runParty(
  input: { userId: string; slots: BotSlots; organizationId: string },
  kind: "client" | "supplier",
): Promise<ExecuteResult> {
  const name = input.slots.title?.trim();
  if (!name) throw new Error("Falta el nombre.");
  if (kind === "client") {
    const client = await prisma.client.create({
      data: {
        organizationId: input.organizationId,
        name,
        taxId: input.slots.taxId ?? null,
        phone: input.slots.phone ?? null,
        notes: "Alta desde Telegram.",
      },
    });
    refresh("/clients");
    return {
      ok: true,
      clearFile: false,
      reply: `Di de alta al cliente ${client.name}.\n${link("/clients")}`,
    };
  }
  const supplier = await prisma.supplier.create({
    data: {
      organizationId: input.organizationId,
      name,
      taxId: input.slots.taxId ?? null,
      phone: input.slots.phone ?? null,
      notes: "Alta desde Telegram.",
    },
  });
  refresh("/suppliers");
  return {
    ok: true,
    clearFile: false,
    reply: `Di de alta al proveedor ${supplier.name}.\n${link("/suppliers")}`,
  };
}

async function runDocument(input: {
  userId: string;
  slots: BotSlots;
  project: AccessibleProject | null;
}): Promise<ExecuteResult> {
  const project = requireProject(input.project);
  const file = await pendingFile(input.userId);
  const title = input.slots.title?.trim() || file.fileName;
  const saved = await saveProjectUploadFile({
    projectId: project.id,
    file: asFile(file.buffer, file.fileName, file.mimeType),
    folder: "documents",
  });
  const type = /\bplano\b/i.test(title)
    ? "PLAN"
    : file.mimeType.startsWith("image/")
      ? "PHOTO"
      : "OTHER";
  const doc = await prisma.document.create({
    data: {
      projectId: project.id,
      uploadedById: input.userId,
      title: title.slice(0, 180),
      type,
      description: "Subido desde Telegram.",
      versions: {
        create: {
          version: 1,
          fileUrl: saved.fileUrl,
          fileName: saved.fileName,
          fileSize: saved.fileSize,
          mimeType: saved.mimeType,
          changeNotes: "Telegram",
        },
      },
    },
  });
  refresh(`/projects/${project.id}/documents`);
  return {
    ok: true,
    clearFile: true,
    reply: `Guardé «${doc.title}» en los documentos de ${project.name}.\n${link(`/projects/${project.id}/documents/${doc.id}`)}`,
  };
}

async function runCash(input: {
  userId: string;
  slots: BotSlots;
  organizationId: string;
}): Promise<ExecuteResult> {
  const amount = requireAmount(input.slots);
  const direction = input.slots.direction ?? "INCOME";
  const currency = input.slots.currency ?? "ARS";
  const cashSession = await prisma.cashSession.findFirst({
    where: {
      organizationId: input.organizationId,
      status: "OPEN",
      currency,
    },
    orderBy: { openedAt: "desc" },
  });
  if (!cashSession) {
    return {
      ok: false,
      clearFile: false,
      reply: `No hay una caja ${currency} abierta. Abrila en Tesorería → Caja y volvé a escribirme el movimiento.`,
    };
  }
  const signed = direction === "EXPENSE" ? -amount : amount;
  const description =
    input.slots.concept?.trim() ||
    (direction === "EXPENSE" ? "Egreso desde Telegram" : "Ingreso desde Telegram");
  await prisma.$transaction(async (tx) => {
    const register = await tx.cashRegister.findUniqueOrThrow({
      where: { id: cashSession.registerId },
    });
    const balanceAfter = round2(Number(register.balance) + signed);
    await tx.cashMovement.create({
      data: {
        organizationId: input.organizationId,
        registerId: cashSession.registerId,
        sessionId: cashSession.id,
        type: direction,
        amount: signed,
        balanceAfter,
        description,
        createdById: input.userId,
      },
    });
    await tx.cashRegister.update({
      where: { id: register.id },
      data: { balance: balanceAfter },
    });
  });
  refresh("/treasury/cash");
  return {
    ok: true,
    clearFile: false,
    reply: `Anoté un ${direction === "EXPENSE" ? "egreso" : "ingreso"} de caja de ${money(amount, currency)}.\n${link("/treasury/cash")}`,
  };
}

async function runTask(input: {
  userId: string;
  slots: BotSlots;
  project: AccessibleProject | null;
}): Promise<ExecuteResult> {
  const project = requireProject(input.project);
  const name = input.slots.title?.trim();
  if (!name) throw new Error("Falta el nombre de la tarea.");
  const task = await prisma.task.create({
    data: {
      projectId: project.id,
      name: name.slice(0, 180),
      description: "Creada desde Telegram.",
    },
  });
  refresh(`/projects/${project.id}/schedule`);
  return {
    ok: true,
    clearFile: false,
    reply: `Creé la tarea «${task.name}» en ${project.name}.\n${link(`/projects/${project.id}/schedule`)}`,
  };
}

async function runMilestone(input: {
  slots: BotSlots;
  project: AccessibleProject | null;
}): Promise<ExecuteResult> {
  const project = requireProject(input.project);
  const name = input.slots.title?.trim();
  if (!name) throw new Error("Falta el nombre del hito.");
  const milestone = await prisma.milestone.create({
    data: { projectId: project.id, name: name.slice(0, 180) },
  });
  refresh(`/projects/${project.id}/schedule`);
  return {
    ok: true,
    clearFile: false,
    reply: `Creé el hito «${milestone.name}» en ${project.name}.\n${link(`/projects/${project.id}/schedule`)}`,
  };
}

async function runChangeOrder(input: {
  userId: string;
  slots: BotSlots;
  project: AccessibleProject | null;
}): Promise<ExecuteResult> {
  const project = requireProject(input.project);
  const title = input.slots.title?.trim();
  if (!title) throw new Error("Falta el título.");
  const amount = input.slots.amount ?? 0;
  const order = await prisma.$transaction(async (tx) => {
    const last = await tx.changeOrder.findFirst({
      where: { projectId: project.id, number: { startsWith: "ODC-" } },
      orderBy: { number: "desc" },
      select: { number: true },
    });
    const seq = last ? Number(last.number.replace("ODC-", "")) + 1 : 1;
    const number = `ODC-${String(Number.isFinite(seq) && seq > 0 ? seq : 1).padStart(4, "0")}`;
    return tx.changeOrder.create({
      data: {
        projectId: project.id,
        createdById: input.userId,
        number,
        title: title.slice(0, 180),
        description: "Cargada desde Telegram.",
        status: "PENDING",
        amountDelta: amount,
        items: {
          create: {
            description: title.slice(0, 180),
            quantityDelta: amount === 0 ? 0 : 1,
            unitCostDelta: amount,
            amountDelta: amount,
          },
        },
      },
    });
  });
  refresh(`/projects/${project.id}/change-orders`);
  return {
    ok: true,
    clearFile: false,
    reply: `Dejé ${order.number} «${order.title}» pendiente en ${project.name}${amount ? ` por ${money(amount, input.slots.currency ?? "ARS")}` : ""}.\n${link(`/projects/${project.id}/change-orders/${order.id}`)}`,
  };
}

async function runProposal(input: {
  userId: string;
  slots: BotSlots;
  organizationId: string;
}): Promise<ExecuteResult> {
  const name = input.slots.title?.trim();
  if (!name) throw new Error("Falta el nombre de la propuesta.");
  const code = `TG${Date.now().toString().slice(-6)}`;
  const proposal = await prisma.proposal.create({
    data: {
      organizationId: input.organizationId,
      createdById: input.userId,
      code,
      name: name.slice(0, 180),
      currency: input.slots.currency ?? "ARS",
      notes: "Creada desde Telegram.",
      ...(input.slots.amount
        ? {
            items: {
              create: {
                code: "01",
                description: name.slice(0, 180),
                quantity: 1,
                unit: "gl",
                unitCost: input.slots.amount,
                totalCost: input.slots.amount,
              },
            },
          }
        : {}),
    },
  });
  refresh("/proposals");
  return {
    ok: true,
    clearFile: false,
    reply: `Creé la propuesta ${proposal.code} «${proposal.name}» en borrador.\n${link(`/proposals/${proposal.id}`)}`,
  };
}

async function runBudgetItem(input: {
  slots: BotSlots;
  project: AccessibleProject | null;
}): Promise<ExecuteResult> {
  const project = requireProject(input.project);
  const description = (input.slots.title || input.slots.partida || "").trim();
  if (!description) throw new Error("Falta el nombre de la partida.");
  const amount = input.slots.amount ?? 0;
  const budget = await prisma.budget.findFirst({
    where: { projectId: project.id },
    orderBy: { version: "desc" },
    select: { id: true, items: { select: { code: true } } },
  });
  if (!budget) {
    return {
      ok: false,
      clearFile: false,
      reply: `${project.name} no tiene presupuesto. Creá la base en la obra y después puedo sumar partidas.`,
    };
  }
  const seq = budget.items.length + 1;
  const code = `TG-${String(seq).padStart(2, "0")}`;
  const item = await prisma.budgetItem.create({
    data: {
      budgetId: budget.id,
      code,
      description: description.slice(0, 180),
      quantity: 1,
      unit: "gl",
      unitCost: amount,
      totalCost: amount,
      currency: input.slots.currency ?? "ARS",
    },
  });
  refresh(`/projects/${project.id}/budget`);
  return {
    ok: true,
    clearFile: false,
    reply: `Agregué la partida ${item.code} «${item.description}» por ${money(amount, input.slots.currency ?? "ARS")} en ${project.name}.\n${link(`/projects/${project.id}/budget`)}`,
  };
}

function requireProject(project: AccessibleProject | null): AccessibleProject {
  if (!project) throw new Error("Falta la obra.");
  return project;
}

function requireAmount(slots: BotSlots): number {
  const amount = slots.amount ?? 0;
  if (!(amount > 0)) throw new Error("El importe tiene que ser mayor a cero.");
  return round2(amount);
}

function methodLabel(method: string) {
  if (method === "TRANSFER") return "transferencia";
  if (method === "CHECK") return "cheque";
  return "efectivo";
}

function round2(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function round4(value: number) {
  return Math.round((value + Number.EPSILON) * 10000) / 10000;
}

type PartidaPick =
  | { kind: "one"; id: string }
  | { kind: "none" }
  | { kind: "ask"; reply: string };

async function resolveBudgetItem(
  projectId: string,
  query: string | undefined,
  required = false,
): Promise<PartidaPick> {
  const budget = await prisma.budget.findFirst({
    where: { projectId },
    orderBy: { version: "desc" },
    include: {
      items: {
        select: { id: true, code: true, description: true },
        orderBy: { code: "asc" },
      },
    },
  });
  const items = budget?.items ?? [];
  if (items.length === 0) return { kind: "none" };
  if (!query) {
    if (items.length === 1) return { kind: "one", id: items[0].id };
    if (!required) return { kind: "none" };
    return {
      kind: "ask",
      reply: `¿Qué partida?\n${items
        .slice(0, 12)
        .map((item) => `· ${item.code} ${item.description}`)
        .join("\n")}`,
    };
  }
  if (!query.trim()) return { kind: "none" };
  const match = matchProjects(
    query,
    items.map((item) => ({
      id: item.id,
      name: item.description,
      code: item.code,
      organizationName: "",
    })),
  );
  if (match.kind === "one") return { kind: "one", id: match.project.id };
  if (match.kind === "many") {
    return {
      kind: "ask",
      reply: `Hay varias partidas parecidas a «${query}»:\n${match.projects
        .map((item) => `· ${item.code} ${item.name}`)
        .join("\n")}\n\nRespondé con el código o el nombre exacto.`,
    };
  }
  if (required) {
    return {
      kind: "ask",
      reply: `No encontré la partida «${query}».\n${items
        .slice(0, 12)
        .map((item) => `· ${item.code} ${item.description}`)
        .join("\n")}`,
    };
  }
  return { kind: "none" };
}

async function resolveClient(organizationId: string, party: string | undefined) {
  const name = party?.trim();
  if (!name) return null;
  const clients = await prisma.client.findMany({
    where: { organizationId, isActive: true },
    select: { id: true, name: true, taxId: true },
    take: 100,
  });
  const match = matchProjects(
    name,
    clients.map((client) => ({
      id: client.id,
      name: client.name,
      code: client.taxId ?? "",
      organizationName: "",
    })),
  );
  if (match.kind !== "one") return null;
  return clients.find((client) => client.id === match.project.id) ?? null;
}

async function resolveSupplier(organizationId: string, party: string | undefined) {
  const name = party?.trim();
  if (!name) return null;
  const suppliers = await prisma.supplier.findMany({
    where: { organizationId, isActive: true },
    select: { id: true, name: true, taxId: true },
    take: 100,
  });
  const match = matchProjects(
    name,
    suppliers.map((supplier) => ({
      id: supplier.id,
      name: supplier.name,
      code: supplier.taxId ?? "",
      organizationName: "",
    })),
  );
  if (match.kind !== "one") return null;
  return suppliers.find((supplier) => supplier.id === match.project.id) ?? null;
}
