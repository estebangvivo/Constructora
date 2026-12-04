import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { handleTelegramUpdate } from "@/features/telegram/lib/handle-update";
import {
  isTelegramConfigured,
  isValidTelegramWebhookSecret,
} from "@/features/telegram/lib/webhook-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

function isUniqueConstraint(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: string }).code === "P2002"
  );
}

export async function POST(request: Request) {
  if (!isTelegramConfigured() || !process.env.TELEGRAM_WEBHOOK_SECRET?.trim()) {
    return NextResponse.json({ ok: false }, { status: 503 });
  }
  if (
    !isValidTelegramWebhookSecret(
      request.headers.get("x-telegram-bot-api-secret-token"),
    )
  ) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  const update = (await request.json().catch(() => null)) as {
    update_id?: number;
  } | null;
  if (!update || typeof update.update_id !== "number") {
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  const updateId = String(update.update_id);
  try {
    await prisma.telegramProcessedUpdate.create({ data: { updateId } });
  } catch (error) {
    if (isUniqueConstraint(error)) {
      return NextResponse.json({ ok: true });
    }
    console.error("telegram update log", error);
    return NextResponse.json({ ok: false }, { status: 500 });
  }

  try {
    await prisma.telegramProcessedUpdate.deleteMany({
      where: {
        createdAt: { lt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) },
      },
    });
    await handleTelegramUpdate(update);
  } catch (error) {
    console.error("telegram webhook", error);
    await prisma.telegramProcessedUpdate
      .delete({ where: { updateId } })
      .catch(() => {});
    return NextResponse.json({ ok: false }, { status: 500 });
  }

  return NextResponse.json({ ok: true });
}
