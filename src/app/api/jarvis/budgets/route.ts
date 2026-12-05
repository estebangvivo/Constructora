import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";
import { authenticateJarvis } from "@/features/jarvis/lib/auth";
import { saveJarvisBudget } from "@/features/jarvis/lib/budget-write";
import { jarvisError, readJson } from "@/features/jarvis/lib/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Crea el presupuesto de una obra, o agrega y actualiza partidas si ya existe.
 * { project, name?, items: [{ code, description, quantity, unit, unitCost }] }
 */
export async function POST(request: Request) {
  const auth = await authenticateJarvis(request);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, error: auth.error }, { status: 401 });
  }
  const body = await readJson(request);
  if (!body) {
    return NextResponse.json({ ok: false, error: "El cuerpo no es JSON." }, { status: 400 });
  }
  const result = await saveJarvisBudget(auth.actor, body);
  if (!result.ok) return jarvisError(result);
  revalidatePath("/projects");
  return NextResponse.json({ ok: true, budget: result });
}
