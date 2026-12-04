export type ProjectCandidate = {
  id: string;
  name: string;
  code: string;
  organizationName: string;
};

export type ProjectMatch<T extends ProjectCandidate = ProjectCandidate> =
  | { kind: "none" }
  | { kind: "one"; project: T }
  | { kind: "many"; projects: T[] };

export function foldText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function scoreProject(query: string, project: ProjectCandidate): number {
  const name = foldText(project.name);
  const code = foldText(project.code);
  const compactQuery = query.replace(/\s/g, "");
  const compactCode = code.replace(/\s/g, "");

  if (!name && !code) return 0;
  if (name === query || code === query || compactCode === compactQuery) {
    return 100;
  }
  if (query.length < 3) return 0;
  if (name.startsWith(query) || (query.startsWith(name) && name.length >= 4)) {
    return 90;
  }
  if (name.includes(query) || (query.includes(name) && name.length >= 4)) {
    return 80;
  }

  const tokens = query.split(" ").filter((token) => token.length >= 3);
  if (
    tokens.length > 0 &&
    tokens.every((token) => name.includes(token))
  ) {
    return 75;
  }
  return 0;
}

/** Elige una obra o deja la lista corta cuando el nombre es ambiguo. */
export function matchProjects<T extends ProjectCandidate>(
  query: string,
  projects: T[],
): ProjectMatch<T> {
  const folded = foldText(query);
  if (!folded) return { kind: "none" };

  const scored = projects
    .map((project) => ({ project, score: scoreProject(folded, project) }))
    .filter((row) => row.score >= 70)
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.project.name.localeCompare(b.project.name, "es"),
    );

  if (scored.length === 0) return { kind: "none" };

  const best = scored[0];
  const second = scored[1];
  const uniqueEnough =
    !second ||
    (best.score >= 100 && second.score < 100) ||
    best.score - second.score >= 20;

  if (uniqueEnough) return { kind: "one", project: best.project };
  return { kind: "many", projects: scored.slice(0, 5).map((row) => row.project) };
}
