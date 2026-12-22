# Voice service (B)

Run `npm install` and `npm start` on Node 20.19 or newer. The service runs on
127.0.0.1:3001 and implements contract v1. `npm test` runs it against a fake
Bolna API and a fake clinic; it places no calls.

## Modes

`VOICE_MODE=mock` (default) simulates calls. Text intake replaces pending mock
intake for the same ID. Briefings deduplicate by booking ID.

`VOICE_MODE=live` places real calls through Bolna, only to `TEST_PATIENT_PHONE`
and `TEST_DOCTOR_PHONE`. Copy `.env.example` to `.env` and fill in the Bolna
API key, the intake and briefing agent IDs and the two consenting test numbers.
For separate live services set the same `DOCTOR_CALL_SECRET` in clinic, voice and
the Telegram watcher. The integrated launcher supplies this automatically.
Set `BOLNA_DEBRIEF_AGENT_ID` for the [post-visit doctor callback](../FOLLOWUPS.md).
The CLI, dashboard and scheduled timer use the same booking ID.

| Route | Live behaviour |
|-------|----------------|
| `POST /intakes` consent true | `POST /call` with the Intake agent, `user_data` `{intake_id, concern, details, language}` and `agent_data.language`, so the call opens in the patient's chat language. Returns 202 `pending/live`, or 502 `call_not_started`. Retrying the same ID does not redial unless the last call failed. |
| `GET /intakes/:id` | Checks `GET /executions/{id}` (at most every 1.5 s). Waits for `completed`, not `call-disconnected`. Unanswered, busy, voicemail or a call with no summary returns `failed` with a reason. Never fills in answers. Gives up after 10 minutes. |
| `POST /intakes` consent false | Text mode, no call. |
| `POST /briefings` | One call per `bookingId` with the Briefing agent, `user_data` `{booking_id, brief}`. Returns 202 `queued/live`. A definite Bolna error can be retried; if Bolna's answer was lost the booking is never redialed (`briefing_status_unknown`). |

Live mode polls Bolna, so port 3001 stays on loopback. Only the `/tools/*`
routes need a public HTTPS address, and only if the agent books during the call.

## Bolna extractions (Intake agent)

Add these in the agent's Extractions tab. Category names don't matter; names
are matched ignoring case and spaces:

- `summary`: the confirmed read-back in English, facts only. Required: without it the intake fails.
- `unknowns`: comma-separated things still unknown, or "none".
- `corrections`: what the patient corrected during read-back.
- `possible emergency`: yes/no. Returned to A as `possibleEmergency: true`.

## Doctor questions → patient on Telegram (Briefing agent)

When the doctor asks something on the briefing call that the brief does not
answer, the agent says it will ask the patient, and reads the questions back
before hanging up. `node --env-file=voice/.env voice/scripts/setup-extractions.js`
creates this on the Briefing agent (safe to rerun):

- `doctor questions`: every question the doctor asked about the patient that
  the brief could not answer, rewritten as a short, plain-language question
  to the patient, one per line. "none" if there were none.

| Route | Behaviour |
|-------|-----------|
| `GET /briefings/:bookingId` | `{status, questions, answers}`. `pending` until the call is `completed` and extracted (checks Bolna at most every 15 s), then `complete` (up to 5 questions, possibly none) or `failed` (unanswered, voicemail, dial uncertain). In mock mode the simulated doctor asks about each item in the brief's `Unknown:` list. |
| `POST /briefings/:bookingId/answers` | `{answers: [{question, answer}]}`; questions must be ones the doctor asked. Each answer is saved to the patient's record under the booked intake (`savedToRecord`), so it shows in the doctor's context. The same answer again is not re-saved. |

The Telegram bot watches every booking it makes (or sees made during a call)
until two hours after the visit, and asks the patient each question once
they are not mid-conversation, with "I don't know" / "Skip" buttons. The
watch lives in memory, so restarting `web` stops it. The briefing runs ten
minutes before the visit, so the doctor's dashboard "brief now" trigger gives
the patient more time to answer.

## Booking during the call

