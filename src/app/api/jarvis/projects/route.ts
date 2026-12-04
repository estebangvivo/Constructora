import { NextResponse } from "next/server";
import { authenticateJarvis } from "@/features/jarvis/lib/auth";
import {
  listJarvisProjects,
  parseProjectScope,
} from "@/features/jarvis/lib/projects";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Lista las obras de la organización del token.
 * Authorization: Bearer <token>
 * GET /api/jarvis/projects?scope=open|closed|all
 * scope por defecto: open (borrador, activa, en pausa).
 */
export async function GET(request: Request) {
  const actor = await authenticateJarvis(request);
  if (!actor) {
    return NextResponse.json({ ok: false, error: "No autorizado." }, { status: 401 });
  }

  const scope = parseProjectScope(new URL(request.url).searchParams.get("scope"));
  if (scope === "invalid") {
    return NextResponse.json(
      { ok: false, error: "scope tiene que ser open, closed o all." },
      { status: 400 },
    );
  }

  const projects = await listJarvisProjects(actor.organizationId, scope);
  return NextResponse.json({ ok: true, scope, count: projects.length, projects });
}
