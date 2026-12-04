import { parseArAmount } from "@/features/purchases/lib/invoice-extract";
import { cleanObraName, extractObraQuery } from "@/features/telegram/lib/parse-obra";

export const BOT_INTENTS = [
  "invoice",
  "receipt",
  "payment",
  "certification",
  "daily",
  "punch",
  "inventory",
  "client",
  "supplier",
  "document",
  "cash",
  "task",
  "milestone",
  "change_order",
  "proposal",
  "budget_item",
] as const;

export type BotIntent = (typeof BOT_INTENTS)[number];

export type PayMethod = "CASH" | "TRANSFER" | "CHECK";

export type BotSlots = {
  obra?: string;
  amount?: number;
  currency?: "ARS" | "USD";
  party?: string;
  concept?: string;
  method?: PayMethod;
  partida?: string;
  percent?: number;
  title?: string;
  notes?: string;
  weather?: "CLEAR" | "CLOUDY" | "RAIN" | "STORM" | "WIND" | "FOG" | "OTHER";
  headcount?: number;
  trade?: string;
  itemName?: string;
  quantity?: number;
  direction?: "INCOME" | "EXPENSE";
  taxId?: string;
  phone?: string;
};

export type Interpreted = {
  intent: BotIntent | null;
  slots: BotSlots;
  cancel: boolean;
};

export const BOT_HELP = [
  "Puedo cargar datos como si entraras al sistema. Escribí en una frase, o te voy pidiendo lo que falte.",
  "Cobros, pagos y facturas quedan en borrador hasta que los confirmes en SimpleObra. El consumo de stock y la caja se anotan en el momento.",
  "",
  "Compras: cargar este gasto en la obra Casa Gomez (+ foto o PDF)",
  "Cobro: cobré 150000 de Perez en la obra Casa Gomez en efectivo",
  "Pago: pagué 80000 al proveedor Corralón en la obra Casa Gomez",
  "Avance: avance de obra Casa Gomez partida hormigón 20%",
  "Parte diario: parte diario obra Casa Gomez 8 oficiales clima soleado",
  "Punch list: punch en la obra Casa Gomez: fisura en el muro",
  "Inventario: consumí 10 bolsas de cemento en la obra Casa Gomez",
  "Cliente: alta cliente Juan Perez",
  "Proveedor: alta proveedor Corralón Sur",
  "Documento: plano en la obra Casa Gomez (+ archivo)",
  "Caja: ingreso de caja 5000 por viáticos",
  "Tarea: tarea en la obra Casa Gomez: revocar muro",
  "Hito: hito en la obra Casa Gomez: techumbre",
  "Orden de cambio: orden de cambio en la obra Casa Gomez: adicional de revoque 200000",
  "Presupuesto previo: propuesta casa en Martínez",
  "Partida: nueva partida en la obra Casa Gomez: pintura 400000",
  "",
  "Cancelar lo que estábamos cargando: cancelar",
  "/obras — obras que podés usar",
  "/desvincular — soltar esta cuenta",
  "",
  "Configuración, usuarios, suscripción y turnero se siguen usando en la web.",
].join("\n");

