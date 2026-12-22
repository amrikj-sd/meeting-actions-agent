// BEFORE: the "existing" rule-based workflow.
// It scans each line for commitment phrases and makes the speaker the owner.
// Run it to see where fixed rules break: reassigned work, items with no owner,
// relative dates, and requests addressed to someone other than the speaker.
//
//   npm run baseline -- product-sync

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const COMMITMENT = /\b(I'll|I will|will do|can you|please|someone should)\b/i;
const DATE = /\b(today|tomorrow|monday|tuesday|wednesday|thursday|friday|end of next week)\b/i;

export type BaselineTask = { speaker: string; due: string; text: string };

// The rules themselves, exported so the eval can score them.
export function extractTasks(transcript: string): BaselineTask[] {
  const tasks: BaselineTask[] = [];
  for (const line of transcript.split("\n").filter(Boolean)) {
    const [speaker, ...rest] = line.split(":");
    const text = rest.join(":").trim();
    if (!COMMITMENT.test(text)) continue;
    tasks.push({ speaker: speaker.trim(), due: text.match(DATE)?.[0] ?? "", text });
  }
  return tasks;
}

// Run only when called directly, not when the eval imports this file.
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const meetingId = process.argv[2] ?? "product-sync";
  const file = path.join("data", "transcripts", `${meetingId}.txt`);
  for (const t of extractTasks(fs.readFileSync(file, "utf8"))) {
    console.log(`[task] owner=${t.speaker.padEnd(5)} due=${(t.due || "-").padEnd(17)} "${t.text}"`);
  }
}
