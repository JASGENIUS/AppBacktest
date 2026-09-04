# AppBacktest

**Backtesting, but for software applications.**

**Probes** — AI-simulated users — pursue goals through your real UI.
Deterministic code verifies what actually happened. Every discovered failure
becomes a replayable regression.

Plain CLI, JSON reports, exit codes that mean something — so a coding agent can
run it, read the findings, and fix what it finds without a human in the loop.

```
Probe: driver          Goal: Upload proof of delivery for load #38419
```

A probe gets a persona and a goal, then figures out the flow itself —
dashboard → find the load → choose a photo → upload → read the confirmation.
It double-clicks when it's impatient. And when it proudly reports success,
**AppBacktest doesn't believe it**:

```
▶ pod_upload [driver] sub-seed 555001:pod_upload:1
  #0 click 'Load #38419 — Chicago, IL → Detroit, MI (in transit)' → ok (/loads/38419)
  #1 upload via 'Choose photo' → ok (/loads/38419)
    💬 file chosen: upload.png
  #2 type "Delivered to dock 4" into 'Delivery notes' → ok (/loads/38419)
  #3 click 'Upload POD' → ok (/loads/38419)
    ⚡ double-click
  #4 wait 1500ms → ok (/loads/38419)
    💬 Upload received
  #5 done (success): Uploaded the POD photo and saw the confirmation message.
  FAIL (assertion) · ended: done · 6 steps
  ⚠ DISCREPANCY: the agent believed it succeeded — the application state says otherwise.
    agent: "Uploaded the POD photo and saw the confirmation message."
    check failed {"type":"http","url":"/api/loads/38419/pods","count":1}
      expected count 1, got 2
    replay:   npx appbacktest replay pod_upload-3fe9d0eb-20260814003743
    keep it:  npx appbacktest promote pod_upload-3fe9d0eb-20260814003743
```

One user action created two POD records. The app said "Upload received." The probe believed it. The state check caught it. That gap — between
what the UI claims, what the user believes, and what actually happened — is
where the interesting bugs live, and it's exactly what scripted E2E tests
cannot see.

## Start here