const INTENT_RULES: Array<{ intent: BotIntent; test: RegExp }> = [
  { intent: "daily", test: /\bparte(?:\s+diario|\s+de\s+obra)?(?![a-z])/i },
  { intent: "certification", test: /\b(certific\p{L}*|avance\s+de\s+obra)(?![a-z])/iu },
  { intent: "punch", test: /\b(punch|observaci[oó]n|defecto)(?![a-z])/i },
  { intent: "inventory", test: /\b(consum[ií]|consumo|us[eé]\s+del\s+stock)(?![a-z])/i },
  { intent: "change_order", test: /\b(orden\s+de\s+cambio|adicional)(?![a-z])/i },
  { intent: "invoice", test: /\b(factura|compra)s?(?![a-z])|\bgastos?(?![a-z])(?!\s+de\s+caja)/i },
  { intent: "receipt", test: /\b(cobr[eéó]|cobro|recibo)(?![a-z])/i },
  { intent: "payment", test: /\b(pagu[eé]|pagar|pago|orden\s+de\s+pago)(?![a-z])/i },
  { intent: "cash", test: /\b(caja|ingres[eé]\s+en\s+caja|egreso\s+de\s+caja)(?![a-z])/i },
  { intent: "client", test: /\b(alta\s+cliente|nuevo\s+cliente|cliente\s*:)/i },
  { intent: "supplier", test: /\b(alta\s+proveedor|nuevo\s+proveedor|proveedor\s*:)/i },
  { intent: "document", test: /\b(documento|plano)(?![a-z])/i },
  { intent: "proposal", test: /\b(propuesta|cotizaci[oó]n)(?![a-z])/i },
  { intent: "budget_item", test: /\b(nueva\s+partida|agregar\s+partida|partida\s+nueva)(?![a-z])/i },
  { intent: "milestone", test: /\bhito(?![a-z])/i },
  { intent: "task", test: /\b(tarea|actividad)(?![a-z])/i },
];

export function interpretMessage(text: string): Interpreted {
  const raw = text.replace(/\s+/g, " ").trim();
  if (!raw || raw.startsWith("/")) {
    return { intent: null, slots: {}, cancel: false };
  }
  if (/^(cancelar|cancela|cancelá|olvidate|olv[ií]date|anular)$/i.test(raw)) {
    return { intent: null, slots: {}, cancel: true };
  }

  const intent = detectIntent(raw);
  const slots = extractSlots(raw, intent);
  if (intent === "certification" && slots.percent == null && /\bavance\b/i.test(raw)) {
    const percent = extractPercent(raw);
    if (percent != null) slots.percent = percent;
  }
  if (
    intent == null &&
    slots.percent != null &&
    /\bavance\b/i.test(raw)
  ) {
    return { intent: "certification", slots, cancel: false };
  }
  return { intent, slots, cancel: false };
}

function detectIntent(text: string): BotIntent | null {
  if (/\bavance(?![a-z])/i.test(text) && extractPercent(text) != null && !/\bparte(?![a-z])/i.test(text)) {
    return "certification";
  }
  if (/\bcaja(?![a-z])/i.test(text)) return "cash";
  for (const rule of INTENT_RULES) {
    if (rule.test.test(text)) return rule.intent;
  }
  return null;
}

