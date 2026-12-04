"use server";

import { randomBytes } from "crypto";
import { requireSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { userCanUseTelegramPurchases } from "@/features/telegram/lib/accessible-projects";
import { isTelegramConfigured } from "@/features/telegram/lib/webhook-auth";
import {
  getTelegramLinkView,
  type TelegramLinkView,
} from "@/features/telegram/queries/link-status";
import { deletePendingTelegramFile } from "@/features/telegram/lib/pending-file";

export type TelegramLinkActionResult =
  | { ok: true; view: TelegramLinkView }
  | { ok: false; error: string };

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_TTL_MS = 30 * 60 * 1000;

function newLinkCode(): string {
  const bytes = randomBytes(8);
  return Array.from(bytes, (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join(
    "",
  );
}

async function assertCanLink() {
  const session = await requireSession();
  if (!(await userCanUseTelegramPurchases(session.user.id))) {
    return {
      session,
      error: "Hace falta rol Admin, Dirección o Residente para cargar compras.",
    } as const;
  }
  if (!isTelegramConfigured()) {
    return {
      session,
      error:
        "El bot de Telegram no está configurado en el servidor (TELEGRAM_BOT_TOKEN).",
    } as const;
  }
  return { session, error: null } as const;
}

export async function createTelegramLinkCode(): Promise<TelegramLinkActionResult> {
  try {
    const gate = await assertCanLink();
    if (gate.error) return { ok: false, error: gate.error };

    let code = newLinkCode();
    for (let attempt = 0; attempt < 3; attempt++) {
      const taken = await prisma.user.findFirst({
        where: { telegramLinkCode: code },
        select: { id: true },
      });
      if (!taken || taken.id === gate.session.user.id) break;
      code = newLinkCode();
    }

    await prisma.user.update({
      where: { id: gate.session.user.id },
      data: {
        telegramLinkCode: code,
        telegramLinkExpiresAt: new Date(Date.now() + CODE_TTL_MS),
      },
    });

    return { ok: true, view: await getTelegramLinkView(gate.session.user.id) };
  } catch (error) {
    console.error("createTelegramLinkCode", error);
    return {
      ok: false,
      error: error instanceof Error ? error.message : "No se pudo generar el código.",
    };
  }
}

export async function unlinkTelegram(): Promise<TelegramLinkActionResult> {
  try {
    const session = await requireSession();
    const pending = await prisma.telegramPendingUpload.findUnique({
      where: { userId: session.user.id },
    });
    if (pending) {
      await deletePendingTelegramFile(pending.relativePath).catch(() => {});
      await prisma.telegramPendingUpload.delete({
        where: { userId: session.user.id },
      });
    }
    await prisma.user.update({
      where: { id: session.user.id },
      data: {
        telegramChatId: null,
        telegramUsername: null,
        telegramLinkCode: null,
        telegramLinkExpiresAt: null,
      },
    });
    return { ok: true, view: await getTelegramLinkView(session.user.id) };
  } catch (error) {
    console.error("unlinkTelegram", error);
    return {
      ok: false,
      error: error instanceof Error ? error.message : "No se pudo desvincular.",
    };
  }
}
