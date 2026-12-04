import { prisma } from "@/lib/prisma";
import { saveInvoiceBuffer } from "@/lib/uploads";
import { extractInvoiceFromFile } from "@/features/purchases/lib/invoice-extract";
import { parseLocalDate } from "@/features/schedule/lib/gantt-range";
import { digitsOnly } from "@/lib/arca/tax-id";
import { normalizeCurrency } from "@/config/currencies";

export type DraftInvoiceInput = {
  organizationId: string;
  projectId: string;
  buffer: Buffer;
  fileName: string;
  mimeType: string;
  /** Nota visible en la factura, por ejemplo el origen Telegram. */
  sourceNote?: string;
};

export type DraftInvoiceResult = {
  id: string;
  projectId: string;
  number: string;
  supplierName: string | null;
  totalAmount: number;
  currency: string;
  confidencePct: number;
};

function optionalDate(value: string | null | undefined): Date | null {
  if (!value?.trim()) return null;
  return parseLocalDate(value.trim());
}

export async function matchSupplierByCuit(
  organizationId: string,
  projectId: string,
  taxId: string | null,
) {
  if (!taxId) return null;
  const digits = digitsOnly(taxId);
  if (digits.length < 8) return null;

  const suppliers = await prisma.supplier.findMany({
    where: {
      organizationId,
      isActive: true,
      OR: [{ taxId: { contains: digits } }, { taxId: { contains: taxId } }],
    },
    select: { id: true, taxId: true },
    take: 10,
  });

  const exact = suppliers.find(
    (supplier) => supplier.taxId && digitsOnly(supplier.taxId) === digits,
  );
  if (!exact) return null;

  const linked = await prisma.projectSupplier.findFirst({
    where: { projectId, supplierId: exact.id },
  });
  if (!linked) {
    await prisma.projectSupplier.create({
      data: { projectId, supplierId: exact.id, roleNotes: "Factura de compra" },
    });
  }
  return exact.id;
}

/**
 * Crea la factura de compra en borrador, con el mismo desglose que la carga web.
 * Confirmar (y mover stock) sigue siendo un paso aparte.
 */
export async function createDraftPurchaseInvoice(
  input: DraftInvoiceInput,
): Promise<DraftInvoiceResult> {
  const project = await prisma.project.findFirst({
    where: {
      id: input.projectId,
      organizationId: input.organizationId,
      deletedAt: null,
    },
    select: { id: true },
  });
  if (!project) throw new Error("Obra no encontrada.");

  const saved = await saveInvoiceBuffer({
    projectId: input.projectId,
    buffer: input.buffer,
    fileName: input.fileName,
    mimeType: input.mimeType,
  });

  const extracted = await extractInvoiceFromFile({
    buffer: input.buffer,
    mimeType: saved.mimeType,
    fileName: saved.fileName,
  });

  let number = extracted.number;
  const exists = await prisma.purchaseInvoice.findFirst({
    where: { projectId: input.projectId, number },
    select: { id: true },
  });
  if (exists) {
    number = `${number}-${Date.now().toString().slice(-4)}`;
  }

  const supplierId = await matchSupplierByCuit(
    input.organizationId,
    input.projectId,
    extracted.supplierTaxId,
  );

  const sourceNote = input.sourceNote?.trim();
  const extractionNotes = [extracted.notes.join(" · "), sourceNote]
    .filter(Boolean)
    .join(" · ");

  const invoice = await prisma.purchaseInvoice.create({
    data: {
      projectId: input.projectId,
      supplierId,
      number,
      invoiceType: extracted.invoiceType,
      pointOfSale: extracted.pointOfSale,
      status: "DRAFT",
      issueDate: optionalDate(extracted.issueDate ?? undefined),
      dueDate: optionalDate(extracted.dueDate ?? undefined),
      currency: normalizeCurrency(extracted.currency),
      netAmount: extracted.netAmount,
      taxAmount: extracted.taxAmount,
      otherTaxes: extracted.otherTaxes,
      totalAmount: extracted.totalAmount,
      supplierTaxId: extracted.supplierTaxId,
      supplierName: extracted.supplierName,
      cae: extracted.cae,
      caeDueDate: optionalDate(extracted.caeDueDate ?? undefined),
      fileUrl: saved.fileUrl,
      fileName: saved.fileName,
      mimeType: saved.mimeType,
      fileSize: saved.fileSize,
      rawText: extracted.rawText || null,
      extractionNotes: extractionNotes || null,
      confidencePct: extracted.confidencePct,
      notes: sourceNote || null,
      items: {
        create: extracted.lines.map((line, index) => ({
          description: line.description,
          quantity: line.quantity,
          unit: line.unit,
          unitCost: line.unitCost,
          taxPct: line.taxPct,
          totalCost: line.totalCost,
          sortOrder: index,
        })),
      },
    },
    select: {
      id: true,
      projectId: true,
      number: true,
      supplierName: true,
      totalAmount: true,
      currency: true,
      confidencePct: true,
    },
  });

  return {
    id: invoice.id,
    projectId: invoice.projectId,
    number: invoice.number,
    supplierName: invoice.supplierName,
    totalAmount: Number(invoice.totalAmount),
    currency: invoice.currency,
    confidencePct: Number(invoice.confidencePct ?? extracted.confidencePct),
  };
}
