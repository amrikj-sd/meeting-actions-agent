// AFTER, part 1: the workflow broken into tools.
// Each step of the old script becomes a small function with a clear input and
// output. The agent decides when to call them; the guardrails live here, in
// code, so the model cannot skip them.

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";

const DATA_DIR = path.join(process.cwd(), "data");
// OUT_DIR can be overridden so each eval run writes to its own empty folder.
const OUT_DIR = path.resolve(process.env.OUT_DIR || path.join(process.cwd(), "out"));

type TeamMember = { name: string; email: string; aliases: string[] };
type Task = { title: string; owner_email: string; due_date: string; source_quote: string };

export type ToolContext = {
  meetingId: string;
  autoApprove: boolean;
  transcript?: string; // set once get_transcript has run; used to check quotes
  createdTitles: Set<string>;
  summaryHandled?: boolean; // set once the summary is saved or declined
};

export class ToolError extends Error {}

// ---------- tool definitions sent to Gemini ----------

// Gemini Interactions API function tools: { type: "function", name, description, parameters }.
export const tools = [
  {
    name: "get_transcript",
    description: "Read the full transcript of a meeting. Call this first.",
    type: "function" as const,
    parameters: {
      type: "object",
      properties: { meeting_id: { type: "string", description: "Meeting id, e.g. product-sync" } },
      required: ["meeting_id"],
    },
  },
  {
    name: "lookup_user",
    description:
      "Find team members whose name or alias matches. Returns zero, one or several matches. " +
      "Only use an email if exactly one person matches.",
    type: "function" as const,
    parameters: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
  {
    name: "create_task",
    description:
      "Create one action item. A person approves each call before it is saved. " +
      "source_quote must be copied exactly from the transcript. " +
      "Use an empty string for owner_email when nobody clearly owns the item, and for due_date when no date was given.",
    type: "function" as const,
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short imperative title, e.g. 'Fix coupon double-discount bug'" },
        owner_email: { type: "string", description: "Email from lookup_user, or empty string if unassigned" },
        due_date: { type: "string", description: "YYYY-MM-DD, or empty string if no date was stated" },
        source_quote: { type: "string", description: "Exact words from the transcript that create this item" },
      },
      required: ["title", "owner_email", "due_date", "source_quote"],
    },
  },
  {
    name: "post_summary",
    description: "Save the meeting summary. Call once, after all tasks are created. A person approves it first.",
    type: "function" as const,
    parameters: {
      type: "object",
      properties: {
        summary: { type: "string", description: "3-5 sentence summary" },
        decisions: { type: "array", items: { type: "string" } },
        open_questions: { type: "array", items: { type: "string" } },
      },
      required: ["summary", "decisions", "open_questions"],
    },
  },
];

// ---------- input checks ----------
// Gemini does not guarantee that arguments match the schema, so check them here.

function str(input: Record<string, unknown>, key: string): string {
  const v = input[key];
  if (typeof v !== "string") throw new ToolError(`'${key}' must be a string`);
  return v;
}

function strArray(input: Record<string, unknown>, key: string): string[] {
  const v = input[key];
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new ToolError(`'${key}' must be a list of strings`);
  return v;
}

// ---------- implementations ----------

function loadTeam(): TeamMember[] {
  return JSON.parse(fs.readFileSync(path.join(DATA_DIR, "team.json"), "utf8"));
}

const normalize = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

async function approve(what: string, ctx: ToolContext): Promise<boolean> {
  console.log(`\n--- approval needed ---\n${what}`);
  if (ctx.autoApprove) {
    console.log("(auto-approved with --yes)");
    return true;
  }
  // APPROVAL_STDIN=1: the web UI answers through a pipe instead of a terminal.
  const viaPipe = process.env.APPROVAL_STDIN === "1";
  if (!process.stdin.isTTY && !viaPipe) return false; // no person present: deny
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(viaPipe ? "Approve? [y/N]\n" : "Approve? [y/N] ");
  rl.close();
  return answer.trim().toLowerCase() === "y";
}

function audit(entry: Record<string, unknown>) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.appendFileSync(path.join(OUT_DIR, "audit.log"), JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
}

function getTranscript(input: { meeting_id: string }, ctx: ToolContext): string {
  if (!/^[a-z0-9-]+$/.test(input.meeting_id)) throw new ToolError("meeting_id may only contain a-z, 0-9 and '-'");
  if (input.meeting_id !== ctx.meetingId) throw new ToolError(`This run may only read meeting '${ctx.meetingId}'`);
  const file = path.join(DATA_DIR, "transcripts", `${input.meeting_id}.txt`);
  if (!fs.existsSync(file)) throw new ToolError(`No transcript named '${input.meeting_id}'`);
  ctx.transcript = fs.readFileSync(file, "utf8");
  return ctx.transcript;
}

