import { NextResponse } from "next/server";
import { authenticateJarvis } from "@/features/jarvis/lib/auth";
import { readOpenCash } from "@/features/jarvis/lib/cash-api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Estado de la caja diaria para Jarvis.
 * Authorization: Bearer <token generado en Tesorería → Caja>
 * GET /api/jarvis/cash?currency=ARS
 */
export async function GET(request: Request) {
  const actor = await authenticateJarvis(request);
  if (!actor) {
    return NextResponse.json({ ok: false, error: "No autorizado." }, { status: 401 });
  }

  const currency = new URL(request.url).searchParams.get("currency");
  const snapshot = await readOpenCash(actor, currency);
  return NextResponse.json(snapshot);
}
