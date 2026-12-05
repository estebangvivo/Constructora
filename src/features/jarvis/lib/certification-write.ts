import { prisma } from "@/lib/prisma";
import { round2, roundPct } from "@/features/certifications/lib/labels";
import { resolveJarvisProject } from "@/features/jarvis/lib/projects";
import { resolveBudgetItem } from "@/features/jarvis/lib/budget-items";
import { text } from "@/features/jarvis/lib/text";
import type { JarvisActor } from "@/features/jarvis/lib/auth";

function num(value: { toNumber(): number } | number) {
  return typeof value === "number" ? value : value.toNumber();
}

function dateOrNull(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T12:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

export async function createJarvisCertification(
  actor: JarvisActor,
  input: {
    project?: unknown;
    projectId?: unknown;
    periodStart?: unknown;
    periodEnd?: unknown;
    retentionPct?: unknown;
    notes?: unknown;
    lines?: unknown;
  },
) {
  const resolved = await resolveJarvisProject(actor.organizationId, {
    projectId: text(input.projectId),
    project: text(input.project),
  });
  if (!resolved) {
    return {
      ok: false as const,
      status: 400,
      error: "Para certificar necesito la obra, el período y las partidas con el % acumulado.",
      missing: ["project", "periodStart", "periodEnd", "lines"],
    };
  }
  if (!resolved.ok) return resolved;

  const periodStart = dateOrNull(text(input.periodStart));
  const periodEnd = dateOrNull(text(input.periodEnd));
  const missing = [
    ...(!periodStart ? ["periodStart"] : []),
    ...(!periodEnd ? ["periodEnd"] : []),
    ...(!Array.isArray(input.lines) || input.lines.length === 0 ? ["lines"] : []),
  ];
  if (missing.length > 0) {
    return {
      ok: false as const,
      status: 400,
      error: "Para certificar necesito el período (AAAA-MM-DD) y al menos una partida con su % acumulado.",
      missing,
    };
  }
  if (!periodStart || !periodEnd || periodEnd < periodStart) {
    return { ok: false as const, status: 400, error: "La fecha fin tiene que ser posterior al inicio." };
  }

  const budget = await prisma.budget.findFirst({
    where: { projectId: resolved.project.id },
    orderBy: { version: "desc" },
    include: { items: { select: { id: true, totalCost: true } } },
  });
  if (!budget || budget.items.length === 0) {
    return { ok: false as const, status: 409, error: "La obra necesita un presupuesto con partidas." };
  }
  const costs = new Map(budget.items.map((item) => [item.id, num(item.totalCost)]));

  const approved = await prisma.certificationItem.findMany({
    where: {
      budgetItemId: { in: [...costs.keys()] },
      certification: {
        projectId: resolved.project.id,
        status: { in: ["SUBMITTED", "APPROVED", "PAID"] },
      },
    },
    select: { budgetItemId: true, currentPct: true },
  });
  const previous = new Map<string, number>();
  for (const row of approved) {
    const pct = num(row.currentPct);
    previous.set(row.budgetItemId, Math.max(previous.get(row.budgetItemId) ?? 0, pct));
  }

  const lines: {
    budgetItemId: string;
    previousPct: number;
    currentPct: number;
    periodPct: number;
    amount: number;
  }[] = [];
  for (const raw of input.lines as unknown[]) {
    const record = (raw ?? {}) as Record<string, unknown>;
    const item = await resolveBudgetItem(resolved.project.id, {
      budgetItemId: text(record.budgetItemId),
      budgetItem: text(record.budgetItem),
    });
    if (!item.ok) return item;
    if (!item.budgetItemId) {
      return { ok: false as const, status: 400, error: "Cada línea tiene que indicar la partida." };
    }
    const currentPct = roundPct(Number(record.currentPct));
    if (!Number.isFinite(currentPct) || currentPct < 0 || currentPct > 100) {
      return { ok: false as const, status: 400, error: "El % acumulado debe estar entre 0 y 100." };
    }
    const previousPct = roundPct(previous.get(item.budgetItemId) ?? 0);
    if (currentPct < previousPct) {
      return {
        ok: false as const,
        status: 400,
        error: `El % acumulado no puede ser menor al ya certificado (${previousPct}%).`,
      };
    }
    const periodPct = roundPct(currentPct - previousPct);
    if (periodPct <= 0) continue;
    const amount = round2(((costs.get(item.budgetItemId) ?? 0) * periodPct) / 100);
    lines.push({
      budgetItemId: item.budgetItemId,
      previousPct,
      currentPct,
      periodPct,
      amount,
    });
  }
  if (lines.length === 0) {
    return {
      ok: false as const,
      status: 400,
      error: "Agregá al menos una partida con avance nuevo en el período.",
    };
  }

  const retentionPct = roundPct(
    Math.max(0, Math.min(100, Number(input.retentionPct) || 0)),
  );
  const grossAmount = round2(lines.reduce((sum, line) => sum + line.amount, 0));
  const retentionAmount = round2((grossAmount * retentionPct) / 100);
  const netAmount = round2(grossAmount - retentionAmount);

  const cert = await prisma.$transaction(async (tx) => {
    const last = await tx.certification.findFirst({
      where: { projectId: resolved.project.id, number: { startsWith: "CERT-" } },
      orderBy: { number: "desc" },
      select: { number: true },
    });
    const seq = last ? Number(last.number.replace("CERT-", "")) + 1 : 1;
    const number = `CERT-${String(Number.isFinite(seq) && seq > 0 ? seq : 1).padStart(4, "0")}`;
    return tx.certification.create({
      data: {
        projectId: resolved.project.id,
        number,
        periodStart,
        periodEnd,
        status: "DRAFT",
        notes: text(input.notes) || null,
        grossAmount,
        retentionPct,
        retentionAmount,
        netAmount,
        items: { create: lines },
      },
      select: { id: true, number: true, netAmount: true },
    });
  });

  return {
    ok: true as const,
    certification: {
      id: cert.id,
      number: cert.number,
      status: "DRAFT",
      netAmount: num(cert.netAmount),
      project: { id: resolved.project.id, code: resolved.project.code, name: resolved.project.name },
    },
  };
}
