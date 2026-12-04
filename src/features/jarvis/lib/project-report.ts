import { prisma } from "@/lib/prisma";
import { WEATHER_LABEL } from "@/features/daily-report/lib/labels";
import { PROJECT_STATUS_LABEL } from "@/features/projects/lib/status";
import {
  resolveJarvisProject,
  type JarvisProject,
} from "@/features/jarvis/lib/projects";

const CERT_LABEL: Record<string, string> = {
  DRAFT: "Borrador",
  SUBMITTED: "Presentada",
  APPROVED: "Aprobada",
  PAID: "Cobrada",
  REJECTED: "Rechazada",
};

const TASK_LABEL: Record<string, string> = {
  NOT_STARTED: "Sin empezar",
  IN_PROGRESS: "En curso",
  COMPLETED: "Terminada",
  BLOCKED: "Bloqueada",
  CANCELLED: "Cancelada",
};

const BUDGET_LABEL: Record<string, string> = {
  DRAFT: "Borrador",
  APPROVED: "Aprobado",
  REVISED: "Revisado",
  LOCKED: "Cerrado",
};

const CHANGE_LABEL: Record<string, string> = {
  PENDING: "Pendiente",
  APPROVED: "Aprobada",
  REJECTED: "Rechazada",
};

function num(value: { toNumber(): number } | number | null | undefined) {
  if (value == null) return 0;
  return typeof value === "number" ? value : value.toNumber();
}

function round2(value: number) {
  return Math.round(value * 100) / 100;
}

function day(value: Date | null | undefined) {
  if (!value) return null;
  return value.toISOString().slice(0, 10);
}

