import { prisma } from "@/lib/prisma";
import {
  formatProjectLines,
  listTelegramOrganizations,
  listTelegramProjects,
  type AccessibleProject,
} from "@/features/telegram/lib/accessible-projects";
import { executeIntent } from "@/features/telegram/lib/execute";
import {
  applyAnswer,
  interpretMessage,
  mergeSlots,
  missingField,
  type BotIntent,
  type BotSlots,
} from "@/features/telegram/lib/interpret";
import { matchProjects, foldText } from "@/features/telegram/lib/match-projects";

const DIALOG_MS = 2 * 60 * 60 * 1000;

type StoredDialog = {
  intent: BotIntent | null;
  awaiting: string | null;
  slots: BotSlots;
};

export async function handleUserTurn(input: {
  userId: string;
  text: string;
  hasFile: boolean;
}): Promise<{ reply: string; clearFile: boolean }> {
  const text = input.text.replace(/\s+/g, " ").trim();
  const parsed = interpretMessage(text);
  if (parsed.cancel) {
    await clearDialog(input.userId);
    return {
      reply: "Listo, cancelé lo que estábamos cargando.",
      clearFile: true,
    };
  }

  let dialog = await loadDialog(input.userId);
  if (parsed.intent && parsed.intent !== dialog.intent) {
    dialog = { intent: parsed.intent, awaiting: null, slots: parsed.slots };
  } else if (dialog.awaiting && !parsed.intent) {
    const answered = applyAnswer(dialog.awaiting, text, dialog.slots);
    if (!answered.ok) {
      return {
        reply: "No entendí ese dato. Reformulalo o escribí cancelar.",
        clearFile: false,
      };
    }
    dialog = { ...dialog, slots: answered.slots, awaiting: null };
  } else if (parsed.intent) {
    dialog = {
      intent: parsed.intent,
      awaiting: null,
      slots: mergeSlots(dialog.slots, parsed.slots),
    };
  } else if (!dialog.intent && input.hasFile) {
    dialog = { intent: "invoice", awaiting: null, slots: dialog.slots };
  } else if (!dialog.intent) {
    return {
      reply:
        "No entendí qué querés cargar. Escribí /ayuda para ver cobros, pagos, avance, parte diario y el resto.",
      clearFile: false,
    };
  } else {
    dialog = {
      ...dialog,
      slots: mergeSlots(dialog.slots, parsed.slots),
    };
  }

  const projects = await listTelegramProjects(input.userId);
  let project: AccessibleProject | null = null;
  if (needsProject(dialog.intent) && projects.length === 0) {
    return {
      reply:
        "No tenés obras para cargar. Hace falta rol Admin, Dirección o Residente.",
      clearFile: false,
    };
  }
  if (needsProject(dialog.intent) && dialog.slots.obra) {
    const match = matchProjects(dialog.slots.obra, projects);
    if (match.kind === "none") {
      await saveDialog(input.userId, { ...dialog, awaiting: "obra" });
      return {
        reply: `No encontré una obra llamada «${dialog.slots.obra}».\n\n${formatProjectLines(projects, 12)}\n\nRespondé con el nombre o el código.`,
        clearFile: false,
      };
    }
    if (match.kind === "many") {
      await saveDialog(input.userId, {
        ...dialog,
        awaiting: "obra",
        slots: { ...dialog.slots, obra: undefined },
      });
      return {
        reply: `Hay varias obras parecidas a «${dialog.slots.obra}»:\n${formatProjectLines(match.projects, 5)}\n\nRespondé con el nombre o el código exacto.`,
        clearFile: false,
      };
    }
    project = match.project;
    dialog.slots.obra = project.name;
  }

  let organizationId = project?.organizationId ?? "";
  if (!needsProject(dialog.intent)) {
    const resolved = await resolveOrganization({
      userId: input.userId,
      slots: dialog.slots,
      awaitingOrg: dialog.awaiting === "org",
      text,
    });
    if (!resolved.ok) {
      await saveDialog(input.userId, {
        ...dialog,
        awaiting: resolved.awaiting ?? dialog.awaiting,
      });
      return { reply: resolved.reply, clearFile: false };
    }
    organizationId = resolved.id;
  }

  const missing = dialog.intent
    ? missingField(dialog.intent, dialog.slots, input.hasFile)
    : null;
  if (!dialog.intent || missing) {
    const awaiting = missing?.field ?? null;
    await saveDialog(input.userId, { ...dialog, awaiting });
    return {
      reply: missing?.question ?? "¿Qué querés cargar?",
      clearFile: false,
    };
  }

  const result = await executeIntent({
    intent: dialog.intent,
    userId: input.userId,
    slots: dialog.slots,
    project,
    organizationId,
  });
  if (result.ok) {
    await clearDialog(input.userId);
  } else {
    await saveDialog(input.userId, {
      ...dialog,
      awaiting: result.awaiting ?? null,
    });
  }
  return { reply: result.reply, clearFile: result.clearFile };
}