function lookupUser(input: { name: string }): string {
  const q = normalize(input.name);
  const matches = loadTeam().filter((m) =>
    [m.name, ...m.aliases].some((n) => normalize(n) === q || normalize(n).split(" ").includes(q)),
  );
  return JSON.stringify({ matches: matches.map(({ name, email }) => ({ name, email })) });
}

async function createTask(input: Task, ctx: ToolContext): Promise<string> {
  // Guardrail 1: every task must be grounded in the transcript.
  if (!ctx.transcript) throw new ToolError("Call get_transcript before create_task");
  if (!normalize(ctx.transcript).includes(normalize(input.source_quote))) {
    throw new ToolError("source_quote was not found in the transcript. Copy the words exactly.");
  }
  // Guardrail 2: owners must be real team members, or explicitly unassigned.
  if (input.owner_email && !loadTeam().some((m) => m.email === input.owner_email)) {
    throw new ToolError(`'${input.owner_email}' is not on the team. Use lookup_user, or leave owner_email empty.`);
  }
  // Guardrail 3: dates must be valid calendar dates.
  if (input.due_date && (!/^\d{4}-\d{2}-\d{2}$/.test(input.due_date) || isNaN(Date.parse(input.due_date)))) {
    throw new ToolError("due_date must be YYYY-MM-DD or empty");
  }
  // Guardrail 4: no duplicates.
  const key = normalize(input.title);
  if (ctx.createdTitles.has(key)) throw new ToolError("A task with this title already exists");

  const preview =
    `TASK  ${input.title}\n` +
    `owner ${input.owner_email || "UNASSIGNED"}\n` +
    `due   ${input.due_date || "none"}\n` +
    `quote "${input.source_quote}"`;
  // Guardrail 5: a person approves every write.
  if (!(await approve(preview, ctx))) {
    audit({ tool: "create_task", result: "declined", input });
    return "The reviewer declined this task. Do not retry it; continue with the others.";
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, `${ctx.meetingId}-tasks.json`);
  const existing: Task[] = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
  existing.push(input);
  fs.writeFileSync(file, JSON.stringify(existing, null, 2));
  ctx.createdTitles.add(key);
  audit({ tool: "create_task", result: "created", input });
  return `Created task: ${input.title}`;
}

async function postSummary(
  input: { summary: string; decisions: string[]; open_questions: string[] },
  ctx: ToolContext,
): Promise<string> {
  // Guardrail: one summary per run. Without this, a declined summary is re-sent until the turn limit.
  if (ctx.summaryHandled) {
    throw new ToolError("The summary was already saved or declined. Do not call post_summary again; finish with your report.");
  }
  const md =
    `# Meeting: ${ctx.meetingId}\n\n${input.summary}\n\n` +
    `## Decisions\n${input.decisions.map((d) => `- ${d}`).join("\n") || "- none"}\n\n` +
    `## Open questions\n${input.open_questions.map((q) => `- ${q}`).join("\n") || "- none"}\n`;
  ctx.summaryHandled = true;
  if (!(await approve(md, ctx))) {
    audit({ tool: "post_summary", result: "declined" });
    return "The reviewer declined the summary. Do not retry it; finish with your report.";
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, `${ctx.meetingId}-summary.md`), md);
  fs.writeFileSync(path.join(OUT_DIR, `${ctx.meetingId}-summary.json`), JSON.stringify(input, null, 2));
  audit({ tool: "post_summary", result: "saved" });
  return "Summary saved.";
}

// ---------- dispatcher ----------

export async function runTool(name: string, args: unknown, ctx: ToolContext): Promise<string> {
  const input = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  switch (name) {
    case "get_transcript":
      return getTranscript({ meeting_id: str(input, "meeting_id") }, ctx);
    case "lookup_user":
      return lookupUser({ name: str(input, "name") });
    case "create_task":
      return createTask(
        {
          title: str(input, "title"),
          owner_email: str(input, "owner_email"),
          due_date: str(input, "due_date"),
          source_quote: str(input, "source_quote"),
        },
        ctx,
      );
    case "post_summary":
      return postSummary(
        {
          summary: str(input, "summary"),
          decisions: strArray(input, "decisions"),
          open_questions: strArray(input, "open_questions"),
        },
        ctx,
      );
    default:
      throw new ToolError(`Unknown tool: ${name}`);
  }
}