function clip(value: string | null | undefined, max = 400) {
  const text = value?.trim() ?? "";
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

type Money = { currency: string; amount: number };

function addMoney(rows: Money[], currency: string, amount: number) {
  const key = (currency || "ARS").toUpperCase();
  const found = rows.find((row) => row.currency === key);
  if (found) found.amount = round2(found.amount + amount);
  else rows.push({ currency: key, amount: round2(amount) });
}

export async function readJarvisProjectReport(
  organizationId: string,
  input: { projectId?: string | null; project?: string | null },
) {
  const resolved = await resolveJarvisProject(organizationId, input);
  if (!resolved) {
    return {
      ok: false as const,
      status: 400,
      error: "Indicá el código o el nombre de la obra.",
    };
  }
  if (!resolved.ok) return resolved;

  const report = await buildReport(organizationId, resolved.project);
  if (!report) {
    return { ok: false as const, status: 404, error: "No encontré esa obra." };
  }
  return { ok: true as const, report };
}

async function buildReport(organizationId: string, listed: JarvisProject) {
  const project = await prisma.project.findFirst({
    where: { id: listed.id, organizationId, deletedAt: null },
    select: {
      id: true,
      code: true,
      name: true,
      status: true,
      description: true,
      address: true,
      city: true,
      currency: true,
      startDate: true,
      endDate: true,
      client: { select: { name: true } },
    },
  });
  if (!project) {
    return null;
  }

  const [
    tasks,
    milestones,
    budget,
    certifications,
    invoices,
    receiptLines,
    paymentLines,
    reports,
    punchOpen,
    punchResolved,
    changeOrders,
  ] = await Promise.all([
    prisma.task.findMany({
      where: { projectId: project.id },
      select: { status: true, progressPct: true, name: true, plannedEnd: true },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    }),
    prisma.milestone.findMany({
      where: { projectId: project.id },
      select: { name: true, dueDate: true, completedAt: true },
      orderBy: [{ sortOrder: "asc" }, { dueDate: "asc" }],
    }),
    prisma.budget.findFirst({
      where: { projectId: project.id },
      orderBy: { version: "desc" },
      select: {
        name: true,
        version: true,
        status: true,
        currency: true,
        items: {
          select: {
            code: true,
            description: true,
            unit: true,
            currency: true,
            totalCost: true,
            actualCost: true,
            actualIncome: true,
            quantity: true,
            actualQty: true,
          },
          orderBy: { code: "asc" },
        },
      },
    }),
    prisma.certification.findMany({
      where: { projectId: project.id },
      select: {
        number: true,
        status: true,
        periodStart: true,
        periodEnd: true,
        netAmount: true,
        collectedAmount: true,
      },
      orderBy: { periodEnd: "desc" },
    }),
    prisma.purchaseInvoice.findMany({
      where: { projectId: project.id, status: { not: "CANCELLED" } },
      select: {
        number: true,
        status: true,
        currency: true,
        totalAmount: true,
        paidAmount: true,
        dueDate: true,
        supplierName: true,
        supplier: { select: { name: true } },
      },
      orderBy: { dueDate: "asc" },
    }),
    prisma.receiptLine.findMany({
      where: {
        projectId: project.id,
        receipt: { organizationId, status: "POSTED" },
      },
      select: { amount: true, receipt: { select: { currency: true } } },
    }),
    prisma.paymentOrderLine.findMany({
      where: {
        projectId: project.id,
        paymentOrder: { organizationId, status: "POSTED" },
      },
      select: { amount: true, paymentOrder: { select: { currency: true } } },
    }),
    prisma.dailyReport.findMany({
      where: { projectId: project.id },
      orderBy: { reportDate: "desc" },
      take: 12,
      select: {
        reportDate: true,
        weather: true,
        notes: true,
        advanceNotes: true,
        incidentNotes: true,
        workforceNotes: true,
      },
    }),
    prisma.punchListItem.count({
      where: { projectId: project.id, status: { not: "RESOLVED" } },
    }),
    prisma.punchListItem.count({
      where: { projectId: project.id, status: "RESOLVED" },
    }),
    prisma.changeOrder.findMany({
      where: { projectId: project.id },
      orderBy: { number: "desc" },
      take: 20,
      select: { number: true, title: true, status: true, amountDelta: true },
    }),
  ]);

  const taskCounts = {
    total: tasks.length,
    notStarted: 0,
    inProgress: 0,
    completed: 0,
    blocked: 0,
    cancelled: 0,
  };
  for (const task of tasks) {
    if (task.status === "NOT_STARTED") taskCounts.notStarted += 1;
    else if (task.status === "IN_PROGRESS") taskCounts.inProgress += 1;
    else if (task.status === "COMPLETED") taskCounts.completed += 1;
    else if (task.status === "BLOCKED") taskCounts.blocked += 1;
    else taskCounts.cancelled += 1;
  }
  const schedulePct =
    tasks.length === 0
      ? 0
      : Math.round(
          tasks.reduce((acc, task) => acc + num(task.progressPct), 0) / tasks.length,
        );

  const collected: Money[] = [];
  for (const line of receiptLines) {
    addMoney(collected, line.receipt.currency, num(line.amount));
  }
  const paid: Money[] = [];
  for (const line of paymentLines) {
    addMoney(paid, line.paymentOrder.currency, num(line.amount));
  }

  const toCollectItems = certifications
    .map((cert) => {
      const net = round2(num(cert.netAmount));
      const collectedAmount = round2(num(cert.collectedAmount));
      return {
        number: cert.number,
        status: cert.status,
        statusLabel: CERT_LABEL[cert.status] ?? cert.status,
        periodStart: day(cert.periodStart),
        periodEnd: day(cert.periodEnd),
        netAmount: net,
        collectedAmount,
        balance: round2(net - collectedAmount),
        currency: project.currency,
      };
    })
    .filter(
      (cert) =>
        (cert.status === "SUBMITTED" || cert.status === "APPROVED") &&
        cert.balance > 0.009,
    );

  const toCollect: Money[] = [];
  for (const cert of toCollectItems) {
    addMoney(toCollect, cert.currency, cert.balance);
  }

  const toPayItems = invoices
    .filter((invoice) => invoice.status === "CONFIRMED")
    .map((invoice) => {
      const total = round2(num(invoice.totalAmount));
      const paidAmount = round2(num(invoice.paidAmount));
      return {
        number: invoice.number,
        supplierName: invoice.supplier?.name ?? invoice.supplierName,
        currency: (invoice.currency || "ARS").toUpperCase(),
        totalAmount: total,
        paidAmount,
        balance: round2(total - paidAmount),
        dueDate: day(invoice.dueDate),
      };
    })
    .filter((invoice) => invoice.balance > 0.009);

  const toPay: Money[] = [];
  for (const invoice of toPayItems) {
    addMoney(toPay, invoice.currency, invoice.balance);
  }

  const estimated: Money[] = [];
  const actualCost: Money[] = [];
  const actualIncome: Money[] = [];
  const items = budget?.items ?? [];
  for (const item of items) {
    addMoney(estimated, item.currency, num(item.totalCost));
    addMoney(actualCost, item.currency, num(item.actualCost));
    addMoney(actualIncome, item.currency, num(item.actualIncome));
  }
  const budgetItems = items.slice(0, 80).map((item) => ({
    code: item.code,
    description: item.description,
    unit: item.unit,
    currency: (item.currency || "ARS").toUpperCase(),
    estimated: round2(num(item.totalCost)),
    actualCost: round2(num(item.actualCost)),
    actualIncome: round2(num(item.actualIncome)),
    quantity: round2(num(item.quantity)),
    actualQty: round2(num(item.actualQty)),
  }));

  const overdueTasks = tasks
    .filter(
      (task) =>
        task.status !== "COMPLETED" &&
        task.status !== "CANCELLED" &&
        task.plannedEnd &&
        task.plannedEnd.getTime() < Date.now(),
    )
    .slice(0, 15)
    .map((task) => ({
      name: task.name,
      statusLabel: TASK_LABEL[task.status] ?? task.status,
      plannedEnd: day(task.plannedEnd),
      progressPct: round2(num(task.progressPct)),
    }));

  return {
    project: {
      id: project.id,
      code: project.code,
      name: project.name,
      status: project.status,
      statusLabel: PROJECT_STATUS_LABEL[project.status],
      description: clip(project.description, 800),
      address: project.address,
      city: project.city,
      clientName: project.client?.name ?? null,
      currency: project.currency,
      startDate: day(project.startDate),
      endDate: day(project.endDate),
    },
    progress: {
      schedulePct,
      tasks: taskCounts,
      overdue: overdueTasks,
      milestones: {
        total: milestones.length,
        completed: milestones.filter((item) => item.completedAt).length,
        pending: milestones
          .filter((item) => !item.completedAt)
          .slice(0, 15)
          .map((item) => ({
            name: item.name,
            dueDate: day(item.dueDate),
          })),
      },
    },
    money: {
      collected,
      toCollect,
      toCollectNote:
        "Saldo de certificaciones presentadas o aprobadas que todavía no se cobraron.",
      toCollectItems: toCollectItems.slice(0, 40),
      paid,
      toPay,
      toPayNote: "Saldo de facturas de compra confirmadas que todavía no se pagaron.",
      toPayItems: toPayItems.slice(0, 40),
      draftInvoices: invoices.filter((invoice) => invoice.status === "DRAFT").length,
      budget: budget
        ? {
            name: budget.name,
            version: budget.version,
            status: budget.status,
            statusLabel: BUDGET_LABEL[budget.status] ?? budget.status,
            currency: budget.currency ?? project.currency,
            estimated,
            actualCost,
            actualIncome,
            items: budgetItems,
            itemsTruncated: items.length > budgetItems.length,
          }
        : null,
    },
    certifications: certifications.slice(0, 20).map((cert) => ({
      number: cert.number,
      status: cert.status,
      statusLabel: CERT_LABEL[cert.status] ?? cert.status,
      periodEnd: day(cert.periodEnd),
      netAmount: round2(num(cert.netAmount)),
      collectedAmount: round2(num(cert.collectedAmount)),
      currency: project.currency,
    })),
    dailyReports: reports.map((report) => ({
      date: day(report.reportDate),
      weather: report.weather ? WEATHER_LABEL[report.weather] : null,
      notes: clip(report.notes),
      advanceNotes: clip(report.advanceNotes),
      incidentNotes: clip(report.incidentNotes),
      workforceNotes: clip(report.workforceNotes),
    })),
    punchList: { open: punchOpen, resolved: punchResolved },
    changeOrders: changeOrders.map((order) => ({
      number: order.number,
      title: order.title,
      status: order.status,
      statusLabel: CHANGE_LABEL[order.status] ?? order.status,
      amountDelta: round2(num(order.amountDelta)),
      currency: project.currency,
    })),
  };
}
