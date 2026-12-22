// Eval: run the baseline and/or the agent on every case in data/evals/ and score them.
//
//   npm run eval                                  # baseline, plus the agent if GEMINI_API_KEY is set
//   npm run eval -- --target=baseline             # no API calls
//   npm run eval -- --target=agent --runs=3       # the agent is not deterministic: run it several times
//   npm run eval -- --case=ops-standup            # one case (comma-separate for several)
//
// The agent runs with --yes (auto-approve) and --today=<case date>, and writes to
// its own folder under out/eval/<timestamp>/, so runs never mix with out/ or each other.

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { extractTasks } from "../baseline.js";
import { score, type ActualSummary, type ActualTask, type EvalCase, type Score } from "./score.js";

if (fs.existsSync(".env")) process.loadEnvFile(".env");

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const target = arg("target") ?? "both";
const runs = Number(arg("runs") ?? 1);
const timeoutSec = Number(arg("timeout") ?? 300);
const only = arg("case")?.split(",");

if (!["baseline", "agent", "both"].includes(target)) throw new Error("--target must be baseline, agent or both");
if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs must be a whole number of 1 or more");

const EVAL_DIR = path.join("data", "evals");
const cases: EvalCase[] = fs
  .readdirSync(EVAL_DIR)
  .filter((f) => f.endsWith(".json"))
  .sort()
  .map((f) => JSON.parse(fs.readFileSync(path.join(EVAL_DIR, f), "utf8")))
  .filter((c: EvalCase) => !only || only.includes(c.meeting_id));
if (cases.length === 0) throw new Error(`No eval cases found${only ? ` for ${only.join(", ")}` : ""}`);

const runDir = path.join("out", "eval", new Date().toISOString().replace(/[:.]/g, "-"));
type Result = { target: string; case: string; run: number; score: Score; toolErrors?: number; note?: string };
const results: Result[] = [];

// ---------- baseline ----------

const team: { name: string; email: string; aliases: string[] }[] = JSON.parse(
  fs.readFileSync(path.join("data", "team.json"), "utf8"),
);
const emailFor = (speaker: string) =>
  team.find((m) => [m.name, ...m.aliases].some((n) => n.toLowerCase() === speaker.toLowerCase()))?.email ?? "";

function runBaseline(c: EvalCase) {
  const transcript = fs.readFileSync(path.join("data", "transcripts", `${c.meeting_id}.txt`), "utf8");
  // The baseline has no titles, no dates beyond raw words, and no summary.
  const tasks: ActualTask[] = extractTasks(transcript).map((t) => ({
    title: t.text,
    owner_email: emailFor(t.speaker),
    due_date: t.due,
    source_quote: t.text,
  }));
  results.push({ target: "baseline", case: c.meeting_id, run: 1, score: score(c, tasks, null) });
}

// ---------- agent ----------

const TSX = fileURLToPath(import.meta.resolve("tsx/cli"));

function runAgentOnce(c: EvalCase, run: number): Promise<void> {
  const dir = path.join(runDir, "agent", c.meeting_id, `run-${run}`);
  fs.mkdirSync(dir, { recursive: true });
  const log = fs.openSync(path.join(dir, "agent.log"), "w");
  process.stdout.write(`  agent ${c.meeting_id} run ${run}/${runs} ... `);

  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [TSX, path.join("src", "agent.ts"), c.meeting_id, "--yes", `--today=${c.today}`],
      { env: { ...process.env, OUT_DIR: dir }, stdio: ["ignore", log, log] },
    );
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutSec * 1000);

    child.on("close", (code) => {
      clearTimeout(timer);
      fs.closeSync(log);
      const read = <T>(file: string, fallback: T): T =>
        fs.existsSync(path.join(dir, file)) ? JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) : fallback;
      const tasks = read<ActualTask[]>(`${c.meeting_id}-tasks.json`, []);
      const summary = read<ActualSummary>(`${c.meeting_id}-summary.json`, null);
      const logText = fs.readFileSync(path.join(dir, "agent.log"), "utf8");
      const toolErrors = (logText.match(/^\[tool error\]/gm) ?? []).length;
      const note = timedOut ? `timed out after ${timeoutSec}s` : code !== 0 ? `exited with code ${code}, see ${dir}/agent.log` : undefined;
      const s = score(c, tasks, summary);
      results.push({ target: "agent", case: c.meeting_id, run, score: s, toolErrors, note });
      console.log(`${pct(s.score)}${note ? `  (${note})` : ""}`);
      resolve();
    });
  });
}

// ---------- report ----------

const pct = (x: number) => `${Math.round(x * 100)}%`;
const count = (s: Score, kind: string) => {
  const c = s.checks.filter((x) => x.kind === kind);
  return `${c.filter((x) => x.pass).length}/${c.length}`;
};

function report() {
  const header = ["case", "target", "run", "score", "found", "owner", "due", "extra", "decis.", "quest.", "tool err"];
  const rows = results.map((r) => [
    r.case, r.target, String(r.run), pct(r.score.score),
    count(r.score, "found"), count(r.score, "owner"), count(r.score, "due"),
    String(r.score.checks.filter((x) => x.kind === "extra").length),
    count(r.score, "decision"), count(r.score, "question"),
    r.toolErrors === undefined ? "-" : String(r.toolErrors),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join("  ");
  console.log(`\n${line(header)}\n${widths.map((w) => "-".repeat(w)).join("  ")}`);
  rows.forEach((r) => console.log(line(r)));

  console.log("\nOverall (mean score over all runs):");
  for (const t of ["baseline", "agent"]) {
    const rs = results.filter((r) => r.target === t);
    if (rs.length === 0) continue;
    const scores = rs.map((r) => r.score.score);
    const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
    console.log(`  ${t.padEnd(8)} ${pct(mean)}  (min ${pct(Math.min(...scores))}, max ${pct(Math.max(...scores))}, ${rs.length} run(s))`);
  }

  console.log("\nFailed checks:");
  for (const r of results) {
    const failed = r.score.checks.filter((x) => !x.pass);
    if (failed.length === 0 && !r.note) continue;
    console.log(`\n  ${r.target} / ${r.case} / run ${r.run}${r.note ? `  [${r.note}]` : ""}`);
    for (const f of failed) console.log(`    ✗ ${f.kind.padEnd(8)} ${f.label}${f.detail ? `: ${f.detail}` : ""}`);
  }

  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "results.json"), JSON.stringify(results, null, 2));
  console.log(`\nFull results: ${path.join(runDir, "results.json")}`);
}

// ---------- main ----------

async function main() {
  if (target !== "agent") cases.forEach(runBaseline);

  if (target !== "baseline") {
    if (!process.env.GEMINI_API_KEY) {
      console.log("GEMINI_API_KEY is not set: skipping the agent. Put it in .env to score the agent too.");
    } else {
      console.log(`Running the agent (${cases.length} case(s) x ${runs} run(s)), output in ${runDir}`);
      // One at a time, to stay inside free-tier rate limits.
      for (const c of cases) for (let i = 1; i <= runs; i++) await runAgentOnce(c, i);
    }
  }
  report();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
