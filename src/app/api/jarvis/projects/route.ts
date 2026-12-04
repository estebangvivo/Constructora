import { NextResponse } from "next/server";
import { authenticateJarvis } from "@/features/jarvis/lib/auth";
import { listOpenProjects } from "@/features/jarvis/lib/projects";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Obras abiertas de la organización del token. Authorization: Bearer <token> */
export async function GET(request: Request) {
  const actor = await authenticateJarvis(request);
  if (!actor) {
    return NextResponse.json({ ok: false, error: "No autorizado." }, { status: 401 });
  }

  const projects = await listOpenProjects(actor.organizationId);
  return NextResponse.json({ ok: true, projects });
}