function extractSlots(text: string, intent: BotIntent | null): BotSlots {
  const slots: BotSlots = {};
  const obra = trimObra(extractObraQuery(text));
  if (obra) slots.obra = obra;

  const money = extractMoney(text);
  if (money) {
    slots.amount = money.amount;
    slots.currency = money.currency;
  }

  const percent = extractPercent(text);
  if (percent != null) slots.percent = percent;

  const method = extractMethod(text);
  if (method) slots.method = method;

  const weather = extractWeather(text);
  if (weather) slots.weather = weather;

  const crew = text.match(
    /(\d+)\s*(oficiales|ayudantes|operarios|personas|albañiles|albaniles)/i,
  );
  if (crew) {
    slots.headcount = Number(crew[1]);
    slots.trade = crew[2].toLowerCase();
  }

  const consumed = text.match(
    /\b(?:consum[ií]|us[eé])\s+(\d+(?:[.,]\d+)?)\s+(.+?)(?:\s+en\s+(?:la\s+)?obra\b|$)/i,
  );
  if (consumed) {
    const quantity = parseArAmount(consumed[1]);
    if (quantity && quantity > 0) slots.quantity = quantity;
    const item = cleanTail(consumed[2]);
    if (item) slots.itemName = item;
  }

  const tax = text.match(/\b(\d{2}-?\d{8}-?\d)\b/);
  if (tax) slots.taxId = tax[1];
  const phone = text.match(/\b(?:tel(?:efono)?\.?|cel\.?)\s*([0-9 +\-]{8,18})/i);
  if (phone) slots.phone = phone[1].trim();

  const partida = text.match(/\bpartida\s+([^,%\n]+?)(?=\s+\d{1,3}\s*%|\s*%|$)/i);
  if (partida) {
    const name = cleanTail(partida[1]);
    if (name && !/^(nueva|agregar)$/i.test(name)) slots.partida = name;
  }

  const party = extractParty(text, intent);
  if (party) slots.party = party;

  const concept = text.match(/\bpor\s+(?!ciento\b)([^,.\n]+)/i);
  if (concept) {
    const value = cleanTail(concept[1]);
    if (value && !/^la\s+obra\b/i.test(value)) slots.concept = value;
  }

  const titled = text.match(/:\s*(.+)$/);
  if (titled) {
    const title = cleanTail(titled[1]);
    if (title) slots.title = title;
  }

  if (intent === "client" || intent === "supplier") {
    const name = text.match(
      /\b(?:alta|nuevo)\s+(?:cliente|proveedor)\s+(.+)$/i,
    );
    if (name) {
      const cleaned = cleanTail(name[1].replace(tax?.[0] ?? "", ""));
      if (cleaned) slots.title = cleaned;
    }
  }

  if (intent === "proposal") {
    const name = text.match(/\b(?:propuesta|cotizaci[oó]n)\s+(.+)$/i);
    if (name?.[1]) {
      const cleaned = cleanTail(name[1]);
      if (cleaned) slots.title = cleaned;
    }
  }

  if (intent === "cash") {
    if (/\b(egreso|retir|salida|gast[eé]\s+de\s+caja)\b/i.test(text)) {
      slots.direction = "EXPENSE";
    } else if (/\b(ingreso|entr[oó]|ingres[eé])\b/i.test(text)) {
      slots.direction = "INCOME";
    }
  }

  if (intent === "daily" || intent === "punch" || intent === "task") {
    slots.notes = text;
  }

  return slots;
}

export function mergeSlots(base: BotSlots, extra: BotSlots): BotSlots {
  const next: BotSlots = { ...base };
  for (const key of Object.keys(extra) as Array<keyof BotSlots>) {
    const value = extra[key];
    if (value !== undefined && value !== "") {
      next[key] = value as never;
    }
  }
  return next;
}

export function applyAnswer(
  awaiting: string,
  text: string,
  slots: BotSlots,
): { slots: BotSlots; ok: boolean } {
  const raw = text.replace(/\s+/g, " ").trim();
  const next = { ...slots };

  if (awaiting === "obra") {
    const obra = trimObra(extractObraQuery(raw)) ?? cleanObraName(raw);
    if (!obra) return { slots, ok: false };
    next.obra = obra;
    return { slots: next, ok: true };
  }
  if (awaiting === "amount") {
    const money = extractMoney(raw) ?? extractBareAmount(raw);
    if (!money) return { slots, ok: false };
    next.amount = money.amount;
    next.currency = money.currency;
    return { slots: next, ok: true };
  }
  if (awaiting === "party") {
    if (/^(sin\s+cliente|sin\s+proveedor|ninguno|no\s+s[eé]|-)$/i.test(raw)) {
      next.party = "";
      return { slots: next, ok: true };
    }
    const party = cleanTail(raw);
    if (!party) return { slots, ok: false };
    next.party = party;
    return { slots: next, ok: true };
  }
  if (awaiting === "percent") {
    const percent = extractPercent(raw) ?? extractBareAmount(raw)?.amount;
    if (percent == null || percent <= 0 || percent > 100) return { slots, ok: false };
    next.percent = percent;
    return { slots: next, ok: true };
  }
  if (awaiting === "partida") {
    if (/^(sin\s+partida|ninguna|no)$/i.test(raw)) {
      next.partida = "";
      return { slots: next, ok: true };
    }
    const name = cleanTail(raw);
    if (!name) return { slots, ok: false };
    next.partida = name;
    return { slots: next, ok: true };
  }
  if (awaiting === "title" || awaiting === "name") {
    const title = cleanTail(raw);
    if (!title) return { slots, ok: false };
    next.title = title;
    return { slots: next, ok: true };
  }
  if (awaiting === "item") {
    const match = raw.match(/^(\d+(?:[.,]\d+)?)\s+(.+)$/);
    if (!match) return { slots, ok: false };
    const quantity = parseArAmount(match[1]);
    const item = cleanTail(match[2]);
    if (!quantity || quantity <= 0 || !item) return { slots, ok: false };
    next.quantity = quantity;
    next.itemName = item;
    return { slots: next, ok: true };
  }
  if (awaiting === "direction") {
    if (/\b(egreso|salida|gasto)\b/i.test(raw)) next.direction = "EXPENSE";
    else if (/\b(ingreso|entrada)\b/i.test(raw)) next.direction = "INCOME";
    else return { slots, ok: false };
    return { slots: next, ok: true };
  }
  if (awaiting === "org") {
    const name = cleanTail(raw);
    if (!name) return { slots, ok: false };
    next.party = name;
    return { slots: next, ok: true };
  }
  return { slots, ok: false };
}

