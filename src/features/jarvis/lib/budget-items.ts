import { prisma } from "@/lib/prisma";

export type BudgetItemChoice = {
  id: string;
  code: string;
  description: string;
};

function fold(value: string) {
  return value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export async function listBudgetItemChoices(projectId: string) {
  const budget = await prisma.budget.findFirst({
    where: { projectId },
    orderBy: { version: "desc" },
    select: {
      id: true,
      name: true,
      status: true,
      currency: true,
      items: {
        select: { id: true, code: true, description: true },
        orderBy: { code: "asc" },
      },
    },
  });
  return budget;
}

export async function resolveBudgetItem(
  projectId: string,
  input: { budgetItemId?: string | null; budgetItem?: string | null },
): Promise<
  | { ok: true; budgetItemId: string | null }
  | {
      ok: false;
      status: number;
      error: string;
      budgetItems?: BudgetItemChoice[];
    }
> {
  const budget = await listBudgetItemChoices(projectId);
  const items = budget?.items ?? [];
  const budgetItemId = input.budgetItemId?.trim() ?? "";
  const query = input.budgetItem?.trim() ?? "";

  if (budgetItemId) {
    const found = items.find((item) => item.id === budgetItemId);
    if (!found) {
      return { ok: false, status: 404, error: "Esa partida no está en el presupuesto." };
    }
    return { ok: true, budgetItemId: found.id };
  }

  if (query) {
    const needle = fold(query);
    const byCode = items.filter((item) => fold(item.code) === needle);
    const exact =
      byCode.length > 0
        ? byCode
        : items.filter((item) => fold(item.description) === needle);
    if (exact.length === 1) return { ok: true, budgetItemId: exact[0].id };
    if (exact.length > 1) {
      return {
        ok: false,
        status: 409,
        error: "Hay más de una partida con ese nombre.",
        budgetItems: exact,
      };
    }
    if (needle.length >= 2) {
      const partial = items.filter(
        (item) =>
          fold(item.description).includes(needle) || fold(item.code).includes(needle),
      );
      if (partial.length === 1) return { ok: true, budgetItemId: partial[0].id };
      if (partial.length > 1) {
        return {
          ok: false,
          status: 409,
          error: "Hay más de una partida que coincide. Elegí el código.",
          budgetItems: partial,
        };
      }
    }
    return { ok: false, status: 404, error: "No encontré esa partida." };
  }

  if (items.length === 0) return { ok: true, budgetItemId: null };
  if (items.length === 1) return { ok: true, budgetItemId: items[0].id };
  return {
    ok: false,
    status: 409,
    error: "La obra tiene varias partidas. Elegí a cuál imputar el movimiento.",
    budgetItems: items,
  };
}

/** Recibo: la partida es opcional. Solo se resuelve si el pedido nombra una. */
export async function resolveOptionalBudgetItem(
  projectId: string,
  input: { budgetItemId?: string | null; budgetItem?: string | null },
) {
  const budgetItemId = input.budgetItemId?.trim() ?? "";
  const query = input.budgetItem?.trim() ?? "";
  if (!budgetItemId && !query) return { ok: true as const, budgetItemId: null };
  return resolveBudgetItem(projectId, input);
}
