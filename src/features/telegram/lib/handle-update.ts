import { prisma } from "@/lib/prisma";
import {
  formatProjectLines,
  listTelegramProjects,
} from "@/features/telegram/lib/accessible-projects";
import { clearDialog, handleUserTurn } from "@/features/telegram/lib/converse";
import { BOT_HELP } from "@/features/telegram/lib/interpret";
import {
  deletePendingTelegramFile,
  writePendingTelegramFile,
} from "@/features/telegram/lib/pending-file";
import {
  downloadTelegramFile,
  sendTelegramMessage,
} from "@/features/telegram/lib/telegram-api";

const PENDING_MS = 2 * 60 * 60 * 1000;

const HELP = BOT_HELP;

type TgChat = { id: number; type?: string; username?: string };
type TgUser = { id: number; username?: string };
type TgPhoto = { file_id: string };
type TgDocument = {
  file_id: string;
  file_name?: string;
  mime_type?: string;
};
type TgMessage = {
  message_id?: number;
  chat: TgChat;
  from?: TgUser;
  text?: string;
  caption?: string;
  photo?: TgPhoto[];
  document?: TgDocument;
};

export type TelegramUpdate = {
  update_id?: number;
  message?: TgMessage;
};

type LinkedUser = { id: string; email: string };

function maskEmail(email: string) {
  const [name, domain] = email.split("@");
  if (!name || !domain) return "tu cuenta";
  return `${name.slice(0, 1)}***@${domain}`;
}

function parseCommand(text: string): { name: string; arg: string } | null {
  const match = text
    .trim()
    .match(/^\/([a-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]+))?$/i);
  if (!match) return null;
  return { name: match[1].toLowerCase(), arg: (match[2] ?? "").trim() };
}

function normalizeLinkCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
}

async function reply(chatId: number, text: string) {
  try {
    await sendTelegramMessage(chatId, text);
  } catch (error) {
    console.error("telegram reply", error);
  }
}

export async function handleTelegramUpdate(update: TelegramUpdate): Promise<void> {
  const message = update.message;
  if (!message?.chat || message.chat.type !== "private") {
    if (message?.chat) {
      await reply(
        message.chat.id,
        "Escribime al chat privado del bot para cargar datos.",
      );
    }
    return;
  }

  const chatId = message.chat.id;
  const text = message.text?.trim() ?? "";
  const command = text ? parseCommand(text) : null;

  if (command?.name === "start" || command?.name === "vincular") {
    await linkChat(message, command.arg);
    return;
  }

  const user = await findLinkedUser(chatId);
  if (!user) {
    await reply(
      chatId,
      "Este Telegram no está vinculado.\n\nEn SimpleObra, Inicio → Telegram, generá un código y mandame /vincular CODIGO.",
    );
    return;
  }

  if (command?.name === "ayuda" || command?.name === "help") {
    await reply(chatId, HELP);
    return;
  }
  if (command?.name === "cancelar") {
    await clearDialog(user.id);
    await clearPending(user.id);
    await reply(chatId, "Listo, cancelé lo que estábamos cargando.");
    return;
  }
  if (command?.name === "desvincular") {
    await unlinkChat(user.id, chatId);
    return;
  }
  if (command?.name === "obras") {
    await sendProjectList(user.id, chatId);
    return;
  }
  if (command) {
    await reply(chatId, `No conozco /${command.name}.\n\n${HELP}`);
    return;
  }

  const attachment = readAttachment(message);
  if (attachment?.kind === "invalid") {
    await reply(chatId, "Mandame la factura como foto o como PDF.");
    return;
  }

  if (attachment?.kind === "file") {
    await receiveFile({
      user,
      chatId,
      fileId: attachment.fileId,
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      caption: message.caption ?? "",
    });
    return;
  }

  if (text) {
    await answerTurn(user.id, chatId, text);
    return;
  }

  await reply(chatId, HELP);
}

async function findLinkedUser(chatId: number): Promise<LinkedUser | null> {
  return prisma.user.findFirst({
    where: { telegramChatId: String(chatId), isActive: true },
    select: { id: true, email: true },
  });
}

