import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";
import { authenticateJarvis } from "@/features/jarvis/lib/auth";
import { readCheckFromText, type ReadCheck } from "@/features/jarvis/lib/check-read";
import { createJarvisCheckReceipt } from "@/features/jarvis/lib/check-receipt";
import { jarvisError, readJson } from "@/features/jarvis/lib/http";
import { extractTextFromInvoiceFile } from "@/features/purchases/lib/invoice-extract";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function field(form: FormData, name: string) {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
}

function override(read: ReadCheck, explicit: Partial<ReadCheck>) {
  return {
    amount: explicit.amount ?? read.amount,
    checkNumber: explicit.checkNumber || read.checkNumber,
    checkBank: explicit.checkBank || read.checkBank,
    checkIssueDate: explicit.checkIssueDate || read.checkIssueDate,
    checkDueDate: explicit.checkDueDate || read.checkDueDate,
  };
}

/**
 * Carga un recibo de cheque a partir de una foto.
 * Si falta la obra, el cliente (cuando la obra no tiene), el monto, el número o el banco,
 * no guarda nada y devuelve missing más lo que pudo leer.
 */
export async function POST(request: Request) {
  const auth = await authenticateJarvis(request);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, error: auth.error }, { status: 401 });
  }

  const contentType = request.headers.get("content-type") ?? "";
  let read: ReadCheck = {
    amount: null,
    checkNumber: null,
    checkBank: null,
    checkIssueDate: null,
    checkDueDate: null,
  };
  let project: string | null = null;
  let projectId: string | null = null;
  let client: string | null = null;
  let clientId: string | null = null;
  let budgetItem: string | null = null;
  let budgetItemId: string | null = null;
  let skipBudgetItem = false;
  let description: string | null = null;
  let currency: string | null = null;
  let file: File | null = null;

  if (contentType.includes("multipart/form-data")) {
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return NextResponse.json({ ok: false, error: "No pude leer el formulario." }, { status: 400 });
    }
    const uploaded = form.get("file");
    if (uploaded instanceof File && uploaded.size > 0) {
      file = uploaded;
      const buffer = Buffer.from(await uploaded.arrayBuffer());
      const extracted = await extractTextFromInvoiceFile(
        buffer,
        uploaded.type || "image/jpeg",
        uploaded.name || "cheque.jpg",
      );
      read = readCheckFromText(extracted.text);
    }
    const amountText = field(form, "amount");
    read = override(read, {
      amount: amountText ? Number(amountText) : null,
      checkNumber: field(form, "checkNumber") || null,
      checkBank: field(form, "checkBank") || null,
      checkIssueDate: field(form, "checkIssueDate") || null,
      checkDueDate: field(form, "checkDueDate") || null,
    });
    project = field(form, "project") || null;
    projectId = field(form, "projectId") || null;
    client = field(form, "client") || null;
    clientId = field(form, "clientId") || null;
    budgetItem = field(form, "budgetItem") || null;
    budgetItemId = field(form, "budgetItemId") || null;
    skipBudgetItem = field(form, "skipBudgetItem") === "true";
    description = field(form, "description") || null;
    currency = field(form, "currency") || null;
  } else {
    const body = await readJson(request);
    if (!body) {
      return NextResponse.json(
        { ok: false, error: "Mandá la foto del cheque o un JSON con los datos." },
        { status: 400 },
      );
    }
    const amount = typeof body.amount === "number" ? body.amount : Number(body.amount);
    read = {
      amount: Number.isFinite(amount) ? amount : null,
      checkNumber: typeof body.checkNumber === "string" ? body.checkNumber : null,
      checkBank: typeof body.checkBank === "string" ? body.checkBank : null,
      checkIssueDate: typeof body.checkIssueDate === "string" ? body.checkIssueDate : null,
      checkDueDate: typeof body.checkDueDate === "string" ? body.checkDueDate : null,
    };
    project = typeof body.project === "string" ? body.project : null;
    projectId = typeof body.projectId === "string" ? body.projectId : null;
    client = typeof body.client === "string" ? body.client : null;
    clientId = typeof body.clientId === "string" ? body.clientId : null;
    budgetItem = typeof body.budgetItem === "string" ? body.budgetItem : null;
    budgetItemId = typeof body.budgetItemId === "string" ? body.budgetItemId : null;
    skipBudgetItem = body.skipBudgetItem === true || body.skipBudgetItem === "true";
    description = typeof body.description === "string" ? body.description : null;
    currency = typeof body.currency === "string" ? body.currency : null;
  }

  try {
    const result = await createJarvisCheckReceipt(auth.actor, {
      ...read,
      project,
      projectId,
      client,
      clientId,
      budgetItem,
      budgetItemId,
      skipBudgetItem,
      description,
      currency,
      file,
    });
    if (!result.ok) return jarvisError(result);
    revalidatePath("/treasury/receipts");
    revalidatePath("/treasury/checks");
    revalidatePath(`/projects/${result.project.id}`);
    revalidatePath(`/treasury/receipts/${result.receipt.id}`);
    return NextResponse.json({
      ok: true,
      receipt: result.receipt,
      project: result.project,
      client: result.client,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "No se pudo cargar el cheque.";
    const status = /ya está en cartera/i.test(message) ? 409 : 400;
    return NextResponse.json({ ok: false, error: message }, { status });
  }
}
