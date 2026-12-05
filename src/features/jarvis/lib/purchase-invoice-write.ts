import { prisma } from "@/lib/prisma";
import { normalizeCurrency } from "@/config/currencies";
import { saveProjectUploadFile } from "@/lib/uploads";
import { extractInvoiceFromFile } from "@/features/purchases/lib/invoice-extract";
import { digitsOnly } from "@/lib/arca/tax-id";
import { resolveJarvisProject } from "@/features/jarvis/lib/projects";
import { text } from "@/features/jarvis/lib/text";
import type { JarvisActor } from "@/features/jarvis/lib/auth";

function optionalDate(value: string | null | undefined) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  return new Date(`${value}T12:00:00.000Z`);
}

export async function uploadJarvisPurchaseInvoice(
  actor: JarvisActor,
  input: { project?: string | null; projectId?: string | null; file: File },
) {
  const resolved = await resolveJarvisProject(actor.organizationId, {
    projectId: input.projectId,
    project: input.project,
  });
  if (!resolved) {
    return {
      ok: false as const,
      status: 400,
      error: "Para subir la factura necesito la obra.",
      missing: ["project"],
    };
  }
  if (!resolved.ok) return resolved;

  const saved = await saveProjectUploadFile({
    projectId: resolved.project.id,
    file: input.file,
    folder: "invoices",
    allowedKinds: "invoices",
  });
  const extracted = await extractInvoiceFromFile({
    buffer: saved.buffer,
    mimeType: saved.mimeType,
    fileName: saved.fileName,
  });

  let number = extracted.number;
  const exists = await prisma.purchaseInvoice.findFirst({
    where: { projectId: resolved.project.id, number },
    select: { id: true },
  });
  if (exists) number = `${number}-${Date.now().toString().slice(-4)}`;

  let supplierId: string | null = null;
  const taxId = extracted.supplierTaxId;
  if (taxId && digitsOnly(taxId).length >= 8) {
    const digits = digitsOnly(taxId);
    const suppliers = await prisma.supplier.findMany({
      where: { organizationId: actor.organizationId, isActive: true },
      select: { id: true, taxId: true },
      take: 50,
    });
    const match = suppliers.find((row) => row.taxId && digitsOnly(row.taxId) === digits);
    if (match) {
      supplierId = match.id;
      const linked = await prisma.projectSupplier.findFirst({
        where: { projectId: resolved.project.id, supplierId: match.id },
      });
      if (!linked) {
        await prisma.projectSupplier.create({
          data: {
            projectId: resolved.project.id,
            supplierId: match.id,
            roleNotes: "Factura de compra",
          },
        });
      }
    }
  }

  const invoice = await prisma.purchaseInvoice.create({
    data: {
      projectId: resolved.project.id,
      supplierId,
      number,
      invoiceType: extracted.invoiceType,
      pointOfSale: extracted.pointOfSale,
      status: "DRAFT",
      issueDate: optionalDate(extracted.issueDate),
      dueDate: optionalDate(extracted.dueDate),
      currency: normalizeCurrency(extracted.currency),
      netAmount: extracted.netAmount,
      taxAmount: extracted.taxAmount,
      otherTaxes: extracted.otherTaxes,
      totalAmount: extracted.totalAmount,
      supplierTaxId: extracted.supplierTaxId,
      supplierName: extracted.supplierName,
      cae: extracted.cae,
      caeDueDate: optionalDate(extracted.caeDueDate),
      fileUrl: saved.fileUrl,
      fileName: saved.fileName,
      mimeType: saved.mimeType,
      fileSize: saved.fileSize,
      rawText: extracted.rawText.slice(0, 20000) || null,
      extractionNotes: extracted.notes.join(" · ") || null,
      confidencePct: extracted.confidencePct,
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
    select: { id: true, number: true, totalAmount: true, currency: true, status: true, supplierName: true },
  });

  return {
    ok: true as const,
    invoice: {
      id: invoice.id,
      number: invoice.number,
      status: invoice.status,
      totalAmount: Number(invoice.totalAmount),
      currency: invoice.currency,
      supplierName: invoice.supplierName,
    },
    project: { id: resolved.project.id, code: resolved.project.code, name: resolved.project.name },
    note: text(extracted.notes.join(" ")),
  };
}