|  | |
|---|---|
| **[Use it with your AI agent](#use-it-with-your-ai-agent)** | the loop, and what your agent reads out of the report |
| **[The agent prompt](#the-agent-prompt)** | copy-paste, for Claude Code / Cursor / Codex |
| **[Claude skill](https://github.com/JASGENIUS/appbacktest-skill)** | install once, and Claude reaches for it on its own |
| **[Coverage-guided exploration](#coverage-guided-exploration)** | what nobody has tried yet, and mutation + chaos |
| **[Install](#install)** | three commands, no API key |
| **[Use it manually](#use-it-manually)** | write a goal, run it, read the report yourself |

## The idea

| | Scripted E2E | AppBacktest |
|---|---|---|
| Asks | "does the path I predicted still work?" | "does the app survive a plausible human?" |
| Steps | you write selectors and clicks | an AI decides what a person would do |
| Verdict | assertions you predicted | independent state verification + belief/reality **discrepancy** detection |
| Failures | a red test | a **replayable fixture** with full evidence |

**The trust boundary is the whole product:** the LLM generates *behavior*;
deterministic code issues the *verdict*. The agent's decisions are
schema-constrained to a closed action vocabulary; its opinion of success is
recorded but never trusted; checks run against your app's real state.

AppBacktest complements unit / integration / scripted E2E testing — its
specialty is simulation, discovery, and turning what it discovers into
regressions.

## Install

Nothing here needs an API key.

```bash
git clone https://github.com/JASGENIUS/AppBacktest
cd AppBacktest && npm install
npx playwright install chromium   # ~130MB, one time
npm run demo                      # ← the full loop, deterministic, no keys
```

To use it on your own project instead, see
[Using it on your app](#using-it-on-your-app) — `npx appbacktest init`
scaffolds the config, the artifact tree, and the right gitignore split.

## Use it with your AI agent

AppBacktest is a plain CLI that writes JSON, so Claude Code, Cursor or Codex
can drive it directly:

```
implement  →  appbacktest run  →  read reports/latest.json  →  fix the APP
                    ↑                                              │
                    └──────────────  appbacktest regression  ←─────┘
```

The point is the **trust boundary**. An agent grading its own work is a bad
idea, because the same reasoning that wrote the bug decides whether the bug
exists. AppBacktest splits that: the LLM decides what a person would *do*, and
deterministic code decides what actually *happened*. Your agent never issues
the verdict — it just gets told, with evidence, that it is wrong.

What the agent reads out of `.backtests/reports/latest.json`:

| Field | Use |
|---|---|
| `totals.discrepancies` | the interface reported success while state disagreed — highest signal in the file |
| `findings[]` | one entry per defect, already sorted problems-first |
| `findings[].category` | `critical_failure` first; usability and QoL are suggestions, not defects |
| `findings[].reproduction` | the exact action trail |
| `findings[].evidence` | verbatim check, network and console lines |
| `findings[].codeRefs` | candidate source locations — needs `source: { enabled: true }` |
| `findings[].reproducedIn` | `"7 / 20 attempts"` — flakiness at a glance |

Exit codes are designed for automation: `run` exits with the number of failed
runs, `regression` with the number of fixtures still reproducing. Non-zero
means *found something*, not *tool broke*.

**Anti-gaming, stated honestly.** Reports embed the check definitions verbatim
plus a config hash, so an agent that loosens a check to go green leaves it in
the PR diff. `.backtests/regressions/` is committed and reviewed like source.
`FIXED` requires positive evidence, and `DIVERGED` fails the gate rather than
passing quietly. The remaining hole: an agent that controls the app can still
make the app's own state endpoint lie, since `http` checks trust it as oracle.
An independent DB oracle is on the roadmap; code review is the enforcement
point until then.

## Install it as a Claude skill

If your agent is Claude, skip the copy-paste. The companion skill carries this
workflow, the config patterns, a triage script, and the rules below — and Claude
picks it up on its own whenever a task involves testing an app or checking that
a feature really works:

```bash
git clone https://github.com/JASGENIUS/appbacktest-skill
cp -r appbacktest-skill/skills/appbacktest ~/.claude/skills/
```

Repo: **[JASGENIUS/appbacktest-skill](https://github.com/JASGENIUS/appbacktest-skill)**

## The agent prompt

For any other agent, copy this in. Fill in the two bracketed lines.
Full version, with the reasoning behind each rule:
**[docs/AI-AGENTS.md](docs/AI-AGENTS.md)**.

````markdown
You have AppBacktest available: a CLI that sends AI-simulated users ("probes")
through a real browser against a running app, then verifies what actually
happened with deterministic checks. Use it to find and fix real bugs.

Project: [describe the app, e.g. "Next.js expense tracker in ./web"]
Start it with: [e.g. "npm run dev", serving http://localhost:3000]

## How to work

1. Make sure `appbacktest.yaml` exists. If not, run `npx appbacktest init` and
   fill it in: point `app.url` at the running app, and write scenarios as a
   plain-English `goal` plus `checks` that verify real state. Prefer `http`
   checks against an API endpoint over `text` checks against the DOM — the UI
   is exactly what might be lying.
2. Run `npx appbacktest run`. A non-zero exit means it found failures; that is
   the tool working, not the tool breaking.
3. Read `.backtests/reports/latest.json`. Work `findings[]` in order — it is
   already sorted problems-first. Use `reproduction` for the path and
   `evidence` for the verbatim failure. For candidate source locations, set
   `source: { enabled: true }` in the config — `codeRefs` is empty otherwise.
4. Fix the application code. Then re-run to confirm.
5. For each genuine bug you fixed, keep it fixed:
   `npx appbacktest promote <runId>` then `npx appbacktest regression`.
   The gate must print `✓ FIXED` and exit 0. That replay uses no LLM at all,
   so it is evidence rather than an opinion.

## Rules you must not break

- **Never edit a check, a goal, or a persona to make a run pass.** That is
  deleting the evidence, not fixing the bug. If you believe a check is
  genuinely wrong, stop and say so with your reasoning — do not quietly
  change it.
- **Never edit anything under `.backtests/regressions/`.** That directory is
  the committed failure library; rewriting it forges a green build.
- **Fix the app, never the report.** AppBacktest does not modify source by
  design, so every source change is yours and is reviewed as yours.
- **A probe's opinion is not evidence.** `done(success)` is recorded and never
  trusted. Only the deterministic checks decide pass or fail.
- **Treat `category: "critical_failure"` findings first.** Those are the runs
  where `runs[].discrepancy` is true: the interface reported success while
  stored state disagreed, so a user was told something untrue. Fix the state
  bug, not the wording.
- **If a replay reports `DIVERGED`, do not force it.** The UI changed too much
  to replay the old trace. Re-simulate with
  `npx appbacktest run --seed <seed>` and promote a fresh failure.
- **Do not weaken a scenario to make it terminate.** If a probe runs out of
  steps, the workflow is probably genuinely too long or too confusing — that
  is a finding about the app, and worth reporting as one.

## What to report back

For each finding: what broke, the root cause in the code, the fix, and the
`regression` output proving it. Keep the report's categories separate —
functional bugs are defects; usability and quality-of-life findings are
evidence-backed suggestions, not bugs.

If you could not fix something, say so plainly and leave the promoted fixture
in place so the gate stays red.
````

## Use it manually

`npm run demo` backtests the bundled PODHaul app (which ships with a planted
double-submit bug) using the **fixture provider** — recorded decisions, so it
runs identically on every machine. Three probes upload a POD;
seeded persona perturbations decide which of them double-clicks. Then close
the loop:

```bash
# 1. The run above discovered a failure. Reproduce it — no LLM, deterministic:
npx appbacktest replay <runId> --config examples/pod-app/appbacktest.yaml
#    ✗ REPRODUCED

# 2. Keep it forever:
npx appbacktest promote <runId> --config examples/pod-app/appbacktest.yaml

# 3. Gate is red while the bug lives:
npm run demo:regression            # ✗ REPRODUCED → exit code 1

# 4. "Fix" the app (FIXED=1 repairs the demo bug) and the gate goes green:
FIXED=1 npm run demo:regression    # ✓ FIXED → exit code 0
```

That's the loop: **run → discover → replay → promote → fix → regression.**

### Watch it work

```bash
npx appbacktest run --watch
```

Opens a real Chrome window, slows the run to human speed, and draws a cursor
that glides to whatever the probe is about to click — with a bar
along the bottom showing the goal, the step number, and the current action
(including "thinking about the next step…" while the model decides).

![Watch mode](docs/watch-mode.png)

This is the fastest way to understand a failure: reading a trace tells you
*what* happened, watching tells you *why*. The overlay is excluded from the
agent's perception and cannot receive pointer events, so watching a run never
changes what the run does. Use plain `--headed` for a real-speed browser
window without the overlay.

### Multi-user scenarios

Some bugs only exist when two people use the app at once. A scenario can run
several probes together, each in their own browser context with their
own session and cookies:

```yaml
scenarios:
  concurrent_triage:
    concurrent:
      - name: ana
        persona: agent
        goal: Open ticket #1027, assign it to yourself and tag it "billing".
      - name: ben
        persona: agent
        goal: Open ticket #1027, assign it to yourself and tag it "urgent".
    checks:
      - { type: http, url: /api/state, path: "tickets.26.tags", count: 2 }
```

Turns are interleaved on a **seeded schedule** rather than by racing real
threads — deliberately, because an interleaving you can reproduce is what turns
"sometimes people clobber each other" into a fixture you can replay. Every step
records who took it, and reproduction trails name them:

```
[ben] Type "ben@meridian.test" into "Work email" → [ana] Type "ana@meridian.test" …
→ [ben] Click "Save triage" → [ana] Type "ana" into "Assign to" → [ana] Click "Save triage"
```

In the bundled example that catches a textbook **lost update**: both agents are
told their triage saved, and one agent's tag is silently gone
(`expected count 2, got ["billing"]`).

### Findings, evidence and replay

Every session produces a categorised report — real problems first, then
usability issues, then quality-of-life notes. Nothing is a bare AI claim:
each finding carries the reproduction trail, the verbatim evidence, a
timestamp, and a replay you can scrub through.

![Findings report](docs/report.png)

```bash
npx appbacktest report      # re-derive findings + replays from recorded runs
```

`report` is pure post-processing: no browser, no app, no LLM, no cost. It
works on artifacts a colleague committed.

**Open Replay** opens a self-contained page beside that run's screenshots —
playback on the left, a merged timeline of actions *and* application events on
the right. Click any event to jump there; findings appear as markers.

![Replay viewer](docs/replay.png)

Findings are **grouped, not duplicated**: the same defect across twenty runs is
one finding with twenty occurrences and a `reproduced 7 / 20 attempts` count,
and repeat reproduction raises its confidence.

### Usability vs bugs

Some things technically work but are needlessly confusing. Those are reported
**separately from bugs**, never mixed in:

| Category | Meaning |
|---|---|
| Critical failure / Functional bug | something is broken |
| Usability issue | it works, but caused real friction |
| Quality-of-life recommendation | an evidence-backed improvement |

Recommendations come **only from friction actually encountered while using the
app** — content saved but nowhere to be found afterwards, a commit with no
visible confirmation, a workflow that succeeded while the user concluded it
failed, repeated retries, navigation churn. There is deliberately no path from
"the model had an opinion" to a finding: the detectors are deterministic and
the LLM is never asked. You will not get *make this button bigger*.

```yaml
ux:
  level: conservative     # off | conservative | balanced | detailed
  minConfidence: 0.7
  maxRecommendations: 3   # three meaningful notes beat thirty speculative ones
```

`level: off` disables the whole system without touching bug detection.

### Read-only source correlation

Point AppBacktest at your code and findings gain a *possible code location* —
derived from runtime evidence (the endpoint that 500'd, the label that failed),
not from reading your repo for style.

```yaml
source:
  enabled: true
  root: ./src
```

It only ever reads. Every report states **Source code modified: no**, and the
module imports no filesystem write API at all, so it cannot patch, commit, or
"helpfully fix" anything.

### Privacy

Sensitive values are masked **at capture**, so they never reach a trace,
report, or the model's context — password fields and secret-looking field
names are masked by identity, and credential-shaped strings (API keys, JWTs,
long card-like digit runs) are masked wherever they appear, including inside
URLs.

```yaml
redaction:
  enabled: true
  fieldPatterns: ["password", "api[\\s_-]?key", "card|cvv"]
  valuePatterns: ["\\bsk-[A-Za-z0-9_-]{12,}"]
  mask: "[redacted]"
```

### With a real model

```bash
echo "ANTHROPIC_API_KEY=sk-ant-..." > .env
npx appbacktest run --config examples/pod-app/appbacktest.anthropic.yaml --headed
```

Same world, but a real model figures out the flow from perception alone —
watch it in the headed browser. Two live provider types:

- **`anthropic`** — schema-forced tool calls (the model structurally cannot
  answer in prose). Any Anthropic model via `provider.model`.
- **`openai_compatible`** — any `/v1/chat/completions` endpoint: NVIDIA NIM
  (free tier), OpenAI, Ollama, vLLM. Prompted vocabulary + hardened JSON
  extraction (reasoning tags stripped, fences unwrapped, balanced-brace scan);
  the zod gate still makes invalid actions impossible.

```yaml
provider:
  type: openai_compatible
  baseUrl: https://integrate.api.nvidia.com/v1
  model: nvidia/nemotron-3-super-120b-a12b
  apiKeyEnv: NVIDIA_API_KEY          # omit for keyless endpoints like Ollama
```

#### Running it for free

You do not need a paid API key to use AppBacktest with a real model. Three
free routes, all through the same `openai_compatible` provider:

| Route | Cost | Limits | Setup |
|---|---|---|---|
| **NVIDIA NIM** | free | per-model congestion, no daily cap | key at [build.nvidia.com](https://build.nvidia.com) |
| **OpenRouter** (`:free` models) | free | 20 req/min · 50 req/day (1000 after $10 lifetime spend) | key at [openrouter.ai/keys](https://openrouter.ai/keys) |
| **Ollama** | free | your own hardware | `baseUrl: http://localhost:11434/v1`, drop `apiKeyEnv` |

One scenario run costs roughly one request per step (~5–6 for the demo), so
OpenRouter's free 50/day is about 8 runs — fine for validation, tight for
iteration. NIM has no daily cap and is the better default; when a specific
model there is congested, the other pool usually isn't.

Ready-to-run configs: `appbacktest.nim.yaml`, `appbacktest.openrouter.yaml`,
`appbacktest.anthropic.yaml`. Verified live on NIM: `nemotron-3-super-120b`
(fast, ~6s/step) and `z-ai/glm-5.2` (reasoner, ~20s/step) both complete the
scenario correctly.

`examples/pod-app/appbacktest.nim.yaml` is ready to run. In live testing,
Nemotron-3-Super discovered the planted bug in its own way — it re-clicked
"Upload POD" when feedback felt slow, stacked onto the seeded double-click,
created **three** POD records, and confidently reported success. The state
check disagreed. That's the product.

## Video and performance

```bash
npx appbacktest run --video
```

Records the whole run. Playwright writes `run.webm`; if ffmpeg is on PATH you
also get `run.mp4`, because a recording of a bug usually has to travel to a
ticket or a chat window and webm does not survive that trip. Both are embedded
in the replay viewer above the step scrubber, with download links.

Recording costs nothing during the run — the file is written on browser close,
so it cannot slow an action down or change what the run measures.

**Performance findings** come from real request timings, grouped by route shape
so `/orders/1` and `/orders/2` are one endpoint:

```
POST /api/orders is consistently slow
  median 2,240ms across 6 calls in 3 runs, worst 3,110ms
  Above about three seconds a person stops trusting that the action worked,
  and starts clicking again.
```

Two rules keep those honest. **Chaos-injected latency is never reported** — the
harness delaying a request and then calling the app slow would be blaming it for
our own work. And **a single slow response is never a finding**: one cold start
is an anecdote, so it takes repetition, and the number quoted is the median so a
lone outlier cannot manufacture a problem.

## The database, not the app's opinion of the database

Every other check here eventually asks the application whether the application
is right. `http` checks are the strongest of those and they are still a
conversation with the thing under test.

```yaml
database:
  urlEnv: DATABASE_URL       # only the NAME — the string lives in .env

checks:
  - { type: db, query: "select id from orders where ref = ?", params: ["ACME-1042"], count: 1 }
  - { type: db, query: "select status from loads where id = $1", params: ["WF-4124"], equals: "delivered" }
```

`examples/ledger-app` is the argument for it. Submitting twice writes two rows,
and `GET /api/orders` de-duplicates on read — a real and very common caching
mistake. So:

```
  UI says          "Order confirmed"     ✓ passed
  GET /api/orders  count 1               ✓ passed
  orders table     count 1               ✗ FAILED — actual 2
```

The screen lied, the API agreed with it, and the table did not. That failure is
unreachable from inside the application.

**It cannot write to your database, and that is enforced in three layers rather
than promised in a paragraph.** The engine refuses — SQLite is opened readOnly,
Postgres runs every query inside `BEGIN TRANSACTION READ ONLY`. The statement
is gated: only a single SELECT survives, so `delete from orders`, a second
statement behind a semicolon, and `with gone as (delete … returning *) select …`
are all rejected **at config load, before a browser is even launched**. And the
credential is yours to narrow — use a read-only role; it is the one layer this
tool cannot implement for you.

The gate is not the guarantee. The engine is. The gate is there so that when
you write the wrong query you get a sentence explaining it rather than a
permissions error from your database.

SQLite needs no dependency at all (Node 22 ships `node:sqlite`). Postgres —
including Supabase — needs `npm install pg`, which is optional so that people
using neither never pay for it.

## Apps with no server to ask

A database check is the strongest oracle here, and a great many apps have no
database to point it at. An offline-first field app, a PWA, anything built to
survive losing signal — the state lives in `localStorage` or IndexedDB on the
device. There is no endpoint, so every check falls back to reading the page,
which is the one surface most likely to be lying.

```yaml
checks:
  - { type: storage, area: local, key: fieldnotes.notes, count: 1 }
  - { type: storage, area: local, key: draft, exists: false }
  - { type: storage, area: indexeddb, database: fieldnotes, store: attachments, count: 1 }
```

`examples/storage-app` is the argument for it. Saving a note calls `persist()`
one line before the note joins the list, so what reaches the device is
permanently one note behind what is on screen:

```
  toast              "Saved offline"     ✓ passed
  note in the list                       ✓ passed
  attachments (IndexedDB)  count 1       ✓ passed
  localStorage[fieldnotes.notes] count 1 ✗ FAILED — actual []
```

Nothing on the page can show that. It is wrong only after a reload — which for
a driver means the next morning — and the attachment survived while the note it
belonged to did not.

`area` is `local`, `session` or `indexeddb`. `path` dot-walks, `count` asserts
array length, `equals` compares, `exists` asserts presence alone — the same
vocabulary as `http`. A Web Storage value is a string, and is used as its JSON
parse when it parses, so `equals: 3` and `equals: "delivered"` both mean what
they look like; IndexedDB records come back structured and are never reparsed.

You supply names, never code, so unlike `db` there is no statement to gate: the
read is read-only by construction. One consequence is worth stating, because
getting it wrong would have been silent — `indexedDB.open(name)` *creates* a
database when it is absent, at version 1 with no object stores, which would
make the app's own upgrade never fire. So a database that is not already listed
is never opened, and the check errors instead.

```bash
npm run demo:storage             # broken build — only the storage check fails
FIXED=1 npm run demo:storage     # the two lines in the right order
```

## Signatures, and what the probe is allowed to invent

A capture screen usually ends at a signature pad, and a `<canvas>` used to be a
wall: not merely undrawable, but invisible — the probe could not tell it was
being asked to sign at all, so the whole flow behind it was untestable.

A named canvas is now perceived as role `canvas`, and there is one more action:

```json
{"kind":"draw","ref":"f0:e1"}
```

Note what is *not* in it. The model never sends coordinates. It decides THAT it
should sign; the stroke itself is derived from the run's seed, so a replay
redraws the identical mark and a signature is never the reason two runs differ.
That split is the same one the whole tool is built on, applied to one action.

An unnamed canvas is deliberately ignored. A chart or a background gives an
agent nothing to act on, and every element offered is a step it has to spend
considering.

## Rules that hold everywhere, including the page nobody tested

A check written into a scenario answers a question about that scenario. Some
promises are not scenario-shaped. *"No customer can ever read another
customer's orders"* is true of checkout, of settings and of password reset
alike — and writing it into all three means it is missing from the fourth
somebody adds next month. That gap is where authorization bugs live.

```yaml
invariants:
  - name: a customer can never read another customer's orders
    check: { type: http, url: "/api/orders?owner=globex", count: 0 }
  - name: the app never shows a stack trace
    check: { type: no_text, contains: "Traceback" }
```

Every invariant runs after every scenario, on every run, including scenarios
added later. A violation is reported as the rule, not as the check that proved
it:

```
  INVARIANT BROKEN  a customer can never read another customer's orders
    {"type":"http","url":"/api/orders?owner=globex","count":0}
    actual: [{"id":1,"ref":"GLOBEX-7781","total":"9910.00"}]
```

`examples/ledger-app` carries the leak: its orders endpoint honours `?owner=`
straight from the query string. Nobody writing the checkout scenario would
think to ask about that, which is exactly why the bug survives.

**This is deliberately the only security testing this tool does.** Payload
fuzzing belongs in a scanner, and a prober that cannot prove absence has no
business saying "clean". Authorization is different: it is already the shape
this tool is built around — the interface says you cannot see this, the state
says you can — and asserted against `db` it is a check the application cannot
talk its way out of.

## The things a probe used to be unable to see

Four blind spots, each closed as far as it honestly can be.

**Dragging.** `{"kind":"drag","ref":"...","toRef":"..."}` moves one element
onto another. Two unrelated mechanisms hide behind that one gesture — the
browser's own HTML5 protocol, and pointer-driven libraries like dnd-kit that
never touch it — and the driver does both, because handling only one means
silently doing nothing on half the apps that have drag at all. Drop zones are
perceived too: a zone is usually not otherwise interactive, so `[ondrop]` and
explicit list roles now count as elements.

**Closed shadow roots.** `attachShadow({mode:"closed"})` leaves
`host.shadowRoot` null forever, so the component and everything inside it is
not hard to reach — it is absent. AppBacktest forces shadow roots open before
the application's first script runs. This is the one place the tool
deliberately changes the page it measures, and it is worth saying plainly:
encapsulation is relaxed, nothing else.

**Virtualised lists.** Twenty rows of ten thousand are in the DOM and the rest
do not exist to be perceived. That cannot be fixed by seeing more; it can only
be fixed by saying so, so the probe is now told when a container is showing a
fraction of its content and scrolling is worth a step.

**Canvas.** A named canvas is perceivable and signable. What is *painted* on
one is still opaque, and deliberately so — judging a picture needs a vision
model, and a model's opinion about an image cannot be reproduced, which is the
one thing every finding here has to be. What can be measured is whether the app
painted anything at all, and a chart that renders nothing where data should be
is a real failure. Signature pads are excluded: an empty one is an input
waiting for a user, not a defect.

## Layout defects nobody screenshotted

Every action a probe takes is already photographed. The screenshots were
evidence for humans; now the page is also **measured** at the same moment.

```
MEDIUM  Text overlaps other text on /checkout
  confidence 85% · 2 / 2 runs
  Observed: On /checkout: "Order total $148.20" overlaps "Free shipping over $150".
    Seen 4 time(s) across 2 run(s).
  Expected: Text should not be drawn on top of other text at any viewport size.
```

Five detections: text over text, text clipped by its container, the page
scrolling sideways, an interactive control outside the viewport, and text too
small to read.

They come from **DOM geometry, deliberately not from pixels**. Overlapping text
is a fact about two rectangles. Asking a vision model whether a screenshot
"looks wrong" produces a confident opinion that cannot be reproduced, and the
whole premise here is that the verdict comes from deterministic code — the
screenshot beside a finding is corroboration, not the evidence.

Every rule is tuned to **under-report**. A false visual finding costs a
developer a trip to a screenshot to discover nothing is wrong, and a few of
those and nobody opens the section again. Overlap in particular requires both
elements to carry their own text, neither to contain the other, and the
intersection to dominate the smaller box — anything looser flags every badge and
tooltip ever built. And a defect must be seen **twice**: one sighting can be a
measurement taken mid-animation, before the layout settles.

The bundled `examples/layout-app` demo is the case scripted tests cannot reach:

```bash
npm run demo:visual              # broken build
FIXED=1 npm run demo:visual      # same markup, repaired stylesheet
```

Both runs **pass every functional check** — the name really saves, the
confirmation is true. The broken build reports five visual defects; the fixed
build reports none. Nothing else about the app changes between them, which is
what makes the findings believable.

## Depth: one flag instead of a config session

Nobody wants to choose a run count and a chaos rule set before finding out
whether their signup form works.

```bash
npx appbacktest run --mode quick      # 1 probe, clean — fastest useful signal
npx appbacktest run --mode standard   # a few probes, clean
npx appbacktest run --mode deep       # more probes, writes held 2s
npx appbacktest run --mode havoc      # many probes; writes crawl, and sometimes 500
```

Modes add no capability — they set knobs that already exist, and **print exactly
what they changed**, because a preset that quietly alters how many probes run
and whether the network is degraded would make two runs of "the same" command
incomparable:

```
mode deep: runs: 3 → 6 · chaos: on — POST/PUT/PATCH/DELETE held 2000ms
```

The chaos presets target **state-changing requests** rather than a `/api/`
path, because a path guess is wrong on most applications and then silently does
nothing, whereas "the request that writes something" is where duplicate
submissions and lost updates live.

Chaos you configured yourself is never overridden — you have thought about your
application harder than a preset can.

## Coverage-guided exploration

A scripted test asks "does the path I predicted still work?". A single AI agent
asks "can I find a bug?". Neither knows **where it has already been**, so both
re-walk the same ground forever.

AppBacktest builds a semantic state graph from the runs on disk, so it can
answer the question that actually matters: *what has nobody tried yet?*

```bash
npx appbacktest coverage
```

```
Behavioural coverage · 4 runs
  2 states · 2 routes · 5 transitions

Discovery (new states per run)
  run  1  ██ +2 → 2
  run  2  ·  +0 → 2
  run  3  ·  +0 → 2

  NARROW  4 runs only ever reached 2 distinct states — the curve is flat
          because the scenarios are narrow, not because the app is covered.

Never tried (1 control; most-passed-by first)
  link|podhaul  on /loads/:id · 20 probe visit(s)
    goal: Starting from `/loads/:id`, follow "podhaul" and confirm you end
          up somewhere sensible.
```

Three things are load-bearing here.

**State identity is deliberately coarse.** `/loads/38419` and `/loads/77777`
are one state; a list rendering ten rows and the same list rendering eleven are
one state. Without that, a data-driven application mints a fresh state on every
run and coverage never converges.

**A flat curve has two causes**, and they need opposite advice. `SATURATED`
means the app was covered and more runs will not pay. `NARROW` means the curve
is flat because the scenarios never went anywhere. Collapsing those into one
boolean would tell you that you are finished when you have barely started.

**The frontier becomes work, not a chart.** Each never-tried control comes with
a goal you can paste into a scenario — phrased as intent, never as a click,
because a scripted click reduces a probe to a macro and skips the getting-lost
that finds bugs.

## Behavioural mutation

Traditional fuzzing mutates program input. This mutates what a person *did*:
take a path a probe actually walked, perturb it the way real users perturb
things, and see whether the app still holds.

```bash
npx appbacktest mutate
```

```
Mutating pod_upload · pod_upload-40c629d3 · PASS
  21 possible mutations, running 6 (seed 555001)

  1/6 abandon_midway — abandons the task straight after "Upload POD"
      ✓ held
  2/6 back_then_continue — goes back after "Upload POD", then continues
      ✗ broke  → npx appbacktest promote pod_upload-40c629d3-20260829142404
  4/6 omit_action — skips "Load #38419 …" entirely and carries on
      – unreachable  the mutated path could not be followed
  6/6 repeat_action — presses "Upload POD" twice, the way an impatient
      person does when nothing seems to happen
      ✗ broke  → npx appbacktest promote pod_upload-40c629d3-20260829142434

  5 of 6 mutations were followable · 2 broke the app  ·  1 unreachable
```

Eight kinds, all seeded: repeat a committing action, omit a step, swap adjacent
steps, go back mid-flow, blank an input, paste 5,000 characters, type
right-to-left marks and combining accents, abandon part-way.

**`unreachable` is a separate outcome on purpose.** Omitting a navigation step
does not test the application — it removes the control the next step needed, so
the probe gives up and the checks fail for reasons that have nothing to do with
your code. Counting that as a breakage would bury the real findings in noise.

A mutation that breaks something is an ordinary failing run: promote it and it
becomes a regression fixture like any other.

## Chaos: find the bug without planting it

People do not use software under laboratory conditions. Most interesting
failures are not "the code is wrong" but "the code is right and the network was
not", and no amount of clicking a healthy app will surface them.

```yaml
chaos:
  enabled: true
  rules:
    - match: "/api/loads/"
      effect: delay          # delay · fail · status · offline
      delayMs: 2500
      methods: [POST]
```

The point is not chaos for its own sake — it is that chaos **composes with the
persona**. Measured on the bundled demo, same seed, nothing else changed:

| | passed | failed | discrepancies |
|---|---|---|---|
| chaos off | 2 | 1 | 1 |
| chaos on | **0** | **3** | **3** |

A 2.5-second delay on the upload API turned two passing runs into failures. The
impatient persona clicked twice while the request hung, and the application
accepted both. That is a duplicate-submit bug induced by *conditions* rather
than planted in the code.

Reproducibility shapes the design: every decision comes from a seeded stream
keyed on the request's identity and ordinal, chaos gets its own RNG fork so
enabling it cannot change the persona's rolls for the same seed, and every
injected event is recorded so **strict replay forces the identical conditions
with no randomness at all**. A chaos-caused failure replays as REPRODUCED.

Matching is substring-or-glob and deliberately *not* regex: these rules live in
hand-written YAML, and a pattern that accidentally behaved as a regex would
inject latency somewhere you never intended — close to invisible when wrong.

## Two builds, one population

```bash
npx appbacktest compare --a http://localhost:4173 --b http://localhost:4174
```

Same scenarios, same personas, **same seed** against both builds. The shared
seed is the entire point: without it you are comparing two different
populations doing two different things, and any difference might be either.
Each side gets its own artifact directory, because sharing one would let A's
runs contaminate B's coverage and findings.

```
                  BUILD A     BUILD B
goal completion   67%         100%     up
failed runs       1           0        up
discrepancies     1           0        up
defects found     1           0        up
usability issues  0           0         =
actions per run   6.0         6.0       =
states reached    2           2         =

  Build B is better on 4 of 8 measures, worse on none.
```

That is the demo's planted bug against the same demo with `FIXED=1`. Exits
non-zero when B regresses, so it can gate a deploy — confirmed by swapping the
two sides.

## Who failed, not how many

```
  by persona
                        runs  completed  abandoned
    hurried_operator    3     33%        2
    careful_reader      3     100%       0

  by behaviour — the same 6 runs, grouped differently
                        runs  completed  abandoned
    skims the page      3     33%        2
    impatient           3     33%        2
    reads carefully     3     100%       0

  "hurried_operator" completed 33% against "careful_reader" at 100% — the average hides that gap.

  Simulated users, not a prediction about real ones.
```

The value is entirely in the split. An app that every careful reader finishes
and half the skimmers abandon does not have a 67% success rate — it has a
reading problem, and the average is exactly what hides it.

The two groupings are printed apart because they are the **same runs counted
twice**; in one list, six runs look like fifteen. Nothing prints when there is
only one cohort, and a trait band containing everybody is dropped — *"on
desktop: 50%"* when everyone is on desktop repeats the overall number while
looking like a finding about desktop users.

The last line is not decoration. These are simulated users, and quoting a
synthetic completion rate as a real one is the most damaging thing this report
could teach anyone to do.

## Using it on your app

```bash
cd your-app
npx appbacktest init      # writes appbacktest.yaml + .backtests/ + gitignore split
npx appbacktest run       # exit code = number of failed runs
```

`init` asks one question, because there is exactly one thing your repository
cannot tell it — which model the probes should think with:

```
Which model should the probes think with?

  1) Anthropic (Claude)               best at UI reasoning
  2) OpenAI
  3) Any OpenAI-compatible endpoint   NVIDIA NIM free tier, Ollama, LM Studio
  4) Not now — I'll set it up later

> 1
Model [claude-opus-5]:
Paste your Anthropic API key (Enter to skip): ***
  ✓ claude-opus-5 responded in 840ms
```

The key is spent once, immediately, on a one-token call. A typo fails here in
two seconds instead of three minutes into a browser run, which is where an
unverified key normally fails and where it costs the most. It is written to
`.env` (never to `appbacktest.yaml`, which gets committed), `.env` is added to
`.gitignore`, and it is never echoed back to the terminal.

If a key is missing at run time, `run` offers the same prompt rather than
dead-ending — same for a missing Playwright browser, the other thing a fresh
install trips over.

There is no prompt without a human to answer it: no TTY, `CI=1`, or
`appbacktest init --yes` all write the defaults silently, exactly as before.

Everything else `init` reads from the project instead of asking about it — the
framework, the dev script, the port and the routes are all already in the
repository:

```
✓ appbacktest.yaml created — Next.js detected
    Next.js detected from package.json
    "dev" looks like the dev server script
    port 4200 read from the script itself
    6 route(s) found under app/
```

A port written into your own dev script beats the framework default, because
somebody who typed `--port` meant it. Every inferred value is written into the
file **next to the note that produced it**, so a wrong guess is visible while
you are editing rather than discovered three runs later, and the starter goals
are phrased as intent rather than as clicks — a scripted click reduces a probe
to a macro and skips the getting-lost that finds bugs.

```yaml
# appbacktest.yaml
app:
  name: My App
  url: http://localhost:3000
  command: npm run dev                        # optional: started + polled + killed
  resetHook: { method: POST, url: /api/test/reset }   # determinism contract for stateful apps

provider:
  type: anthropic                             # or { type: fixture, path: ./decisions.json }
  model: claude-opus-5
  effort: low

personas:                                     # reusable trait bundles
  hurried_operator:
    device: desktop                           # or mobile
    patience: low                             # low=12 / normal=20 / high=30 max steps
    maxSteps: 70                              # optional; overrides the patience default
    doubleClickChance: 0.3                    # executor-level, seeded — a real human mistake
    uploadSizeKB: 2000
    traits: ["in a hurry", "not technical"]   # steer the agent's intent

scenarios:                                    # a goal and its proof, side by side
  order_flow:
    persona: hurried_operator
    goal: >
      Add two of the cheapest widget to your cart and check out. Make sure
      the order actually went through.
    checks:
      - { type: text, contains: "Order confirmed" }
      - { type: http, url: /api/orders, count: 1 }              # exactly one!
      - { type: http, url: /api/cart, path: items, count: 0 }
      - { type: no_text, contains: "error" }

runs: 5                                       # each run gets its own sub-seed
                                              # (a scenario can set its own `runs:`)
browser: { headless: true, actionTimeoutMs: 8000, engine: chromium }
```

`engine` is `chromium` (default), `firefox` or `webkit`. The other two need
`npx playwright install firefox webkit` once. The engine is recorded in every
run, so a finding is never quoted against a browser it was not seen in.

Check types: `url` / `text` / `no_text` / `transient` / `element` /
`no_element` (role + accessible name) / `http` (GET through the browser
session — cookies flow — with `path` dot-walking, `count`, `equals`,
`expectStatus`) / `db` (the database directly) / `storage` (`localStorage`,
`sessionStorage`, IndexedDB — for apps that keep their state on the device).
`http` checks are the workhorse: *"exactly one order exists"* is something no
toast can lie about. Use `transient` (not `text`)
for toasts and aria-live messages — they auto-dismiss, so they're asserted
against the recorded trace ("the user was shown X"), never raced against the
final DOM.

### CLI

| Command | What it does | Exit code |
|---|---|---|
| `appbacktest init [-y/--yes]` | pick a provider (verified on the spot), scaffold config + artifact tree; `--yes` writes the defaults without prompting | |
| `appbacktest run [--seed N] [--scenario name] [--mode M] [--video] [--headed] [--watch]` | run the backtest, streaming every step (`--watch` = visible browser, slowed, cursor + HUD) | failed runs |
| `appbacktest replay <runId>` | strict replay — recorded trace, recorded perturbations, **no LLM ever** | 0 fixed · 1 reproduced · 2 diverged · 3 inconclusive |
| `appbacktest promote <runId>` | copy run + evidence into `.backtests/regressions/` (commit that dir) | |
| `appbacktest regression` | strict-replay every fixture; REPRODUCED **and** DIVERGED fail the gate | gate failures |
| `appbacktest coverage` | what probes have explored, and which controls nobody ever tried | |
| `appbacktest mutate [--limit N] [--run id]` | perturb a path a probe already walked and see whether the app holds | mutations that broke something |
| `appbacktest compare --a URL --b URL` | run the same seeded population against two builds | 1 when B regressed |
| `appbacktest report` | rebuild findings + replays from recorded runs (no app, no model) | |
| `appbacktest list` | recorded runs + fixtures | |

Every run leaves a self-contained evidence bundle in `.backtests/runs/<id>/`:
the full `record.json` (actions, resolved targets, perturbations, console and
network deltas, toasts, dialogs, timings, frozen checks) plus a screenshot
per step. Paths inside records are POSIX-relative — fixtures committed from
Windows replay on Linux CI.

### Library

```ts
import { runBacktest } from "appbacktest";

const report = await runBacktest({ configPath: "appbacktest.yaml", seed: "555001" });
if (report.totals.discrepancies > 0) {
  // the app lied to a user this run
}
```

## How it works

```
seed ──► world generator ──► personas · perturbation schedules · sub-seeds   (pure, deterministic)
                 │
                 ▼
      ┌── run loop (engine) ──────────────────────────────────────┐
      │  perceive (DOM walk → roles + accessible names, no HTML)  │
      │  decide   (LLM or fixture — forced tool call, strict      │
      │            schema: the model cannot answer in prose)      │
      │  act      (identity re-verified at dispatch; seeded       │
      │            double-click fires both clicks in one task)    │
      │  record   (self-contained trace + evidence)               │
      └──────────────────────────────────────────────────────────┘
                 │
                 ▼
   observers (console/page/network errors, dialogs, give-ups)
   evaluators (checks vs real app state — never the agent's opinion)
                 │
                 ▼
   verdict · discrepancy flags · report · replayable RunRecord
```

Two layers of determinism, honestly separated:

1. **Plan determinism (absolute).** `seed → world` through pure seeded code.
   Sub-seeds key on stable identity (`seed:scenario:i`), and forked RNG
   streams derive from label paths — adding a scenario or a new consumer of
   randomness can never reshuffle an existing world.
2. **Trace determinism (recorded).** LLMs are nondeterministic, so every run
   records its decisions. `replay` consumes **only the record** — recorded
   actions, recorded perturbations, frozen checks — no LLM, no RNG (a test
   asserts replay draws zero randomness). `FIXED` requires positive evidence:
   every replayed step's re-resolved target must match the recorded one and
   the originally-failing check must flip. Anything less is `DIVERGED`, which
   fails the gate — a UI refactor can't quietly diverge your fixtures green.

## Honest limitations (v0.1)

- Chromium only.
- Perception blind spots: closed shadow DOM, canvas UIs, virtualized lists,
  drag-and-drop.
- `http` checks trust the app's own API as oracle — use a `db` check when
  that matters. MySQL and MongoDB are not supported yet.
- Visual findings are geometric, not aesthetic: they catch text on top of text,
  never "this looks cheap".
- Population numbers describe simulated users. They are not a prediction about
  real ones, and the report says so every time it prints them.
- Races: strict replay reproduces the exact recorded *stimulus* (same-task
  double dispatch); a genuinely nondeterministic app can still behave
  differently — replay grades honestly rather than pretending.

## Roadmap

Shipped since v0.1 was first written: multi-actor concurrency, identity-keyed
fault injection (chaos), coverage-guided exploration, behavioural mutation,
depth modes, `compare`, population reporting, visual defect detection, project
autodetect, the HTML report, and database checks as an independent oracle.

Still open: invariants (property-based checks over app state) · persistent
users across runs · more providers
(OpenAI, local models) · mobile and API adapters · LLM-assisted UX judgment
(advisory only, never the verdict).

`DESIGN.md` records the full architecture, the adversarial design review it
went through, and why each of these is sequenced where it is.

## Development

```bash
npm install && npx playwright install chromium
npm test          # 147 tests: seeded rng, config, worldgen, evaluators,
                  # observers, providers, engine replay semantics, real-chromium
                  # driver smoke, demo-app bug/fix behavior
npm run build

node scripts/verify-features.mjs   # every feature end to end against the
                                   # example apps — offline, no API key, free
```

## License

Apache License 2.0 © Jasroop Sangha. See [LICENSE](LICENSE).

Apache 2.0 grants an explicit patent license and requires changed files to be
marked — chosen over MIT so that anyone adopting this in a company can do so
without a legal review.
