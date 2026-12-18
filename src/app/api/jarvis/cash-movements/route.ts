import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";
import { authenticateJarvis } from "@/features/jarvis/lib/auth";
import {
  parseCashDirection,
  postJarvisCashMovement,
  readIdempotencyKey,
} from "@/features/jarvis/lib/cash-api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Anota un ingreso o egreso en la caja diaria abierta.
 * Authorization: Bearer <token>
 * Idempotency-Key opcional: reintentar la misma clave no duplica el movimiento.
 *
 * { "direction": "INCOME", "amount": 15000, "description": "certificación marzo", "currency": "ARS", "project": "Casa Gomez", "budgetItem": "01.01" }
 * project o projectId son opcionales. En un egreso imputan una orden de pago; en un ingreso, un recibo.
 * En un egreso, si la obra tiene varias partidas y no viene budgetItem, responde 409 con la lista.
 * En un ingreso, si la obra tiene partidas, responde 409 con askAssignBudgetItem para que Jarvis pregunte.
 * skipBudgetItem: true guarda ese recibo sin partida.
 */
export async function POST(request: Request) {
  const auth = await authenticateJarvis(request);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, error: auth.error }, { status: 401 });
  }
  const actor = auth.actor;

  const idempotencyKey = readIdempotencyKey(request);
  if (idempotencyKey === "invalid") {
    return NextResponse.json(
      { ok: false, error: "Idempotency-Key inválida." },
      { status: 400 },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: "El cuerpo no es JSON." }, { status: 400 });
  }
  if (!body || typeof body !== "object") {
    return NextResponse.json({ ok: false, error: "El cuerpo no es JSON." }, { status: 400 });
  }

  const record = body as Record<string, unknown>;
  const direction = parseCashDirection(record.direction);
  if (!direction) {
    return NextResponse.json(
      { ok: false, error: "direction tiene que ser INCOME o EXPENSE." },
      { status: 400 },
    );
  }
  const amount = typeof record.amount === "number" ? record.amount : Number(record.amount);
  if (!Number.isFinite(amount)) {
    return NextResponse.json({ ok: false, error: "El monto no es válido." }, { status: 400 });
  }
  const description = typeof record.description === "string" ? record.description : "";
  const currency = typeof record.currency === "string" ? record.currency : "ARS";
  const projectId = typeof record.projectId === "string" ? record.projectId : null;
  const project = typeof record.project === "string" ? record.project : null;
  const budgetItemId = typeof record.budgetItemId === "string" ? record.budgetItemId : null;
  const budgetItem = typeof record.budgetItem === "string" ? record.budgetItem : null;
  const skipBudgetItem = record.skipBudgetItem === true || record.skipBudgetItem === "true";

  try {
    const result = await postJarvisCashMovement({
      actor,
      direction,
      amount,
      description,
      currency,
      idempotencyKey,
      projectId,
      project,
      budgetItemId,
      budgetItem,
      skipBudgetItem,
    });
    if (!result.ok) {
      return NextResponse.json(
        {
          ok: false,
          error: result.error,
          ...("projects" in result && result.projects
            ? { projects: result.projects }
            : {}),
          ...("budgetItems" in result && result.budgetItems
            ? { budgetItems: result.budgetItems }
            : {}),
          ...("askAssignBudgetItem" in result && result.askAssignBudgetItem
            ? { askAssignBudgetItem: true }
            : {}),
        },
        { status: result.status },
      );
    }
    revalidatePath("/treasury");
    revalidatePath("/treasury/cash");
    revalidatePath("/treasury/payment-orders");
    revalidatePath("/treasury/receipts");
    revalidatePath(`/treasury/cash/sessions/${result.movement.sessionId}`);
    if (result.paymentOrder) {
      revalidatePath(`/treasury/payment-orders/${result.paymentOrder.id}`);
    }
    if (result.receipt) {
      revalidatePath(`/treasury/receipts/${result.receipt.id}`);
    }
    if (result.project) {
      revalidatePath(`/projects/${result.project.id}`);
    }
    return NextResponse.json({
      ok: true,
      replayed: result.replayed,
      movement: result.movement,
      project: result.project,
      paymentOrder: result.paymentOrder,
      receipt: result.receipt,
    });
  } catch (error) {
    console.error("jarvis cash movement", error);
    return NextResponse.json(
      { ok: false, error: "No se pudo registrar el movimiento." },
      { status: 500 },
    );
  }
}
