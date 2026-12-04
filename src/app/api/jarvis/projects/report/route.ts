import { NextResponse } from "next/server";
import { authenticateJarvis } from "@/features/jarvis/lib/auth";
import { readJarvisProjectReport } from "@/features/jarvis/lib/project-report";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Informe de una obra para Jarvis.
 * Authorization: Bearer <token>
 * GET /api/jarvis/projects/report?project=Casa%20Gomez
 * GET /api/jarvis/projects/report?projectId=<id>
 *
 * Incluye avance, saldo por cobrar, saldo por pagar, presupuesto,
 * certificaciones, partes diarios y órdenes de cambio.
 */
export async function GET(request: Request) {
  const auth = await authenticateJarvis(request);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, error: auth.error }, { status: 401 });
  }

  const url = new URL(request.url);
  try {
    const result = await readJarvisProjectReport(auth.actor.organizationId, {
      projectId: url.searchParams.get("projectId"),
      project: url.searchParams.get("project"),
    });
    if (!result.ok) {
      return NextResponse.json(
        {
          ok: false,
          error: result.error,
          ...("projects" in result && result.projects
            ? { projects: result.projects }
            : {}),
        },
        { status: result.status },
      );
    }
    return NextResponse.json({ ok: true, report: result.report });
  } catch (error) {
    console.error("jarvis project report", error);
    return NextResponse.json(
      { ok: false, error: "No se pudo armar el informe." },
      { status: 500 },
    );
  }
}
