import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";
import { authenticateJarvis } from "@/features/jarvis/lib/auth";
import { jarvisError, readJson } from "@/features/jarvis/lib/http";
import {
  createJarvisParty,
  listJarvisParties,
  updateJarvisParty,
} from "@/features/jarvis/lib/parties";
import { text } from "@/features/jarvis/lib/text";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const KIND = "supplier" as const;

export async function GET(request: Request) {
  const auth = await authenticateJarvis(request);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, error: auth.error }, { status: 401 });
  }
  const q = new URL(request.url).searchParams.get("q");
  const parties = await listJarvisParties(auth.actor.organizationId, KIND, q);
  return NextResponse.json({ ok: true, count: parties.length, suppliers: parties });
}

export async function POST(request: Request) {
  const auth = await authenticateJarvis(request);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, error: auth.error }, { status: 401 });
  }
  const body = await readJson(request);
  if (!body) {
    return NextResponse.json({ ok: false, error: "El cuerpo no es JSON." }, { status: 400 });
  }
  const result = await createJarvisParty(auth.actor.organizationId, KIND, body);
  if (!result.ok) return jarvisError(result);
  revalidatePath("/suppliers");
  return NextResponse.json({ ok: true, supplier: result.party });
}

export async function PATCH(request: Request) {
  const auth = await authenticateJarvis(request);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, error: auth.error }, { status: 401 });
  }
  const body = await readJson(request);
  if (!body) {
    return NextResponse.json({ ok: false, error: "El cuerpo no es JSON." }, { status: 400 });
  }
  const id = text(body.id);
  if (!id) {
    return NextResponse.json(
      { ok: false, error: "Indicá el proveedor a editar.", missing: ["id"] },
      { status: 400 },
    );
  }
  const result = await updateJarvisParty(auth.actor.organizationId, KIND, id, body);
  if (!result.ok) return jarvisError(result);
  revalidatePath("/suppliers");
  return NextResponse.json({ ok: true, supplier: result.party });
}