export async function clearDialog(userId: string) {
  await prisma.telegramDialog.delete({ where: { userId } }).catch(() => {});
}

function needsProject(intent: BotIntent | null) {
  return (
    intent != null &&
    intent !== "client" &&
    intent !== "supplier" &&
    intent !== "proposal" &&
    intent !== "cash"
  );
}

async function resolveOrganization(input: {
  userId: string;
  slots: BotSlots;
  awaitingOrg: boolean;
  text: string;
}): Promise<
  | { ok: true; id: string }
  | { ok: false; reply: string; awaiting?: string }
> {
  const orgs = await listTelegramOrganizations(input.userId);
  if (orgs.length === 0) {
    return {
      ok: false,
      reply:
        "No tenés permiso para cargar. Hace falta rol Admin, Dirección o Residente.",
    };
  }
  if (orgs.length === 1) return { ok: true, id: orgs[0].id };
  const query = input.awaitingOrg ? input.text : input.slots.party;
  if (query) {
    const folded = foldText(query);
    const hits = orgs.filter(
      (org) =>
        foldText(org.name) === folded || foldText(org.name).includes(folded),
    );
    if (hits.length === 1) return { ok: true, id: hits[0].id };
  }
  return {
    ok: false,
    awaiting: "org",
    reply: `¿En qué empresa?\n${orgs.map((org) => `· ${org.name}`).join("\n")}`,
  };
}

async function loadDialog(userId: string): Promise<StoredDialog> {
  const row = await prisma.telegramDialog.findUnique({ where: { userId } });
  if (!row || row.expiresAt.getTime() <= Date.now()) {
    if (row) await clearDialog(userId);
    return { intent: null, awaiting: null, slots: {} };
  }
  const slots =
    row.slots && typeof row.slots === "object" && !Array.isArray(row.slots)
      ? (row.slots as BotSlots)
      : {};
  const intent = isIntent(row.intent) ? row.intent : null;
  return { intent, awaiting: row.awaiting, slots };
}

async function saveDialog(userId: string, dialog: StoredDialog) {
  const expiresAt = new Date(Date.now() + DIALOG_MS);
  await prisma.telegramDialog.upsert({
    where: { userId },
    create: {
      userId,
      intent: dialog.intent,
      awaiting: dialog.awaiting,
      slots: cleanSlots(dialog.slots),
      expiresAt,
    },
    update: {
      intent: dialog.intent,
      awaiting: dialog.awaiting,
      slots: cleanSlots(dialog.slots),
      expiresAt,
    },
  });
}

function cleanSlots(slots: BotSlots): BotSlots {
  return JSON.parse(JSON.stringify(slots)) as BotSlots;
}

function isIntent(value: string | null | undefined): value is BotIntent {
  return (
    value === "invoice" ||
    value === "receipt" ||
    value === "payment" ||
    value === "certification" ||
    value === "daily" ||
    value === "punch" ||
    value === "inventory" ||
    value === "client" ||
    value === "supplier" ||
    value === "document" ||
    value === "cash" ||
    value === "task" ||
    value === "milestone" ||
    value === "change_order" ||
    value === "proposal" ||
    value === "budget_item"
  );
}
