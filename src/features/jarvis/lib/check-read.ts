import { parseArAmount } from "@/features/purchases/lib/invoice-extract";

const BANKS: { needle: string; name: string }[] = [
  { needle: "galicia", name: "Banco Galicia" },
  { needle: "nacion", name: "Banco Nación" },
  { needle: "nación", name: "Banco Nación" },
  { needle: "santander", name: "Santander" },
  { needle: "macro", name: "Banco Macro" },
  { needle: "bbva", name: "BBVA" },
  { needle: "frances", name: "BBVA Francés" },
  { needle: "francés", name: "BBVA Francés" },
  { needle: "provincia", name: "Banco Provincia" },
  { needle: "ciudad", name: "Banco Ciudad" },
  { needle: "credicoop", name: "Credicoop" },
  { needle: "icbc", name: "ICBC" },
  { needle: "hsbc", name: "HSBC" },
  { needle: "patagonia", name: "Banco Patagonia" },
  { needle: "supervielle", name: "Supervielle" },
  { needle: "hipotecario", name: "Banco Hipotecario" },
  { needle: "comafi", name: "Banco Comafi" },
];

function fold(value: string) {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

export type ReadCheck = {
  amount: number | null;
  checkNumber: string | null;
  checkBank: string | null;
  checkIssueDate: string | null;
  checkDueDate: string | null;
};

export function readCheckFromText(raw: string): ReadCheck {
  const text = raw.replace(/\u00a0/g, " ");
  const folded = fold(text);

  let checkBank: string | null = null;
  for (const bank of BANKS) {
    if (folded.includes(fold(bank.needle))) {
      checkBank = bank.name;
      break;
    }
  }

  const numberMatch = text.match(
    /(?:cheque|ch\.?|n[°ºo]\.?)\s*[:\s-]*([0-9]{4,12})/i,
  );
  const checkNumber = numberMatch?.[1] ?? null;

  const amounts: number[] = [];
  const amountRe = /\$?\s*(\d{1,3}(?:\.\d{3})+(?:,\d{2})?|\d{1,3}(?:,\d{3})+(?:\.\d{2})?|\d+(?:,\d{2}))/g;
  for (const match of text.matchAll(amountRe)) {
    const value = parseArAmount(match[1]);
    if (value != null && value > 0) amounts.push(value);
  }
  const amount = amounts.length > 0 ? Math.max(...amounts) : null;

  const dates = [...text.matchAll(/(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/g)].map(
    (match) => {
      const dd = match[1].padStart(2, "0");
      const mm = match[2].padStart(2, "0");
      const yyyy = match[3].length === 2 ? `20${match[3]}` : match[3];
      return `${yyyy}-${mm}-${dd}`;
    },
  );

  return {
    amount,
    checkNumber,
    checkBank,
    checkIssueDate: dates[0] ?? null,
    checkDueDate: dates[1] ?? dates[0] ?? null,
  };
}
