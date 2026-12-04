import { mkdir, readFile, rm, writeFile } from "fs/promises";
import path from "path";
import { randomBytes } from "crypto";

const ROOT = path.join(process.cwd(), "data", "telegram-pending");

function resolveInsideRoot(relativePath: string): string {
  const normalized = path.normalize(relativePath);
  if (path.isAbsolute(normalized)) {
    throw new Error("Ruta de adjunto inválida.");
  }
  const absolute = path.resolve(ROOT, normalized);
  const relative = path.relative(ROOT, absolute);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Ruta de adjunto inválida.");
  }
  return absolute;
}

export async function writePendingTelegramFile(input: {
  userId: string;
  buffer: Buffer;
  extension: string;
}): Promise<string> {
  const ext = input.extension.replace(/[^a-z0-9]/gi, "").slice(0, 5) || "bin";
  const dir = path.join(ROOT, input.userId);
  await mkdir(dir, { recursive: true });
  const fileName = `${Date.now()}-${randomBytes(4).toString("hex")}.${ext}`;
  await writeFile(path.join(dir, fileName), input.buffer);
  return path.posix.join(input.userId, fileName);
}

export async function readPendingTelegramFile(
  relativePath: string,
): Promise<Buffer> {
  return readFile(resolveInsideRoot(relativePath));
}

export async function deletePendingTelegramFile(
  relativePath: string,
): Promise<void> {
  await rm(resolveInsideRoot(relativePath), { force: true });
}
