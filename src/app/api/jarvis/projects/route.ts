import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";
import { authenticateJarvis } from "@/features/jarvis/lib/auth";
import { jarvisError, readJson } from "@/features/jarvis/lib/http";
import {
  createJarvisProject,
  updateJarvisProject,
} from "@/features/jarvis/lib/project-write";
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
  const auth = await authenticateJarvis(request);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, error: auth.error }, { status: 401 });
  }
  const actor = auth.actor;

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

/** Crea una obra. Si faltan código o nombre, responde missing para que Jarvis los pida. */
export async function POST(request: Request) {
  const auth = await authenticateJarvis(request);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, error: auth.error }, { status: 401 });
  }
  const body = await readJson(request);
  if (!body) {
    return NextResponse.json({ ok: false, error: "El cuerpo no es JSON." }, { status: 400 });
  }
  const result = await createJarvisProject(auth.actor, body);
  if (!result.ok) return jarvisError(result);
  revalidatePath("/projects");
  return NextResponse.json({ ok: true, project: result.project });
}

/** Edita una obra existente. project o projectId indican cuál. */
export async function PATCH(request: Request) {
  const auth = await authenticateJarvis(request);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, error: auth.error }, { status: 401 });
  }
  const body = await readJson(request);
  if (!body) {
    return NextResponse.json({ ok: false, error: "El cuerpo no es JSON." }, { status: 400 });
  }
  const result = await updateJarvisProject(auth.actor, body);
  if (!result.ok) return jarvisError(result);
  revalidatePath("/projects");
  revalidatePath(`/projects/${result.project.id}`);
  return NextResponse.json({ ok: true, project: result.project });
}
