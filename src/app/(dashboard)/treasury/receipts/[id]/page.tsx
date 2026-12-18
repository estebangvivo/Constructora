import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getOrganizationSession } from "@/lib/auth";
import {
  getReceiptById,
  hasCashMovementForDoc,
} from "@/features/treasury/queries/list-treasury";
import { TreasuryDocActions } from "@/features/treasury/components/treasury-doc-actions";
import { ReceiptPartidaAssigner } from "@/features/treasury/components/receipt-partida-assigner";
import { listBudgetItemsForProject } from "@/features/treasury/queries/list-treasury";
import { ShareTreasuryDocButton } from "@/features/treasury/components/share-treasury-doc-button";
import {
  formatMoney,
  PAYMENT_METHOD_LABEL,
  TREASURY_STATUS_LABEL,
  TREASURY_STATUS_STYLE,
} from "@/features/treasury/lib/labels";
import { formatDateAR, formatDateTimeAR } from "@/lib/format-date";
import { prisma } from "@/lib/prisma";

type PageProps = { params: Promise<{ id: string }> };

export default async function ReceiptDetailPage({ params }: PageProps) {
  const session = await getOrganizationSession();
  if (!session) redirect("/onboarding/planes");

  const { id } = await params;
  const doc = await getReceiptById(id);
  if (!doc) notFound();

  const projectIds = [
    ...new Set(doc.lines.map((line) => line.projectId).filter((id): id is string => Boolean(id))),
  ];
  const budgetLists = await Promise.all(
    projectIds.map(async (projectId) => ({
      projectId,
      items: await listBudgetItemsForProject(projectId),
    })),
  );
  const itemsByProject = Object.fromEntries(
    budgetLists.map((entry) => [
      entry.projectId,
      entry.items.map((item) => ({
        id: item.id,
        code: item.code,
        description: item.description,
      })),
    ]),
  );

  const [hasCashMovement, cashMovements] = await Promise.all([
    hasCashMovementForDoc({ receiptId: id }),
    prisma.cashMovement.findMany({
      where: {
        organizationId: session.organizationId,
        receiptId: id,
      },
      orderBy: { occurredAt: "asc" },
      include: {
        session: { select: { id: true, number: true } },
      },
    }),
  ]);

  return (
    <div className="px-4 py-6 lg:px-6">
      <p className="text-sm text-muted-foreground">
        <Link href="/treasury/receipts" className="hover:text-foreground">
          Recibos
        </Link>
      </p>
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="font-display text-3xl tracking-tight">{doc.number}</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            <span
              className={`rounded px-1.5 py-0.5 text-xs font-medium ${TREASURY_STATUS_STYLE[doc.status]}`}
            >
              {TREASURY_STATUS_LABEL[doc.status]}
            </span>{" "}
            ·{" "}
            {(doc.payments.length > 0
              ? [...new Set(doc.payments.map((p) => PAYMENT_METHOD_LABEL[p.method]))]
              : [PAYMENT_METHOD_LABEL[doc.paymentMethod]]
            ).join(" + ")}{" "}
            · {formatDateAR(doc.issueDate)}
          </p>
          {doc.paymentMethod === "CASH" &&
            (doc.status === "DRAFT" || doc.status === "ISSUED") && (
              <p className="mt-2 text-sm text-muted-foreground">
                Al imputar, el efectivo se registrará en la{" "}
                <Link href="/treasury/cash" className="underline">
                  caja diaria abierta
                </Link>
                .
              </p>
            )}
        </div>
        <div className="flex flex-wrap gap-2">
          <Link
            href="/treasury/receipts"
            className="inline-flex items-center rounded-md border border-border px-3 py-2 text-sm hover:bg-surface"
          >
            Volver a recibos
          </Link>
          {doc.status !== "CANCELLED" && (
            <ShareTreasuryDocButton
              printHref={`/treasury/receipts/${doc.id}/print`}
            />
          )}
          <TreasuryDocActions
            kind="receipt"
            id={doc.id}
            status={doc.status}
            paymentMethod={doc.paymentMethod}
            hasCashMovement={hasCashMovement}
          />
        </div>
      </div>

      <section className="mb-6 space-y-3">
        <h2 className="font-medium">Pago y movimiento</h2>
        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <div className="sm:col-span-2 lg:col-span-3">
            <dt className="text-xs uppercase text-muted-foreground">
              Medios de pago
            </dt>
            <dd className="mt-1 space-y-1">
              {(doc.payments.length > 0
                ? doc.payments
                : [
                    {
                      id: "legacy",
                      method: doc.paymentMethod,
                      amount: doc.totalAmount,
                      checkNumber: doc.checkNumber,
                      checkBank: doc.checkBank,
                      checkIssueDate: doc.checkIssueDate,
                      checkDueDate: doc.checkDueDate,
                      checkAccount: doc.checkAccount,
                    },
                  ]
              ).map((p) => (
                <div key={p.id} className="text-sm">
                  <span className="font-medium">
                    {PAYMENT_METHOD_LABEL[p.method]}
                  </span>
                  {" · "}
                  <span className="tabular-nums">
                    {formatMoney(Number(p.amount), doc.currency)}
                  </span>
                  {p.method === "CHECK" && (p.checkNumber || p.checkBank) ? (
                    <span className="text-muted-foreground">
                      {" · "}
                      {[
                        "isElectronicCheck" in p && p.isElectronicCheck
                          ? "Electrónico"
                          : null,
                        p.checkNumber,
                        p.checkBank,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  ) : null}
                  {p.method === "TRANSFER" &&
                  "bankAccount" in p &&
                  p.bankAccount ? (
                    <span className="text-muted-foreground">
                      {" · "}
                      <Link
                        href={`/treasury/banks/${p.bankAccount.id}`}
                        className="text-accent hover:underline"
                      >
                        {p.bankAccount.name}
                      </Link>
                    </span>
                  ) : null}
                </div>
              ))}
            </dd>
          </div>
          <div>
            <dt className="text-xs uppercase text-muted-foreground">Moneda</dt>
            <dd className="font-medium">{doc.currency}</dd>
          </div>
          <div>
            <dt className="text-xs uppercase text-muted-foreground">
              Fecha del documento
            </dt>
            <dd className="font-medium">{formatDateAR(doc.issueDate)}</dd>
          </div>
          <div>
            <dt className="text-xs uppercase text-muted-foreground">Estado</dt>
            <dd className="font-medium">{TREASURY_STATUS_LABEL[doc.status]}</dd>
          </div>
          <div>
            <dt className="text-xs uppercase text-muted-foreground">
              Imputado el
            </dt>
            <dd className="font-medium">
              {doc.postedAt ? formatDateTimeAR(doc.postedAt) : "—"}
            </dd>
          </div>
          <div>
            <dt className="text-xs uppercase text-muted-foreground">
              Impacto en caja
            </dt>
            <dd className="font-medium">
              {hasCashMovement
                ? "Registrado en caja diaria (solo porción efectivo)"
                : doc.payments.some((p) => p.method === "CASH") ||
                    doc.paymentMethod === "CASH"
                  ? "Pendiente de caja"
                  : "No aplica (sin efectivo)"}
            </dd>
          </div>
        </dl>

        {cashMovements.length > 0 && (
          <ul className="divide-y divide-border rounded-md border border-border">
            {cashMovements.map((m) => (
              <li
                key={m.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm"
              >
                <span>
                  {m.description}
                  {m.session ? (
                    <>
                      {" · "}
                      <Link
                        href={`/treasury/cash/sessions/${m.session.id}`}
                        className="underline"
                      >
                        {m.session.number}
                      </Link>
                    </>
                  ) : null}
                  <span className="text-muted-foreground">
                    {" · "}
                    {formatDateTimeAR(m.occurredAt)}
                  </span>
                </span>
                <span className="font-medium tabular-nums">
                  {formatMoney(Number(m.amount), doc.currency)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <dl className="mb-6 grid gap-3 sm:grid-cols-2">
        <div>
          <dt className="text-xs uppercase text-muted-foreground">Cliente</dt>
          <dd className="font-medium">
            {doc.client?.name ?? doc.partyName ?? "—"}
          </dd>
        </div>
        <div>
          <dt className="text-xs uppercase text-muted-foreground">Total</dt>
          <dd className="font-display text-xl">
            {formatMoney(Number(doc.totalAmount), doc.currency)}
          </dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="text-xs uppercase text-muted-foreground">Concepto</dt>
          <dd>{doc.concept ?? "—"}</dd>
        </div>
        {doc.notes && (
          <div className="sm:col-span-2">
            <dt className="text-xs uppercase text-muted-foreground">Notas</dt>
            <dd>{doc.notes}</dd>
          </div>
        )}
      </dl>

      <h2 className="mb-3 font-medium">Líneas</h2>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-left text-sm">
          <thead>
            <tr className="border-b border-border text-xs uppercase text-muted-foreground">
              <th className="py-2 pr-3 font-medium">Descripción</th>
              <th className="py-2 pr-3 font-medium">Obra</th>
              <th className="py-2 pr-3 font-medium">Partida</th>
              <th className="py-2 text-right font-medium">Monto</th>
            </tr>
          </thead>
          <tbody>
            {doc.lines.map((line) => (
              <tr key={line.id} className="border-b border-border/70">
                <td className="py-3 pr-3">{line.description}</td>
                <td className="py-3 pr-3 text-muted-foreground">
                  {line.project
                    ? `${line.project.code} · ${line.project.name}`
                    : "—"}
                </td>
                <td className="py-3 pr-3 text-muted-foreground">
                  {line.budgetItem
                    ? `${line.budgetItem.code} · ${line.budgetItem.description}`
                    : "Sin partida"}
                </td>
                <td className="py-3 text-right tabular-nums">
                  {formatMoney(Number(line.amount), doc.currency)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {doc.status !== "CANCELLED" && doc.lines.length > 0 && (
        <ReceiptPartidaAssigner
          receiptId={doc.id}
          currency={doc.currency}
          itemsByProject={itemsByProject}
          lines={doc.lines.map((line) => ({
            id: line.id,
            description: line.description,
            amount: Number(line.amount),
            projectId: line.projectId,
            projectLabel: line.project
              ? `${line.project.code} · ${line.project.name}`
              : null,
            budgetItemId: line.budgetItemId,
          }))}
        />
      )}
    </div>
  );
}
