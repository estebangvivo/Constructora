"use client";

import { useState, useTransition } from "react";
import {
  createTelegramLinkCode,
  unlinkTelegram,
} from "@/features/telegram/actions/telegram-link-actions";
import type { TelegramLinkView } from "@/features/telegram/queries/link-status";

function formatExpiry(iso: string | null) {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat("es-AR", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "America/Argentina/Buenos_Aires",
  }).format(date);
}

export function TelegramLinkCard({ initial }: { initial: TelegramLinkView }) {
  const [view, setView] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const expiry = formatExpiry(view.expiresAtIso);

  function generate() {
    setError(null);
    startTransition(async () => {
      const result = await createTelegramLinkCode();
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setView(result.view);
    });
  }

  function unlink() {
    setError(null);
    startTransition(async () => {
      const result = await unlinkTelegram();
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setView(result.view);
    });
  }

  return (
    <section className="mb-8 rounded-md border border-border bg-surface/60 p-4">
      <h2 className="font-display text-lg tracking-tight">
        Cargar datos por Telegram
      </h2>
      <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
        Vinculá tu usuario y escribile como si cargaras en el sistema: cobros,
        pagos, avance, parte diario, punch list, facturas y el resto. /ayuda
        en el chat lista las frases. Cobros, pagos y facturas quedan en
        borrador; el stock y la caja se anotan al momento.
      </p>

      {!view.configured ? (
        <p className="mt-3 text-sm text-muted-foreground">
          El bot todavía no está activo en el servidor. Hace falta{" "}
          <span className="font-medium">TELEGRAM_BOT_TOKEN</span> y el webhook.
        </p>
      ) : null}

      {view.linked ? (
        <p className="mt-3 text-sm">
          Vinculado
          {view.telegramUsername ? ` como @${view.telegramUsername}` : ""}.
          {view.botUsername ? ` Bot: @${view.botUsername}.` : ""}
        </p>
      ) : null}

      {view.code ? (
        <div className="mt-3 space-y-1 text-sm">
          <p>
            Código:{" "}
            <span className="font-mono text-base font-medium">{view.code}</span>
            {expiry ? ` · vence a las ${expiry} (Argentina)` : ""}
          </p>
          {view.deepLink ? (
            <p>
              <a
                href={view.deepLink}
                className="text-accent hover:underline"
                target="_blank"
                rel="noreferrer"
              >
                Abrir el bot con este código
              </a>
            </p>
          ) : (
            <p className="text-muted-foreground">
              Mandale al bot:{" "}
              <span className="font-mono">/vincular {view.code}</span>
            </p>
          )}
        </div>
      ) : null}

      {error ? (
        <p className="mt-3 text-sm text-danger" role="alert">
          {error}
        </p>
      ) : null}

      <div className="mt-4 flex flex-wrap gap-2">
        {view.configured && !view.linked ? (
          <button
            type="button"
            onClick={generate}
            disabled={pending}
            className="rounded-md bg-accent px-3 py-2 text-sm font-medium text-accent-foreground disabled:opacity-60"
          >
            {pending ? "Generando…" : "Generar código"}
          </button>
        ) : null}
        {view.linked ? (
          <button
            type="button"
            onClick={unlink}
            disabled={pending}
            className="rounded-md border border-border px-3 py-2 text-sm disabled:opacity-60"
          >
            {pending ? "Desvinculando…" : "Desvincular"}
          </button>
        ) : null}
      </div>
    </section>
  );
}
