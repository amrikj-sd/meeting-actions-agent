// AFTER, part 2: the agent loop (Gemini, Interactions API).
// Gemini reads the transcript, decides which tools to call and in what order,
// and the loop runs them. Approval, validation and logging happen in tools.ts.
//
//   npm run agent -- product-sync          # asks you to approve each write
//   npm run agent -- product-sync --yes    # auto-approve (demo only)
//   npm run agent -- product-sync --today=2026-03-02   # pretend it is another day (used by the eval)

import fs from "node:fs";
import { GoogleGenAI, ApiError } from "@google/genai";
import { tools, runTool, ToolError, type ToolContext } from "./tools.js";

// Load GEMINI_API_KEY (and optional GEMINI_MODEL) from .env if present.
if (fs.existsSync(".env")) process.loadEnvFile(".env");

const MODEL = process.env.GEMINI_MODEL || "gemini-flash-latest";
const MAX_TURNS = 20; // hard stop so a confused run cannot loop forever

const SYSTEM = `You turn meeting transcripts into action items.

Steps:
1. Call get_transcript.
2. Find every action item. Watch for work that was reassigned later in the meeting; only the final owner counts.
3. For each owner, call lookup_user. Use an email only when exactly one person matches.
4. Call create_task once per item, quoting the transcript exactly.
5. Call post_summary once, with the decisions and the open questions.

Rules:
- If nobody clearly owns an item, leave owner_email empty. Never guess an owner.
- Convert relative dates ("Wednesday", "end of next week") using today's date from the user message. If no date was stated, leave due_date empty.
- People who are not on the team cannot own tasks; mention them in open_questions instead.
- If a tool returns an error, fix the input and try again. If the reviewer declines something, move on.
- Finish with a two-line report: how many tasks were created and anything you were unsure about.`;

async function main() {
  if (!process.env.GEMINI_API_KEY) {
    console.error("GEMINI_API_KEY is not set. Put it in .env (see .env.example) or export it.");
    process.exit(1);
  }

  const meetingId = process.argv[2] ?? "product-sync";
  const ctx: ToolContext = {
    meetingId,
    autoApprove: process.argv.includes("--yes"),
    createdTitles: new Set(),
  };

  const ai = new GoogleGenAI({}); // reads GEMINI_API_KEY
  const todayArg = process.argv.find((a) => a.startsWith("--today="))?.slice("--today=".length);
  if (todayArg !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(todayArg) || isNaN(Date.parse(todayArg)))) {
    console.error("--today must be YYYY-MM-DD");
    process.exit(1);
  }
  const today = todayArg ?? new Date().toISOString().slice(0, 10);
  const answered = new Set<string>(); // function-call ids we have already answered

  // First turn: the request. Later turns: our tool results, chained to the
  // previous interaction so the server keeps the conversation history.
  let interaction = await ai.interactions.create({
    model: MODEL,
    system_instruction: SYSTEM,
    tools,
    input: `Process meeting "${meetingId}". Today is ${today}.`,
  });

  for (let turn = 1; turn <= MAX_TURNS; turn++) {
    if (interaction.status === "failed" || interaction.errors?.length) {
      console.error("Interaction failed:", JSON.stringify(interaction.errors ?? interaction.status));
      process.exit(1);
    }

    const calls = (interaction.steps ?? []).filter(
      (s): s is Extract<typeof s, { type: "function_call" }> => s.type === "function_call" && !answered.has(s.id),
    );

    if (calls.length === 0) {
      if (interaction.output_text) console.log(`\n[gemini] ${interaction.output_text}`);
      console.log(`\nDone in ${turn} turn(s). See out/ for tasks, summary and audit.log.`);
      return;
    }

    // Answer every call from this turn together, in one request.
    const results = [];
    for (const call of calls) {
      answered.add(call.id);
      console.log(`\n[tool] ${call.name} ${JSON.stringify(call.arguments)}`);
      try {
        const output = await runTool(call.name, call.arguments, ctx);
        results.push({ type: "function_result" as const, name: call.name, call_id: call.id, result: output });
      } catch (err) {
        if (!(err instanceof ToolError)) throw err;
        console.log(`[tool error] ${err.message}`);
        results.push({ type: "function_result" as const, name: call.name, call_id: call.id, result: err.message, is_error: true });
      }
    }

    interaction = await ai.interactions.create({
      model: MODEL,
      previous_interaction_id: interaction.id,
      system_instruction: SYSTEM,
      tools,
      input: results,
    });
  }

  console.error(`Stopped after ${MAX_TURNS} turns without finishing.`);
  process.exit(1);
}

main().catch((err) => {
  if (err instanceof ApiError) {
    console.error(`Gemini API error ${err.status}: ${err.message}`);
  } else {
    console.error(err);
  }
  process.exit(1);
});
