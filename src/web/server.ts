// Local web UI: run the old workflow, the agent (with approvals in the browser) and the eval.
//
//   npm run web      # then open http://localhost:3000
//
// The agent and the eval run as child processes, exactly as on the command line;
// their output is streamed to the page with server-sent events.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { extractTasks } from "../baseline.js";

const PORT = Number(process.env.PORT || 3000);
const ROOT = process.cwd();
const TSX = fileURLToPath(import.meta.resolve("tsx/cli"));
const HTML = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.html");
const TRANSCRIPTS = path.join(ROOT, "data", "transcripts");

const runs = new Map<string, ChildProcess>(); // run id -> agent process waiting for approvals

const meetings = () =>
  fs.readdirSync(TRANSCRIPTS).filter((f) => f.endsWith(".txt")).map((f) => f.slice(0, -4)).sort();

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function latestEval(): unknown {
  const dir = path.join(ROOT, "out", "eval");
  if (!fs.existsSync(dir)) return null;
  const latest = fs.readdirSync(dir).filter((d) => fs.existsSync(path.join(dir, d, "results.json"))).sort().pop();
  return latest ? { run: latest, results: JSON.parse(fs.readFileSync(path.join(dir, latest, "results.json"), "utf8")) } : null;
}

// Start a child process and stream its output lines to the browser as events.
function stream(res: http.ServerResponse, args: string[], env: NodeJS.ProcessEnv, onDone: () => unknown, runId?: string) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  const send = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
  const child = spawn(process.execPath, [TSX, ...args], { cwd: ROOT, env: { ...process.env, ...env } });
  if (runId) runs.set(runId, child);
  send({ type: "start", runId });

  let buf = "";
  const onData = (chunk: Buffer) => {
    buf += chunk.toString();
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const text of lines) send({ type: "line", text });
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.on("close", (code) => {
    if (buf) send({ type: "line", text: buf });
    if (runId) runs.delete(runId);
    send({ type: "end", code, result: onDone() });
    res.end();
  });
  res.on("close", () => {
    if (child.exitCode === null) child.kill(); // page closed: stop the run
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  const id = url.searchParams.get("id") ?? "";
  const known = meetings().includes(id);

  try {
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(fs.readFileSync(HTML));
    }
    if (url.pathname === "/api/meetings") return json(res, 200, meetings());
    if (url.pathname === "/api/transcript") {
      if (!known) return json(res, 404, { error: "unknown meeting" });
      return json(res, 200, { text: fs.readFileSync(path.join(TRANSCRIPTS, `${id}.txt`), "utf8") });
    }
    if (url.pathname === "/api/baseline") {
      if (!known) return json(res, 404, { error: "unknown meeting" });
      return json(res, 200, extractTasks(fs.readFileSync(path.join(TRANSCRIPTS, `${id}.txt`), "utf8")));
    }
    if (url.pathname === "/api/agent") {
      if (!known) return json(res, 404, { error: "unknown meeting" });
      const runId = new Date().toISOString().replace(/[:.]/g, "-");
      const outDir = path.join(ROOT, "out", "web", `${id}-${runId}`);
      const auto = url.searchParams.get("auto") === "1";
      const read = (f: string) => (fs.existsSync(path.join(outDir, f)) ? JSON.parse(fs.readFileSync(path.join(outDir, f), "utf8")) : null);
      return stream(
        res,
        [path.join("src", "agent.ts"), id, ...(auto ? ["--yes"] : [])],
        { OUT_DIR: outDir, APPROVAL_STDIN: "1" },
        () => ({ tasks: read(`${id}-tasks.json`) ?? [], summary: read(`${id}-summary.json`), outDir: path.relative(ROOT, outDir) }),
        runId,
      );
    }
    if (url.pathname === "/api/approve" && req.method === "POST") {
      const child = runs.get(url.searchParams.get("run") ?? "");
      if (!child?.stdin?.writable) return json(res, 404, { error: "run not found" });
      child.stdin.write(url.searchParams.get("answer") === "y" ? "y\n" : "n\n");
      return json(res, 200, { ok: true });
    }
    if (url.pathname === "/api/eval/latest") return json(res, 200, latestEval());
    if (url.pathname === "/api/eval/run") {
      return stream(res, [path.join("src", "eval", "run.ts")], {}, latestEval);
    }
    json(res, 404, { error: "not found" });
  } catch (err) {
    json(res, 500, { error: String(err) });
  }
});

server.listen(PORT, "127.0.0.1", () => console.log(`Open http://localhost:${PORT}`));
