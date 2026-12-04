import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { createDraftPurchaseInvoice } from "@/features/purchases/lib/create-draft-invoice";
import { formatPurchaseMoney } from "@/features/purchases/lib/labels";
import {
  formatProjectLines,
  listTelegramProjects,
  type AccessibleProject,
} from "@/features/telegram/lib/accessible-projects";
import { matchProjects } from "@/features/telegram/lib/match-projects";
import {
  deletePendingTelegramFile,
  readPendingTelegramFile,
  writePendingTelegramFile,
} from "@/features/telegram/lib/pending-file";
import {
  extractObraQuery,
  obraQueryFromReply,
} from "@/features/telegram/lib/parse-obra";
import {
  downloadTelegramFile,
  sendTelegramMessage,
} from "@/features/telegram/lib/telegram-api";

const PENDING_MS = 2 * 60 * 60 * 1000;

const HELP = [
  "Mandame una foto o un PDF de la factura y el nombre de la obra.",
  "",
  "Ejemplo, en el texto de la foto:",
  "cargar este gasto en la obra Casa Gomez",
  "",
  "Si no escribís la obra, te la pido en el mensaje siguiente.",
  "Una foto o un PDF por vez. Queda en borrador: hay que confirmarla en SimpleObra para que entre al inventario.",
  "",
  "Comandos:",
  "/obras — obras que podés cargar",
  "/desvincular — soltar esta cuenta",
  "/ayuda — esta ayuda",
].join("\n");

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

function appBaseUrl() {
  return process.env.NEXT_PUBLIC_APP_URL?.replace(/\/$/, "") || "";
}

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
        "Escribime al chat privado del bot para cargar una factura.",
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
    await receiveObraText(user, chatId, text);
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
    `Obras:\n${formatProjectLines(projects)}\n\nEscribí el nombre o el código junto con la foto.`,
  );
}

function readAttachment(
  message: TgMessage,
):
  | { kind: "file"; fileId: string; fileName: string; mimeType: string }
  | { kind: "invalid" }
  | null {
  if (message.document) {
    const name = message.document.file_name || "factura";
    const mime = message.document.mime_type || "";
    const ok =
      mime === "application/pdf" ||
      mime.startsWith("image/") ||
      /\.(pdf|png|jpe?g|webp)$/i.test(name);
    if (!ok) return { kind: "invalid" };
    return {
      kind: "file",
      fileId: message.document.file_id,
      fileName: name,
      mimeType: mime || "application/octet-stream",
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
  const query = extractObraQuery(input.caption);

  if (!query) {
    await storePending({
      userId: input.user.id,
      chatId: input.chatId,
      buffer: downloaded.buffer,
      extension,
      fileName: input.fileName,
      mimeType: input.mimeType,
    });
    await reply(
      input.chatId,
      "Recibí la factura. ¿En qué obra la cargo?\n\nEjemplo: Casa Gomez\nO mandá /obras para ver la lista.",
    );
    return;
  }

  const kept = await loadInvoice({
    user: input.user,
    chatId: input.chatId,
    buffer: downloaded.buffer,
    fileName: input.fileName,
    mimeType: input.mimeType,
    query,
  });
  if (kept) {
    await storePending({
      userId: input.user.id,
      chatId: input.chatId,
      buffer: downloaded.buffer,
      extension,
      fileName: input.fileName,
      mimeType: input.mimeType,
    });
  } else {
    await clearPending(input.user.id);
  }
}

async function receiveObraText(
  user: LinkedUser,
  chatId: number,
  text: string,
) {
  const pending = await prisma.telegramPendingUpload.findUnique({
    where: { userId: user.id },
  });
  if (!pending || pending.expiresAt.getTime() <= Date.now()) {
    if (pending) await clearPending(user.id);
    await reply(
      chatId,
      "No tengo una factura esperando. Mandame la foto y el nombre de la obra.\n\nEjemplo: cargar este gasto en la obra Casa Gomez",
    );
    return;
  }

  const query = obraQueryFromReply(text);
  if (!query) {
    await reply(
      chatId,
      "No entendí la obra. Escribí el nombre o el código, por ejemplo Casa Gomez.",
    );
    return;
  }

  let buffer: Buffer;
  try {
    buffer = await readPendingTelegramFile(pending.relativePath);
  } catch (error) {
    console.error("telegram pending read", error);
    await clearPending(user.id);
    await reply(chatId, "Se perdió el archivo. Mandame la foto de nuevo.");
    return;
  }

  const kept = await loadInvoice({
    user,
    chatId,
    buffer,
    fileName: pending.fileName,
    mimeType: pending.mimeType,
    query,
  });
  if (!kept) await clearPending(user.id);
}

/**
 * @returns true si hay que conservar el archivo (obra ambigua o inexistente).
 */
async function loadInvoice(input: {
  user: LinkedUser;
  chatId: number;
  buffer: Buffer;
  fileName: string;
  mimeType: string;
  query: string;
}): Promise<boolean> {
  const projects = await listTelegramProjects(input.user.id);
  if (projects.length === 0) {
    await reply(
      input.chatId,
      "No tenés permiso para cargar compras. Hace falta rol Admin, Dirección o Residente.",
    );
    return false;
  }

  const match = matchProjects(input.query, projects);
  if (match.kind === "none") {
    await reply(
      input.chatId,
      `No encontré una obra llamada "${input.query}".\n\n${formatProjectLines(projects, 12)}\n\nRespondé con el nombre o el código.`,
    );
    return true;
  }
  if (match.kind === "many") {
    await reply(
      input.chatId,
      `Hay varias obras parecidas a "${input.query}":\n${formatProjectLines(match.projects, 5)}\n\nRespondé con el nombre o el código exacto.`,
    );
    return true;
  }

  try {
    const invoice = await createDraftPurchaseInvoice({
      organizationId: match.project.organizationId,
      projectId: match.project.id,
      buffer: input.buffer,
      fileName: input.fileName,
      mimeType: input.mimeType,
      sourceNote: "Cargada desde Telegram.",
    });
    revalidatePath(`/projects/${invoice.projectId}`);
    revalidatePath(`/projects/${invoice.projectId}/purchases`);
    revalidatePath(
      `/projects/${invoice.projectId}/purchases/${invoice.id}`,
    );
    await reply(input.chatId, buildLoadedMessage(match.project, invoice));
    return false;
  } catch (error) {
    console.error("telegram load invoice", error);
    await reply(
      input.chatId,
      error instanceof Error
        ? error.message
        : "No pude cargar la factura. Probá de nuevo.",
    );
    return true;
  }
}

function buildLoadedMessage(
  project: AccessibleProject,
  invoice: {
    id: string;
    projectId: string;
    number: string;
    supplierName: string | null;
    totalAmount: number;
    currency: string;
    confidencePct: number;
  },
) {
  const base = appBaseUrl();
  const path = `/projects/${invoice.projectId}/purchases/${invoice.id}`;
  const lines = [
    `Dejé la factura en borrador en ${project.name} (${project.code}).`,
    "",
    invoice.supplierName ? `Proveedor: ${invoice.supplierName}` : null,
    `Comprobante: ${invoice.number}`,
    invoice.totalAmount > 0
      ? `Total: ${formatPurchaseMoney(invoice.totalAmount, invoice.currency)}`
      : "No pude leer el total. Completalo al revisar.",
    `Lectura automática: ${Math.round(invoice.confidencePct)}%`,
    "",
    "Revisala y confirmala. Recién al confirmar entra al inventario.",
    base ? `${base}${path}` : path,
  ];
  return lines.filter((line) => line !== null).join("\n");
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