async function linkChat(message: TgMessage, rawCode: string) {
  const chatId = message.chat.id;
  const code = normalizeLinkCode(rawCode);
  if (!code) {
    const linked = await findLinkedUser(chatId);
    await reply(
      chatId,
      linked
        ? `Ya estás vinculado a ${maskEmail(linked.email)}.\n\n${HELP}`
        : `Para vincular tu usuario, en SimpleObra → Inicio generá un código y mandame:\n/vincular CODIGO`,
    );
    return;
  }
  if (code.length < 6) {
    await reply(chatId, "El código no es válido. Generá uno en SimpleObra → Inicio.");
    return;
  }

  const user = await prisma.user.findFirst({
    where: {
      telegramLinkCode: code,
      telegramLinkExpiresAt: { gt: new Date() },
      isActive: true,
    },
    select: { id: true, email: true },
  });
  if (!user) {
    await reply(
      chatId,
      "Ese código venció o no existe. Generá otro en SimpleObra → Inicio.",
    );
    return;
  }

  const taken = await prisma.user.findFirst({
    where: { telegramChatId: String(chatId), NOT: { id: user.id } },
    select: { id: true },
  });
  if (taken) {
    await reply(
      chatId,
      "Este Telegram ya está vinculado a otra cuenta. Entrá con esa cuenta y desvinculalo, o mandá /desvincular si el chat es de esa cuenta.",
    );
    return;
  }

  await prisma.user.update({
    where: { id: user.id },
    data: {
      telegramChatId: String(chatId),
      telegramUsername: message.from?.username ?? null,
      telegramLinkCode: null,
      telegramLinkExpiresAt: null,
    },
  });
  await reply(
    chatId,
    `Listo. Este chat quedó vinculado a ${maskEmail(user.email)}.\n\n${HELP}`,
  );
}

async function unlinkChat(userId: string, chatId: number) {
  await clearDialog(userId);
  await clearPending(userId);
  await prisma.user.update({
    where: { id: userId },
    data: { telegramChatId: null, telegramUsername: null },
  });
  await reply(
    chatId,
    "Listo, desvinculé este Telegram. Para volver a usarlo, generá un código nuevo en SimpleObra.",
  );
}

async function sendProjectList(userId: string, chatId: number) {
  const projects = await listTelegramProjects(userId);
  if (projects.length === 0) {
    await reply(
      chatId,
      "No tenés obras para cargar compras. Hace falta rol Admin, Dirección o Residente en la empresa.",
    );
    return;
  }
  await reply(
    chatId,
    `Obras:\n${formatProjectLines(projects)}\n\nUsá el nombre o el código en el mensaje. /ayuda lista cobros, pagos, avance y el resto.`,
  );
}

function readAttachment(
  message: TgMessage,
):
  | { kind: "file"; fileId: string; fileName: string; mimeType: string }
  | { kind: "invalid" }
  | null {
  if (message.document) {
    const name = message.document.file_name || "archivo";
    const mime = message.document.mime_type || "application/octet-stream";
    return {
      kind: "file",
      fileId: message.document.file_id,
      fileName: name,
      mimeType: mime,
    };
  }
  const photo = message.photo?.[message.photo.length - 1];
  if (!photo) return null;
  return {
    kind: "file",
    fileId: photo.file_id,
    fileName: "factura-telegram.jpg",
    mimeType: "image/jpeg",
  };
}

async function receiveFile(input: {
  user: LinkedUser;
  chatId: number;
  fileId: string;
  fileName: string;
  mimeType: string;
  caption: string;
}) {
  let downloaded: { buffer: Buffer; filePath: string };
  try {
    downloaded = await downloadTelegramFile(input.fileId);
  } catch (error) {
    console.error("telegram download", error);
    await reply(
      input.chatId,
      "No pude bajar la foto. Si pesa más de 20 MB, comprímela o mandala como PDF.",
    );
    return;
  }

  const extension =
    downloaded.filePath.split(".").pop() ||
    (input.mimeType === "application/pdf" ? "pdf" : "jpg");
  await storePending({
    userId: input.user.id,
    chatId: input.chatId,
    buffer: downloaded.buffer,
    extension,
    fileName: input.fileName,
    mimeType: input.mimeType,
  });
  await answerTurn(input.user.id, input.chatId, input.caption);
}

async function answerTurn(userId: string, chatId: number, text: string) {
  const pending = await prisma.telegramPendingUpload.findUnique({
    where: { userId },
  });
  const hasFile = Boolean(pending && pending.expiresAt.getTime() > Date.now());
  const result = await handleUserTurn({ userId, text, hasFile });
  if (result.clearFile) await clearPending(userId);
  await reply(chatId, result.reply);
}

async function storePending(input: {
  userId: string;
  chatId: number;
  buffer: Buffer;
  extension: string;
  fileName: string;
  mimeType: string;
}) {
  await clearPending(input.userId);
  const relativePath = await writePendingTelegramFile({
    userId: input.userId,
    buffer: input.buffer,
    extension: input.extension,
  });
  await prisma.telegramPendingUpload.create({
    data: {
      userId: input.userId,
      chatId: String(input.chatId),
      relativePath,
      fileName: input.fileName,
      mimeType: input.mimeType,
      expiresAt: new Date(Date.now() + PENDING_MS),
    },
  });
}

async function clearPending(userId: string) {
  const existing = await prisma.telegramPendingUpload.findUnique({
    where: { userId },
  });
  if (!existing) return;
  await deletePendingTelegramFile(existing.relativePath).catch((error) => {
    console.warn("telegram pending delete", error);
  });
  await prisma.telegramPendingUpload.delete({ where: { userId } }).catch(() => {
    /* otra petición ya lo borró */
  });
}
