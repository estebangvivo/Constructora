"use client";

import { useState, useTransition } from "react";
import {
  createJarvisToken,
  revokeJarvisToken,
  type JarvisTokenView,
} from "@/features/jarvis/actions/token-actions";
import { jarvisPublicUrl } from "@/features/jarvis/lib/public-url";

function formatWhen(iso: string | null) {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat("es-AR", {
    dateStyle: "short",
    timeStyle: "short",
    timeZone: "America/Argentina/Buenos_Aires",
  }).format(date);
}

export function JarvisCashCard({ initial }: { initial: JarvisTokenView | null }) {
  const [view, setView] = useState(initial);
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function generate() {
    setError(null);
    startTransition(async () => {
      const result = await createJarvisToken();
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setView(result.view);
      setToken(result.token ?? null);
    });
  }

  function revoke() {
    setError(null);
    startTransition(async () => {
      const result = await revokeJarvisToken();
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setView(null);
      setToken(null);
    });
  }

  const envBlock = token
    ? `SIMPLEOBRA_URL=${jarvisPublicUrl(
        typeof window === "undefined" ? null : window.location.origin,
      )}
SIMPLEOBRA_TOKEN=${token}`
    : null;

  return (
    <section className="mt-8 rounded-md border border-border bg-surface/60 p-4">
      <h2 className="font-display text-lg tracking-tight">Jarvis</h2>
      <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
        Jarvis consulta la caja, las obras y el informe de cada una. También crea y
        edita obras, clientes y proveedores, arma presupuestos y certificaciones,
        sube facturas y carga un recibo desde la foto de un cheque. Si falta un
        dato, lo pide. El token se genera acá y se pega en el{" "}
        <span className="font-medium">.env</span> de Jarvis. Generar uno nuevo deja
        sin efecto el anterior.
      </p>

      {view ? (
        <p className="mt-3 text-sm">
          Token activo <span className="font-mono">{view.prefix}…</span>
          {formatWhen(view.createdAtIso)
            ? ` · creado ${formatWhen(view.createdAtIso)} (Argentina)`
            : ""}
          {view.lastUsedAtIso
            ? ` · último uso ${formatWhen(view.lastUsedAtIso)}`
            : " · todavía no se usó"}
        </p>
      ) : (
        <p className="mt-3 text-sm text-muted-foreground">No hay un token activo.</p>
      )}

      {envBlock ? (
        <pre className="mt-3 overflow-x-auto rounded-md border border-border bg-background p-3 text-xs">
          {envBlock}
        </pre>
      ) : null}

      {token ? (
        <p className="mt-2 text-sm text-muted-foreground">
          Copialo ahora. SimpleObra no lo vuelve a mostrar. Jarvis llama a{" "}
          <span className="font-mono">GET /api/jarvis/cash</span>,{" "}
          <span className="font-mono">GET /api/jarvis/projects</span> y{" "}
          <span className="font-mono">POST /api/jarvis/cash-movements</span> con{" "}
          <span className="font-mono">Authorization: Bearer</span>.
        </p>
      ) : null}

      {error ? (
        <p className="mt-3 text-sm text-danger" role="alert">
          {error}
        </p>
      ) : null}

      <div className="mt-4 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={generate}
          disabled={pending}
          className="rounded-md bg-accent px-3 py-2 text-sm font-medium text-accent-foreground disabled:opacity-60"
        >
          {pending ? "Generando…" : view ? "Generar otro token" : "Generar token"}
        </button>
        {view ? (
          <button
            type="button"
            onClick={revoke}
            disabled={pending}
            className="rounded-md border border-border px-3 py-2 text-sm disabled:opacity-60"
          >
            Revocar
          </button>
        ) : null}
      </div>
    </section>
  );
}
