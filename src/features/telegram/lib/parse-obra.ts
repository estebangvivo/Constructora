const STOPWORDS = new Set([
  "el",
  "la",
  "los",
  "las",
  "un",
  "una",
  "este",
  "esta",
  "ese",
  "esa",
  "gasto",
  "gastos",
  "factura",
  "facturas",
  "compra",
  "compras",
  "cargar",
  "subir",
  "obra",
  "proyecto",
  "foto",
  "pdf",
]);

/** Nombre de obra escrito en el mensaje, sin el resto de la instrucción. */
export function extractObraQuery(text: string): string | null {
  const raw = text.replace(/\s+/g, " ").trim();
  if (!raw || raw.startsWith("/")) return null;

  const patterns = [
    /(?:cargar|subir|registrar|anotar|imputar)\b.{0,80}?\b(?:en\s+(?:la\s+)?)?obra\s*[:\-]?\s+(.+)$/i,
    /\b(?:en\s+(?:la\s+)?)?obra\s*[:\-]?\s+(.+)$/i,
    /\bproyecto\s*[:\-]?\s+(.+)$/i,
  ];

  for (const pattern of patterns) {
    const match = raw.match(pattern);
    if (!match?.[1]) continue;
    const name = cleanObraName(match[1]);
    if (name) return name;
  }

  return null;
}

/**
 * Cuando ya hay una foto esperando, el mensaje entero puede ser el nombre
 * ("Casa Gomez") o una frase ("en la obra Casa Gomez").
 */
export function obraQueryFromReply(text: string): string | null {
  return extractObraQuery(text) ?? cleanObraName(text);
}

export function cleanObraName(value: string): string | null {
  let name = value.replace(/\s+/g, " ").trim();
  if (!name || name.startsWith("/")) return null;

  name = name.split(/[,\n;]/)[0] ?? "";
  name = name.replace(/[.!?]+$/g, "").trim();
  name = name.replace(/\b(por favor|gracias|please|pls)\b\.?$/i, "").trim();
  name = name.replace(/^(?:en\s+(?:la\s+)?)?(?:obra|proyecto)\s*[:\-]?\s+/i, "");
  name = name.replace(/[.!?]+$/g, "").trim();

  if (name.length < 2 || name.length > 80) return null;
  if (STOPWORDS.has(name.toLowerCase())) return null;
  return name;
}
