const PRODUCTION_URL = "https://simpleobra.com.ar";

/** URL que Jarvis debe llamar. Ignora el dominio viejo de Buñas. */
export function jarvisPublicUrl(origin: string | null | undefined): string {
  if (!origin) return PRODUCTION_URL;

  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return PRODUCTION_URL;
  }

  const host = url.hostname;
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host.startsWith("192.168.")
  ) {
    return url.origin;
  }
  if (host === "bunas.com.ar" || host.endsWith(".bunas.com.ar")) {
    return PRODUCTION_URL;
  }
  if (host === "www.simpleobra.com.ar") return PRODUCTION_URL;
  return url.origin;
}
