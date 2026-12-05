import { NextResponse } from "next/server";
import { authenticateJarvis } from "@/features/jarvis/lib/auth";
import { listBudgetItemChoices } from "@/features/jarvis/lib/budget-items";
import { resolveJarvisProject } from "@/features/jarvis/lib/projects";
import { jarvisError } from "@/features/jarvis/lib/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Partidas del presupuesto vigente de una obra. GET ?project= o ?projectId= */
export async function GET(request: Request) {
  const auth = await authenticateJarvis(request);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, error: auth.error }, { status: 401 });
  }
  const url = new URL(request.url);
  const resolved = await resolveJarvisProject(auth.actor.organizationId, {
    projectId: url.searchParams.get("projectId"),
    project: url.searchParams.get("project"),
  });
  if (!resolved) {
    return NextResponse.json(
      { ok: false, error: "Indicá la obra.", missing: ["project"] },
      { status: 400 },
    );
  }
  if (!resolved.ok) return jarvisError(resolved);
  const budget = await listBudgetItemChoices(resolved.project.id);
  return NextResponse.json({
    ok: true,
    project: {
      id: resolved.project.id,
      code: resolved.project.code,
      name: resolved.project.name,
    },
    budget: budget
      ? { id: budget.id, name: budget.name, status: budget.status, currency: budget.currency }
      : null,
    budgetItems: budget?.items ?? [],
  });
}