export function missingField(
  intent: BotIntent,
  slots: BotSlots,
  hasFile: boolean,
): { field: string; question: string } | null {
  const needsObra =
    intent !== "client" &&
    intent !== "supplier" &&
    intent !== "proposal" &&
    intent !== "cash";
  if (needsObra && !slots.obra) {
    return {
      field: "obra",
      question: "¿En qué obra? Podés mandar el nombre o el código, o /obras.",
    };
  }
  if ((intent === "receipt" || intent === "payment" || intent === "cash" || intent === "budget_item") && !(slots.amount && slots.amount > 0)) {
    if (intent !== "budget_item") {
      return { field: "amount", question: "¿De cuánto es el importe?" };
    }
  }
  if (intent === "budget_item" && !slots.title && !slots.partida) {
    return { field: "title", question: "¿Cómo se llama la partida?" };
  }
  if (intent === "receipt" && slots.party === undefined) {
    return {
      field: "party",
      question: "¿De qué cliente es el cobro? Si no está en el padrón, escribí el nombre igual. O «sin cliente».",
    };
  }
  if (intent === "payment" && slots.party === undefined) {
    return {
      field: "party",
      question: "¿A quién se lo pagaste? O «sin proveedor».",
    };
  }
  if (intent === "certification") {
    if (!slots.partida) {
      return { field: "partida", question: "¿De qué partida es el avance?" };
    }
    if (slots.percent == null) {
      return {
        field: "percent",
        question: "¿Qué porcentaje de este período? Por ejemplo 20%.",
      };
    }
  }
  if ((intent === "punch" || intent === "task" || intent === "milestone" || intent === "change_order" || intent === "proposal") && !slots.title) {
    return { field: "title", question: "¿Cuál es el título?" };
  }
  if ((intent === "client" || intent === "supplier") && !slots.title) {
    return { field: "name", question: "¿Cómo se llama?" };
  }
  if (intent === "inventory" && (!slots.itemName || !slots.quantity)) {
    return {
      field: "item",
      question: "¿Qué consumiste? Por ejemplo: 10 bolsas de cemento.",
    };
  }
  if (intent === "cash" && !slots.direction) {
    return { field: "direction", question: "¿Es un ingreso o un egreso de caja?" };
  }
  if ((intent === "invoice" || intent === "document") && !hasFile) {
    return {
      field: "file",
      question:
        intent === "document"
          ? "Mandame el archivo del documento."
          : "Mandame la foto o el PDF de la factura.",
    };
  }
  if (intent === "document" && !slots.title) {
    return { field: "title", question: "¿Qué título le pongo al documento?" };
  }
  return null;
}

function trimObra(value: string | null): string | null {
  if (!value) return null;
  const cut = value.split(
    /[:\n]|\b(?:con|clima|oficiales|ayudantes|operarios|personas|efectivo|transferencia|cheque|partida|porcentaje|cliente|proveedor|\$)(?![a-z])/i,
  )[0];
  return cleanObraName(
    (cut ?? value).replace(/\s+en\s*$/i, "").replace(/\s+\d+\s*$/, ""),
  );
}

