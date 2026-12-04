import { prisma } from "@/lib/prisma";
import { telegramBotUsername } from "@/features/telegram/lib/webhook-auth";

export type TelegramLinkView = {
  configured: boolean;
  botUsername: string | null;
  linked: boolean;
  telegramUsername: string | null;
  code: string | null;
  expiresAtIso: string | null;
  deepLink: string | null;
};

export async function getTelegramLinkView(
  userId: string,
): Promise<TelegramLinkView> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      telegramChatId: true,
      telegramUsername: true,
      telegramLinkCode: true,
      telegramLinkExpiresAt: true,
    },
  });

  const botUsername = telegramBotUsername();
  const expires = user?.telegramLinkExpiresAt ?? null;
  const code =
    user?.telegramLinkCode && expires && expires.getTime() > Date.now()
      ? user.telegramLinkCode
      : null;

  return {
    configured: Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim()),
    botUsername,
    linked: Boolean(user?.telegramChatId),
    telegramUsername: user?.telegramUsername ?? null,
    code,
    expiresAtIso: code && expires ? expires.toISOString() : null,
    deepLink:
      code && botUsername
        ? `https://t.me/${botUsername}?start=${code}`
        : null,
  };
}