`/tools/slots` and `/tools/book` let the Intake agent book through C instead
of Cal.com directly, so call bookings get C's slot checks, doctor dashboard
and ten-minute briefing. They accept only intake IDs this service started and
need `Authorization: Bearer $VOICE_TOOLS_SECRET`. Use
`bolna-booking-tools.example.json` for the agent's custom functions, with the
public URL and secret filled in. After a call booking, `GET /intakes/:id`
includes `booking`, so A can skip its own booking step.

Doctor matching tools are described in [DOCTOR_MATCHING.md](DOCTOR_MATCHING.md).

## Scheduled callbacks (Cal.com → Bolna)

A patient picks a time and the Bolna agent calls them at that slot with the chat
context. Cal.com is polled every 30 s, so no public webhook is needed.

Setup on Cal.com: create a 15-minute event type "MediMitra callback", add a
required **Attendee phone number** booking question (or use the "Attendee phone"
location), copy its ID into `CAL_CALLBACK_EVENT_ID` and its public link into
`CAL_BOOKING_URL`. Create an API key under Settings > Developer and put it in
`voice/.env` as `CAL_API_KEY`. The call sends `user_data` with `intake_id`,
`concern`, `details`, `language` (the variables the Patient Intake agent prompt
already uses as `{intake_id}` etc.), plus `patient_name` and `scheduled_for`.

Endpoints (also reachable from web/ as `/voice/...`):

- `GET /scheduled-calls/slots` → `{slots:[ISO start, ...]}` next 3 days
- `POST /scheduled-calls` `{intakeId?, start, phone (E.164), name?}` → books on Cal.com and arms the call
- `GET /scheduled-calls/link?intakeId=...` → public booking URL that carries the intake ID
- `GET /scheduled-calls` → calls with `state` scheduled / dialling / queued / completed / failed / cancelled (phone masked). After dialling, voice polls Bolna `GET /executions/{id}` every 5 s; on `completed` it adds `summary`, `unknowns`, `possibleEmergency` and `booking` (if booked during the call) and saves the summary to memory for the intake's patient. Mock mode completes at once with a "Simulated call." summary.
- `POST /scheduled-calls/poll` → poll Cal.com now (for demos)

At the slot start the booking is re-read; cancelled or moved bookings are not
dialled. `VOICE_MODE=mock` logs instead of calling Bolna. `CALL_ONLY_TO` limits
which numbers can be dialled.

## Emergency

`GET /emergency` returns 108, 112 and an optional partner line (`EMERGENCY_PARTNER_*`)
with `tel:` links; `GET /emergency/page` is a tap-to-call page. Nothing books an
ambulance: no public India ambulance API exists that we can call.

## Voice memory experiment

Set `VOICE_MEMORY=1` with the shared memory service configured. A bounded,
patient-scoped profile is loaded before dialling, with separate space for
allergies, medications, symptoms, care, preferences and other reports. The
agent receives the profile and current IST date. Add the prompt and tools in
`bolna-memory-tools.example.json` to a dedicated test agent, replacing the
public HTTPS host. Each intake receives a random, expiring memory credential.

- `search_memory` returns dated candidate records, supersession status and an
  assessment (`match`, `partial_match`, `clarification_needed`, `no_match`).
  A search match is evidence for review, not clinical advice.
- `save_memory` stores one patient-confirmed report with an optional stable
  fact identity, canonical value, effective date and superseded entry ID.
  Repeat confirmations reuse the active report and preserve reaffirmation
  evidence. The effective date is resolved server-side in Asia/Kolkata.
- Telegram `/memory` shows active records; `/memory <query>` can also surface
  historical corrected reports. The doctor workspace offers an explicit
  corrected-history toggle with recorded and effective dates.
- For the private WebRTC test harness, `transcript: 'interim'` can trigger
  speculative local retrieval. The bounded cache only serves exact queries
  after checking the patient's current revision. A tool query can differ from
  the transcript, so cache hits and response-latency improvements need measurement.
- Synthetic WebRTC tests can opt into finalized-turn snapshots and background
  local Ollama `qwen3:4b-instruct` extraction. The separate candidate store
  requires a caller quote and marks candidates unverified. It never modifies
  the confirmed patient report table without the explicit save operation.

The managed Bolna phone agent supports the initial profile and on-demand tools.
Interim-transcript prompt injection for hosted phone calls has not been verified.
The current default retriever is SQLite lexical ranking; the local embedding
experiment is evaluated separately under `memory/evaluation/`.

