import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";
import { authenticateJarvis } from "@/features/jarvis/lib/auth";
import { jarvisError } from "@/features/jarvis/lib/http";
import { uploadJarvisPurchaseInvoice } from "@/features/jarvis/lib/purchase-invoice-write";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Sube una factura de compra (PDF o imagen) y la deja en borrador.
 * multipart: file, project o projectId.
 */
export async function POST(request: Request) {
  const auth = await authenticateJarvis(request);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, error: auth.error }, { status: 401 });
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json(
      { ok: false, error: "Mandá la factura como archivo (multipart)." },
      { status: 400 },
    );
  }

  const file = form.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json(
      { ok: false, error: "Falta el archivo de la factura.", missing: ["file"] },
      { status: 400 },
    );
  }
  const project = typeof form.get("project") === "string" ? String(form.get("project")) : null;
  const projectId = typeof form.get("projectId") === "string" ? String(form.get("projectId")) : null;

  try {
    const result = await uploadJarvisPurchaseInvoice(auth.actor, {
      project,
      projectId,
      file,
    });
    if (!result.ok) return jarvisError(result);
    revalidatePath(`/projects/${result.project.id}`);
    return NextResponse.json({
      ok: true,
      invoice: result.invoice,
      project: result.project,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "No se pudo cargar la factura.";
    return NextResponse.json({ ok: false, error: message }, { status: 400 });
  }
}
