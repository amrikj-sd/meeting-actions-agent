# Meeting notes → action items (agentic practice starter)

A small brownfield exercise. `src/baseline.ts` is the "existing" rule-based workflow.
`src/tools.ts` and `src/agent.ts` are the same workflow, broken into tools and driven by Gemini
(Google Gen AI SDK, Interactions API).

## Setup

```bash
npm install
cp .env.example .env  # then paste your key after GEMINI_API_KEY=
```

Get a key from Google AI Studio (https://aistudio.google.com/apikey). `.env` is git-ignored.
Optional: set `GEMINI_MODEL` in `.env` to use another model (default `gemini-flash-latest`).

```bash
# alternatively, without a .env file:
export GEMINI_API_KEY=...
```

## Run

```bash
npm run baseline -- product-sync        # before: regex rules, no AI
npm run agent -- product-sync           # after: agent asks you to approve each task
npm run agent -- product-sync --yes     # after, auto-approve (demo only)
```

Or in the browser, with Approve / Decline buttons for every task:

```bash
npm run web     # then open http://localhost:3000
```

Output goes to `out/`: `product-sync-tasks.json`, `product-sync-summary.md` (and `.json`) and `audit.log`.
Set `OUT_DIR` to write somewhere else, and `--today=YYYY-MM-DD` to resolve dates against a fixed day.

## Eval

```bash
npm run eval -- --target=baseline          # score the rule-based baseline (no API calls)
npm run eval                               # baseline, plus the agent if GEMINI_API_KEY is set
npm run eval -- --target=agent --runs=3    # the agent varies between runs: run it several times
npm run eval -- --case=ops-standup         # one case (comma-separate for several)
```

Each case in `data/evals/<meeting>.json` lists what a person expects from `data/transcripts/<meeting>.txt`:
the tasks (with owner and due date), the decisions and the open questions, and a fixed `today` so the dates can be checked.
A task matches when all the words of one of its `match` alternatives appear in the task's title or quote.

Checks per case:

- **found:** each expected task exists. **owner:** it has the right owner (`""` = must stay unassigned). **due:** it has the right YYYY-MM-DD date.
- **extra:** every task nobody expected counts as a failure (duplicates, cancelled work, things that are not tasks).
- **optional** tasks may or may not be created. If one is created, its owner is still checked.
- **decisions / questions:** the summary mentions each one.

Score = passed checks / all checks. The report also counts **tool errors**: guardrail rejections that the agent had to correct.
The agent runs with `--yes` in its own folder under `out/eval/<timestamp>/` (log, tasks, summary, audit), and `results.json` holds every check.

| Case | What it tests |
|---|---|
| `product-sync` | Question vs. commitment, reassigned work, unowned item, decision, open question |
| `design-review` | Alias ("Tommy"), person not on the team (Priya), cancelled task, "next Monday" |
| `ops-standup` | Hand-over mid-task, "one of us should", explicit date, a "no" that is a decision, not a task |

Baseline today: **29%**. To add a case, write a transcript and its expected JSON with the same name.

## How the workflow was broken down

| Old step (baseline) | New piece | Who decides |
|---|---|---|
| Read the file | `get_transcript` tool | Code |
| Regex for "I'll / please / can you" | Reading and understanding the conversation | Gemini |
| Speaker = owner | `lookup_user` tool + "never guess" rule | Gemini, checked by code |
| Regex for day names | Converting relative dates to YYYY-MM-DD | Gemini, checked by code |
| Print a line | `create_task` tool (approval required) | Person approves |
| — | `post_summary` tool (decisions, open questions) | Person approves |

## What the baseline gets wrong (look at its output)

- Makes Maya the owner of "Can you get a fix out?", which was a question to Tom.
- Makes Maya the owner of "Leo, please send the draft to legal".
- Gives the flaky tests to Tom, though nobody took them.
- Keeps Sara on the release notes after she handed them to Tom.
- Leaves "Wednesday" and "end of next week" as words, not dates.
- Misses the decision (no pricing launch until legal signs off) and the open question about Sam.

## Guardrails (in `src/tools.ts`, enforced by code, not the prompt)

0. **Argument checks:** every tool checks its arguments' types, because the model's arguments are not guaranteed to match the schema.
1. **Grounding:** every task needs a `source_quote` that exists in the transcript.
2. **Real owners only:** the owner email must be on `data/team.json`, or the task is left unassigned.
3. **Valid dates:** the due date is either YYYY-MM-DD or empty.
4. **No duplicates:** the same title can't be created twice.
5. **Human approval:** every write (task or summary) is shown to a person first. With no terminal attached and no `--yes`, writes are declined.
6. **Audit log:** every write or decline goes to `out/audit.log`.
7. **Turn limit:** the loop stops after 20 turns.

When a check fails, the error goes back to Gemini as a tool result, and Gemini corrects its input and tries again.

## Ideas to extend it

- Add your own transcript to `data/transcripts/` and run it.
- Add a `find_existing_task` tool so repeat meetings don't create duplicates.
- Ask for a confidence level per task and send low-confidence ones for review.
- Grow the eval: add harder transcripts, and use it to compare prompts or models (`GEMINI_MODEL`).

## Notes

- The Interactions API keeps the conversation on Google's side; each turn sends only the tool results plus `previous_interaction_id`.
- With a free-tier key, Google may use the prompts to improve its products. Use only sample data like the transcript included here.
