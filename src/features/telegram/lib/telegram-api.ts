type TelegramOk<T> = {
  ok: boolean;
  description?: string;
  result?: T;
};

function botToken(): string {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN no está configurado.");
  return token;
}

async function telegramCall<T>(
  method: string,
  body?: Record<string, unknown>,
): Promise<T> {
  const response = await fetch(
    `https://api.telegram.org/bot${botToken()}/${method}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    },
  );
  const json = (await response.json().catch(() => null)) as TelegramOk<T> | null;
  if (!response.ok || !json?.ok || json.result === undefined) {
    throw new Error(
      json?.description || `Telegram rechazó ${method} (${response.status}).`,
    );
  }
  return json.result;
}

export async function sendTelegramMessage(
  chatId: string | number,
  text: string,
): Promise<void> {
  const body = text.trim().slice(0, 4000);
  if (!body) return;
  await telegramCall("sendMessage", {
    chat_id: chatId,
    text: body,
  });
}

export async function downloadTelegramFile(fileId: string): Promise<{
  buffer: Buffer;
  filePath: string;
}> {
  const file = await telegramCall<{ file_path?: string }>("getFile", {
    file_id: fileId,
  });
  if (!file.file_path || file.file_path.includes("..")) {
    throw new Error("Telegram no devolvió el archivo.");
  }
  const response = await fetch(
    `https://api.telegram.org/file/bot${botToken()}/${file.file_path}`,
  );
  if (!response.ok) {
    throw new Error("No se pudo descargar el archivo de Telegram.");
  }
  return {
    buffer: Buffer.from(await response.arrayBuffer()),
    filePath: file.file_path,
  };
}
