import { prisma } from "@/lib/prisma";
import { normalizeCurrency } from "@/config/currencies";
import { resolveJarvisProject } from "@/features/jarvis/lib/projects";
import { text } from "@/features/jarvis/lib/text";
import type { JarvisActor } from "@/features/jarvis/lib/auth";

type ItemInput = {
  code?: unknown;
  description?: unknown;
  quantity?: unknown;
  unit?: unknown;
  unitCost?: unknown;
  currency?: unknown;
};

function readItem(raw: ItemInput, fallbackCurrency: string) {
  const code = text(raw.code);
  const description = text(raw.description);
  const unit = text(raw.unit) || "u";
  const quantity = typeof raw.quantity === "number" ? raw.quantity : Number(raw.quantity);
  const unitCost = typeof raw.unitCost === "number" ? raw.unitCost : Number(raw.unitCost);
  if (!code || !description) {
    throw new Error("Cada partida necesita código y descripción.");
  }
  if (!Number.isFinite(quantity) || quantity < 0) {
    throw new Error(`La cantidad de ${code} no es válida.`);
  }
  if (!Number.isFinite(unitCost) || unitCost < 0) {
    throw new Error(`El costo unitario de ${code} no es válido.`);
  }
  return {
    code,
    description,
    unit,
    quantity,
    unitCost,
    totalCost: Number((quantity * unitCost).toFixed(2)),
    currency: normalizeCurrency(text(raw.currency) || fallbackCurrency),
  };
}

export async function saveJarvisBudget(
  actor: JarvisActor,
  input: {
    project?: unknown;
    projectId?: unknown;
    name?: unknown;
    currency?: unknown;
    items?: unknown;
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
      error: "Indicá la obra del presupuesto.",
      missing: ["project"],
    };
  }
  if (!resolved.ok) return resolved;

  const rawItems = Array.isArray(input.items) ? input.items : [];
  if (rawItems.length === 0) {
    return {
      ok: false as const,
      status: 400,
      error: "Pasame al menos una partida: código, descripción, cantidad, unidad y costo unitario.",
      missing: ["items"],
    };
  }

  const project = await prisma.project.findFirst({
    where: { id: resolved.project.id, organizationId: actor.organizationId, deletedAt: null },
    select: { id: true, currency: true },
  });
  if (!project) return { ok: false as const, status: 404, error: "Obra no encontrada." };

  const currency = normalizeCurrency(text(input.currency) || project.currency || "ARS");
  let items;
  try {
    items = rawItems.map((item) =>
      readItem((item ?? {}) as ItemInput, currency),
    );
  } catch (error) {
    return {
      ok: false as const,
      status: 400,
      error: error instanceof Error ? error.message : "Partida inválida.",
    };
  }

  const existing = await prisma.budget.findFirst({
    where: { projectId: project.id },
    orderBy: { version: "desc" },
    select: { id: true, status: true, name: true },
  });
  if (existing?.status === "LOCKED") {
    return { ok: false as const, status: 409, error: "El presupuesto está cerrado." };
  }

  if (!existing) {
    const name = text(input.name) || "Presupuesto";
    const budget = await prisma.budget.create({
      data: {
        projectId: project.id,
        name,
        version: 1,
        status: "DRAFT",
        currency,
        items: {
          create: items.map((item, index) => ({ ...item, sortOrder: index })),
        },
      },
      select: { id: true, name: true },
    });
    return {
      ok: true as const,
      budgetId: budget.id,
      name: budget.name,
      created: true,
      items: items.map((item) => ({ code: item.code, description: item.description })),
    };
  }

  const current = await prisma.budgetItem.findMany({
    where: { budgetId: existing.id },
    select: { id: true, code: true, sortOrder: true },
  });
  const byCode = new Map(current.map((item) => [item.code.toLowerCase(), item]));
  let sort = current.reduce((max, item) => Math.max(max, item.sortOrder), -1);

  for (const item of items) {
    const prior = byCode.get(item.code.toLowerCase());
    if (prior) {
      await prisma.budgetItem.update({ where: { id: prior.id }, data: item });
    } else {
      sort += 1;
      await prisma.budgetItem.create({
        data: { budgetId: existing.id, ...item, sortOrder: sort },
      });
    }
  }

  if (text(input.name)) {
    await prisma.budget.update({
      where: { id: existing.id },
      data: { name: text(input.name) },
    });
  }

  return {
    ok: true as const,
    budgetId: existing.id,
    name: text(input.name) || existing.name,
    created: false,
    items: items.map((item) => ({ code: item.code, description: item.description })),
  };
}