function cleanTail(value: string): string | null {
  const cut = value
    .split(/\b(?:en\s+(?:la\s+)?obra|en\s+efectivo|por\s+transferencia)\b/i)[0]
    ?.replace(/[.]+$/g, "")
    .trim();
  if (!cut || cut.length < 2 || cut.length > 80) return null;
  return cut;
}

function extractPercent(text: string): number | null {
  const match = text.match(/(\d{1,3}(?:[.,]\d+)?)\s*(?:%|por\s*ciento)/i);
  if (!match) return null;
  const value = Number(match[1].replace(",", "."));
  if (!Number.isFinite(value) || value <= 0 || value > 100) return null;
  return value;
}

function extractMethod(text: string): PayMethod | null {
  if (/\btransferenc/i.test(text)) return "TRANSFER";
  if (/\bcheque/i.test(text)) return "CHECK";
  if (/\befectivo\b/i.test(text)) return "CASH";
  return null;
}

function extractWeather(text: string): BotSlots["weather"] | null {
  if (/\b(soleado|despejado|claro)\b/i.test(text)) return "CLEAR";
  if (/\bnublado\b/i.test(text)) return "CLOUDY";
  if (/\b(lluvia|llovizna)\b/i.test(text)) return "RAIN";
  if (/\btormenta\b/i.test(text)) return "STORM";
  if (/\bviento\b/i.test(text)) return "WIND";
  if (/\bniebla\b/i.test(text)) return "FOG";
  return null;
}

function extractParty(text: string, intent: BotIntent | null): string | null {
  if (intent === "receipt") {
    const match = text.match(
      /\b(?:del\s+cliente|cliente|de)\s+(?!la\s+obra\b)([A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9][^,.\n]*)/i,
    );
    if (!match) return null;
    return cleanTail(match[1]);
  }
  if (intent === "payment") {
    const match = text.match(
      /\b(?:al\s+proveedor|proveedor|a)\s+(?!la\s+obra\b)([A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9][^,.\n]*)/i,
    );
    if (!match) return null;
    return cleanTail(match[1]);
  }
  return null;
}

function extractMoney(text: string): { amount: number; currency: "ARS" | "USD" } | null {
  const withoutPct = text.replace(/\d+(?:[.,]\d+)?\s*(?:%|por\s*ciento)/gi, " ");
  const usd = withoutPct.match(
    /(?:usd|u\$s|d[oó]lares)\s*\$?\s*([\d.,]+)|([\d.,]+)\s*(?:usd|u\$s|d[oó]lares)/i,
  );
  if (usd) {
    const amount = parseArAmount(usd[1] || usd[2]);
    if (amount && amount > 0) return { amount, currency: "USD" };
  }
  const tagged = withoutPct.match(
    /(?:\$|ars|pesos)\s*([\d.,]+)|([\d.,]+)\s*(?:\$|pesos|ars)/i,
  );
  if (tagged) {
    const amount = parseArAmount(tagged[1] || tagged[2]);
    if (amount && amount > 0) return { amount, currency: "ARS" };
  }
  const bare = withoutPct.match(
    /\b(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d{4,}(?:[.,]\d{1,2})?)\b/,
  );
  if (!bare) return null;
  const digits = bare[1].replace(/\D/g, "");
  if (/^(19|20)\d{2}$/.test(digits)) return null;
  const amount = parseArAmount(bare[1]);
  if (!amount || amount <= 0) return null;
  return { amount, currency: "ARS" };
}

function extractBareAmount(text: string): { amount: number; currency: "ARS" | "USD" } | null {
  const money = extractMoney(text);
  if (money) return money;
  const value = parseArAmount(text.trim());
  if (!value || value <= 0) return null;
  return { amount: value, currency: "ARS" };
}
