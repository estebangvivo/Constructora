import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";
import { authenticateJarvis } from "@/features/jarvis/lib/auth";
import { createJarvisCertification } from "@/features/jarvis/lib/certification-write";
import { jarvisError, readJson } from "@/features/jarvis/lib/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Crea una certificación en borrador.
 * { project, periodStart, periodEnd, retentionPct?, lines: [{ budgetItem, currentPct }] }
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
  const result = await createJarvisCertification(auth.actor, body);
  if (!result.ok) return jarvisError(result);
  revalidatePath(`/projects/${result.certification.project.id}`);
  return NextResponse.json({ ok: true, certification: result.certification });
}
