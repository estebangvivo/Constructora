import { NextResponse } from "next/server";

export async function readJson(request: Request) {
  try {
    const body = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) return null;
    return body as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function jarvisError(
  result: {
    status: number;
    error: string;
    missing?: string[];
    optional?: string[];
    projects?: unknown;
    parties?: unknown;
    budgetItems?: unknown;
    read?: unknown;
    askAssignBudgetItem?: boolean;
  },
) {
  return NextResponse.json(
    {
      ok: false,
      error: result.error,
      ...(result.missing ? { missing: result.missing } : {}),
      ...(result.optional ? { optional: result.optional } : {}),
      ...(result.projects ? { projects: result.projects } : {}),
      ...(result.parties ? { parties: result.parties } : {}),
      ...(result.budgetItems ? { budgetItems: result.budgetItems } : {}),
      ...(result.read ? { read: result.read } : {}),
      ...(result.askAssignBudgetItem ? { askAssignBudgetItem: true } : {}),
    },
    { status: result.status },
  );
}
