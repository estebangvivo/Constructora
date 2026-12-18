"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Plus, Trash2 } from "lucide-react";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { assignReceiptLinePartidas } from "@/features/treasury/actions/treasury-actions";
import { formatMoney } from "@/features/treasury/lib/labels";

type BudgetChoice = { id: string; code: string; description: string };

type LineInput = {
  id: string;
  description: string;
  amount: number;
  projectId: string | null;
  projectLabel: string | null;
  budgetItemId: string | null;
};

type Row = { key: string; budgetItemId: string; amount: string };

function round2(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function ReceiptPartidaAssigner({
  receiptId,
  currency,
  lines,
  itemsByProject,
}: {
  receiptId: string;
  currency: string;
  lines: LineInput[];
  itemsByProject: Record<string, BudgetChoice[]>;
}) {
  return (
    <section className="mt-8 space-y-3">
      <div>
        <h2 className="font-medium">Asignar partidas</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          El recibo ya está cargado. Acá imputás cada línea a una o varias
          partidas. Lo que no asignes queda sin partida.
        </p>
      </div>
      <ul className="space-y-3">
        {lines.map((line) => (
          <li key={line.id}>
            <LineAssigner
              receiptId={receiptId}
              currency={currency}
              line={line}
              items={line.projectId ? (itemsByProject[line.projectId] ?? []) : []}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}

function LineAssigner({
  receiptId,
  currency,
  line,
  items,
}: {
  receiptId: string;
  currency: string;
  line: LineInput;
  items: BudgetChoice[];
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [rows, setRows] = useState<Row[]>(() => [
    {
      key: "initial",
      budgetItemId: line.budgetItemId ?? "",
      amount: String(line.amount),
    },
  ]);

  useEffect(() => {
    setRows([
      {
        key: "initial",
        budgetItemId: line.budgetItemId ?? "",
        amount: String(line.amount),
      },
    ]);
    setError(null);
  }, [line.id, line.amount, line.budgetItemId]);

  const assigned = round2(
    rows.reduce(
      (sum, row) => sum + (row.budgetItemId ? Number(row.amount) || 0 : 0),
      0,
    ),
  );
  const remainder = round2(line.amount - assigned);
  const over = remainder < -0.009;

  function save(allocations: { budgetItemId: string; amount: number }[]) {
    setError(null);
    startTransition(async () => {
      const result = await assignReceiptLinePartidas({
        receiptId,
        lineId: line.id,
        allocations,
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.refresh();
    });
  }

  function onSave() {
    if (over) {
      setError("La suma de las partidas supera el monto de la línea.");
      return;
    }
    const allocations = rows
      .filter((row) => row.budgetItemId && Number(row.amount) > 0)
      .map((row) => ({
        budgetItemId: row.budgetItemId,
        amount: Number(row.amount),
      }));
    save(allocations);
  }

  return (
    <div className="space-y-3 rounded-md border border-border bg-surface/50 p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
        <p>
          <span className="font-medium">{line.description}</span>
          {line.projectLabel ? (
            <span className="text-muted-foreground"> · {line.projectLabel}</span>
          ) : null}
        </p>
        <p className="tabular-nums font-medium">
          {formatMoney(line.amount, currency)}
        </p>
      </div>

      {!line.projectId ? (
        <p className="text-sm text-muted-foreground">Esta línea no tiene obra.</p>
      ) : items.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Esta obra todavía no tiene partidas. Cuando las cargues, podés
          imputar esta línea.
        </p>
      ) : (
        <>
          <ul className="space-y-2">
            {rows.map((row) => (
              <li key={row.key} className="grid gap-2 sm:grid-cols-[1fr_8rem_auto]">
                <SearchableSelect
                  value={row.budgetItemId}
                  emptyLabel="Sin partida"
                  searchPlaceholder="Buscar partida…"
                  options={items.map((item) => ({
                    value: item.id,
                    label: `${item.code} · ${item.description}`,
                    keywords: `${item.code} ${item.description}`,
                  }))}
                  onChange={(budgetItemId) =>
                    setRows((prev) =>
                      prev.map((item) =>
                        item.key === row.key ? { ...item, budgetItemId } : item,
                      ),
                    )
                  }
                />
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  value={row.amount}
                  onChange={(event) =>
                    setRows((prev) =>
                      prev.map((item) =>
                        item.key === row.key
                          ? { ...item, amount: event.target.value }
                          : item,
                      ),
                    )
                  }
                  className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm outline-none ring-accent focus:ring-2"
                  aria-label="Monto de la partida"
                />
                <button
                  type="button"
                  onClick={() =>
                    setRows((prev) =>
                      prev.length === 1
                        ? [{ ...prev[0], budgetItemId: "", amount: String(line.amount) }]
                        : prev.filter((item) => item.key !== row.key),
                    )
                  }
                  className="rounded-md p-2 text-danger hover:bg-danger/10"
                  aria-label="Quitar partida"
                >
                  <Trash2 className="size-4" />
                </button>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              onClick={() =>
                setRows((prev) => [
                  ...prev,
                  {
                    key: Math.random().toString(36).slice(2),
                    budgetItemId: "",
                    amount: remainder > 0.009 ? String(remainder) : "",
                  },
                ])
              }
              className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-2 text-sm hover:bg-surface"
            >
              <Plus className="size-4" aria-hidden />
              Otra partida
            </button>
            <p className={`text-sm ${over ? "text-danger" : "text-muted-foreground"}`}>
              {over
                ? "La suma supera el monto de la línea."
                : remainder > 0.009
                  ? `Sin asignar: ${formatMoney(remainder, currency)}`
                  : "El monto queda cubierto."}
            </p>
          </div>
          {error ? (
            <p className="text-sm text-danger" role="alert">
              {error}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={pending || over}
              onClick={onSave}
              className="rounded-md bg-accent px-3 py-2 text-sm font-medium text-accent-foreground disabled:opacity-50"
            >
              {pending ? "Guardando…" : "Guardar partidas"}
            </button>
            {line.budgetItemId ? (
              <button
                type="button"
                disabled={pending}
                onClick={() => save([])}
                className="rounded-md border border-border px-3 py-2 text-sm hover:bg-surface disabled:opacity-50"
              >
                Dejar sin partida
              </button>
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}