### Personal synthetic test lab

A configured private lab can be started from the repository root using
`node start-personal-test.js`. It expects ignored `voice/.env.personal`,
`web/.env`, and `voice/.personal-test/agent-config.json` together with a local
Cloudflared binary in the private test directory. Personal account email and
agent ID are verified before updating the agent's temporary HTTPS endpoint.
Phone calls remain simulated; the owner-only Telegram bot and actual Bolna
WebRTC calls are available for synthetic testing. Stop the launcher to stop its
services. Run only one instance at a time.

Local tests: `npm --prefix memory test`, `npm --prefix voice test`,
`npm --prefix clinic test`, `npm --prefix web test`, and
`node memory/integration-check.js`. Synthetic retrieval and extraction
benchmarks are under `memory/evaluation/`. The private Kokoro harness is
saved locally under `voice/.personal-test/tts/`.

### Reproducible Kokoro WebRTC evaluation

The source is in `voice/evaluation/`. Keep models, installed dependencies,
credentials, generated speech and run evidence in the ignored private directory
`voice/.personal-test/tts/`. Install `kokoro-onnx` and `soundfile` in a Python
virtual environment, and `@bolna/web-call@3.2.0` and `playwright@1.66.1` in that
private directory. Place `kokoro-v1.0.int8.onnx` and `voices-v1.0.bin` under its
`models/` directory. Chrome must be installed (or set `TTS_CHROME_PATH`).

From the repo root, after starting the personal lab:

```sh
voice/.personal-test/tts/.venv/bin/python voice/evaluation/generate-kokoro.py
node voice/evaluation/kokoro-run.cjs --check
TTS_LIVE=1 node --env-file=voice/.env.personal voice/evaluation/kokoro-run.cjs
```

The last command deliberately places real synthetic WebRTC calls using the
verified personal test agent. Add `TTS_NEGATIVE_CASES=1` for abstention and
clarification, `TTS_RELATED_CASES=1` for paraphrased recall, or `TTS_MULTI_FACT=1`
for two independent medication correction chains. `TTS_CAPTURE_TURNS=1` enables
local background extraction. Per-call evidence includes final matching transcript
wait time and is saved even when the assertion fails. The wait time is measured
from clip playback completion to the expected transcript, not to first audio.
No phone calls are placed by this evaluation.

### Local per-turn LLM memory experiment

`node voice/evaluation/evaluate-memory-proxy.cjs` runs an isolated synthetic
OpenAI-compatible streaming endpoint against local Ollama. It retrieves memory
before generating the response, with a service bearer credential and a separate
per-call capability supplied in the system prompt. The capability is stripped
before model inference. An exact missing clinical record can return a direct
abstention stream without model invention. Related results are candidate-only.
The experiment is read-only and requires local `qwen3:4b-instruct` and
`nomic-embed-text:v1.5`. It does not start Bolna calls or expose an endpoint.
The provider supports custom LLM integration, but the session marker and hosted
streaming behavior still require an isolated live test before adoption.

To explore the hosted custom-model interface, `TTS_PROXY_RELATED=1` selects a
separate read-only synthetic agent with a short-lived authenticated tunnel and
an isolated in-memory chart. `TTS_PROXY_DIAGNOSTIC=1` focuses on the callback
preference. Both require `TTS_LIVE=1` and use the personal account's existing
WebRTC balance. They register a dedicated temporary model and agent, and stop
the tunnel on exit. `TTS_PROXY_REUSE_FILE` can reuse a previously verified test
agent from the ignored resource evidence file, retiring its old test model only
after the new configuration succeeds. The ordinary managed-agent correction
flow remains independently available. Live parity and latency are experimental.

The read-only proxy shares the experimental interim-transcript prefetch cache
with the final hosted request. A cache hit requires the same normalized query,
current patient revision, completed lookup and complete semantic coverage. An
unready prediction never delays direct retrieval. Benchmark this locally with
`node voice/evaluation/prefetch-benchmark.cjs`. The live harness records cache
hits and misses, and flags an answer given before the complete known synthetic
question appears in the transcript. `TTS_PROXY_ENDPOINTING_MS=500` tests a
longer Nova-3 pause threshold on the dedicated proxy agent only. A small local
cache improvement does not imply a measurable voice response improvement.
