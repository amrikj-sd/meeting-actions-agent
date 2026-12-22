// Scoring: compare what a run produced with what a person expects from the meeting.
//
// A "matcher" is a list of alternatives; each alternative is a list of words that
// must all appear (case-insensitive) in the task's title + quote, or in one
// decision / open question. Example: [["release notes"], ["notes"]].

export type Matcher = string[][];

export type ExpectedTask = {
  label: string;
  match: Matcher;
  owner_email?: string; // "" means "must be unassigned"; leave out to not check
  due_date?: string | string[]; // "" means "no date"; a list means any of these
  optional?: boolean; // not required, but if the run creates it, owner/due are checked
};

export type EvalCase = {
  meeting_id: string;
  today: string;
  tasks: ExpectedTask[];
  decisions: { label: string; match: Matcher }[];
  open_questions: { label: string; match: Matcher }[];
};

export type ActualTask = { title: string; owner_email: string; due_date: string; source_quote: string };
export type ActualSummary = { decisions: string[]; open_questions: string[] } | null;

export type CheckKind = "found" | "owner" | "due" | "extra" | "decision" | "question";
export type Check = { kind: CheckKind; label: string; pass: boolean; detail?: string };

export type Score = { checks: Check[]; passed: number; total: number; score: number };

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

export function matches(m: Matcher, text: string): boolean {
  const t = norm(text);
  return m.some((alt) => alt.every((w) => t.includes(norm(w))));
}

const ownerOk = (e: ExpectedTask, a: ActualTask) => e.owner_email === undefined || a.owner_email === e.owner_email;
const dueOk = (e: ExpectedTask, a: ActualTask) =>
  e.due_date === undefined || [e.due_date].flat().includes(a.due_date);
const show = (v: string) => (v === "" ? "(empty)" : v);

export function score(c: EvalCase, tasks: ActualTask[], summary: ActualSummary): Score {
  const checks: Check[] = [];
  const used = new Set<number>();

  // Required tasks claim their best match first; optional ones take what is left.
  const ordered = [...c.tasks].sort((a, b) => Number(!!a.optional) - Number(!!b.optional));
  for (const e of ordered) {
    let best = -1;
    let bestPoints = -1;
    tasks.forEach((a, i) => {
      if (used.has(i) || !matches(e.match, `${a.title} ${a.source_quote}`)) return;
      const points = Number(ownerOk(e, a)) + Number(dueOk(e, a));
      if (points > bestPoints) [best, bestPoints] = [i, points];
    });

    if (best === -1) {
      if (e.optional) continue;
      checks.push({ kind: "found", label: e.label, pass: false, detail: "no matching task" });
      if (e.owner_email !== undefined) checks.push({ kind: "owner", label: e.label, pass: false, detail: "task missing" });
      if (e.due_date !== undefined) checks.push({ kind: "due", label: e.label, pass: false, detail: "task missing" });
      continue;
    }

    used.add(best);
    const a = tasks[best];
    if (!e.optional) checks.push({ kind: "found", label: e.label, pass: true });
    if (e.owner_email !== undefined) {
      checks.push({
        kind: "owner", label: e.label, pass: ownerOk(e, a),
        detail: `expected ${show(e.owner_email)}, got ${show(a.owner_email)}`,
      });
    }
    if (e.due_date !== undefined) {
      checks.push({
        kind: "due", label: e.label, pass: dueOk(e, a),
        detail: `expected ${[e.due_date].flat().map(show).join(" or ")}, got ${show(a.due_date)}`,
      });
    }
  }

  tasks.forEach((a, i) => {
    if (!used.has(i)) {
      checks.push({ kind: "extra", label: a.title, pass: false, detail: `unexpected task (owner ${show(a.owner_email)})` });
    }
  });

  for (const [kind, expected, actual] of [
    ["decision", c.decisions, summary?.decisions],
    ["question", c.open_questions, summary?.open_questions],
  ] as const) {
    for (const e of expected) {
      const pass = !!actual?.some((text) => matches(e.match, text));
      checks.push({ kind, label: e.label, pass, detail: pass ? undefined : summary ? "not mentioned" : "no summary" });
    }
  }

  const passed = checks.filter((x) => x.pass).length;
  return { checks, passed, total: checks.length, score: checks.length ? passed / checks.length : 0 };
}
