# Shared patient memory

The local demo uses one SQLite-backed service for Telegram, voice and doctor
notes. Every entry records its source, encounter, timestamp and correction
reference. Reads return the latest active entries in chronological order.
Retries with the same request key return the original entry. Changed payloads
with the same key return a conflict.

## Run the integrated demo

Use Node 22.13 or newer. From the repository root:

```bash
npm ci --prefix voice
npm ci --prefix clinic
npm ci --prefix web
node start-demo.js
```

Open http://127.0.0.1:3000 for the patient and
http://127.0.0.1:3002/doctor for the doctor. Complete a synthetic intake and
booking. On the doctor card, enter `demo-doctor-token` to read shared history
or save a note. Subsequent intakes retrieve the same memory. The demo defaults to
`demo-patient` and also accepts synthetic web and Telegram patient IDs from A.
These channel IDs are not verified or linked across channels. The database lives in
`memory/memory.sqlite` and survives restarts. Stop the services before deleting
the database and its WAL/SHM files to reset it. Set `MEMORY_PORT` to change port
3003. Node may print an experimental SQLite warning.

## MCP

The stateless JSON-RPC Streamable HTTP endpoint is `POST /mcp`. Use a bearer
credential for the intended role. For a local demo MCP client, configure:

```json
{
  "mcpServers": {
    "medimitra-memory": {
      "url": "http://127.0.0.1:3003/mcp",
      "headers": {"Authorization": "Bearer demo-voice-token"}
    }
  }
}
```

Tools are `get_patient_context`, `get_encounter`,
`append_patient_update`, `save_doctor_notes` and `correct_memory`.
Arguments include `patientId`. Writes require `text` and a stable
`requestKey`. Corrections also require `supersedes` and `kind`. Doctor
credentials write doctor notes, while voice, intake and Telegram credentials
write patient reports. Patient access is checked against the credential's
allowlist. A correction appends a record and removes the superseded entry
from current context.

The HTTP adapters use `POST /v1/context`, `/v1/updates`,
`/v1/doctor-context` and `/v1/doctor-notes` with the same bearer auth.
The doctor routes require the doctor role.

## Telegram

The webhook is `POST /telegram/webhook`. Configure Telegram's webhook with
a secret token matching `TELEGRAM_WEBHOOK_SECRET` and set
`TELEGRAM_BOT_TOKEN`. Only linked private chats are accepted. Messages append
a patient report and `/memory` returns recent shared history. Telegram retries
are deduplicated by update ID. The webhook requires an externally reachable
HTTPS ingress for live Telegram delivery. The local demo does not register
a webhook or send messages without a bot token.

For a separately configured service, set `MEMORY_CREDENTIALS_FILE` to a
private JSON file in this shape. Use unique, strong secrets. Bind chats only
after verifying the patient and chat ownership through a separate enrollment
process.

```json
{
  "credentials": [
    {"token":"REPLACE_VOICE_SECRET","id":"voice-service","role":"voice","patients":["patient-1"]},
    {"token":"REPLACE_TELEGRAM_SECRET","id":"telegram-service","role":"telegram","patients":["patient-1"]},
    {"token":"REPLACE_DOCTOR_SECRET","id":"doctor-1","role":"doctor","patients":["patient-1"]},
    {"token":"REPLACE_INTAKE_SECRET","id":"intake-service","role":"intake","patients":["patient-1"]}
  ],
  "telegramBindings": {
    "123456": {"actorId":"telegram-service","patientId":"patient-1"}
  }
}
```

Run `npm start --prefix memory` with that environment. The service binds to
loopback. Set `MEMORY_DB` to an appropriate database path. The integrated
launcher uses synthetic credentials. Demo credentials permit synthetic channel IDs
for local testing only.

## Voice integration

The existing voice intake retrieves context privately and saves the submitted
report. The provider-adapter handoff is the private `callContexts` map in
`voice/server.js`. The existing call remains simulated. A normalized
`POST /callbacks/completed` accepts `{intakeId, callId, summary}` with
`Authorization: Bearer <VOICE_CALLBACK_SECRET>` for a known intake. It writes
the call report idempotently. The callback is disabled without that secret.
A live Bolna integration still needs provider call initiation, authenticated
Bolna webhook validation and payload translation, and injection of the
retrieved context into the agent. The official Bolna management MCP is a
separate service.

The existing clinic page forwards the entered doctor credential to the
memory service for history and note submission. Its booking and voice
intake maps remain process-local.

## Verification

```bash
npm test --prefix memory
node memory/integration-check.js
```

The integration check starts isolated local voice and clinic services and
checks cross-channel persistence. Tests need loopback socket access.

## Before real patient use

This is a synthetic prototype. SQLite data is not encrypted by the app.
The demo's synthetic channel IDs and fixed fallback are unsuitable for real
multi-patient traffic. Implement verified per-patient identity resolution, consent and
revocation, individual clinician authentication and authorization, encrypted
storage and backups, access auditing, retention and deletion, and secure
HTTPS deployment. Replace the process-local call/booking correlation with
durable records. Review applicable health-data requirements and provider
agreements before handling real data. For multi-instance deployment, move
the store to a managed transactional database such as PostgreSQL.

## Experimental patient-memory retrieval

The synthetic profile and retrieval endpoints are patient-scoped and require
an existing authorized memory credential. `POST /v1/profile` returns the
bounded active patient profile, while `POST /v1/search` accepts a query and
returns ranked reports, recorded/effective dates, correction status and its
retrieval assessment. Structured facts can carry a stable `factKey`, `factValue`
and `effectiveOn`; explicit corrections preserve the superseded report and
repeat confirmations preserve provenance without duplicating the active fact.

Optional `MEMORY_SEMANTIC=1` enables a local Ollama `nomic-embed-text:v1.5`
index and `POST /v1/related` for candidate-only related reports. Exact dose,
allergy and date queries use direct evidence. The experimental finalized turn
store retains raw transcripts and separate unverified, quote-backed candidates.
Only explicit confirmed report operations modify the active chart.

Run `node memory/evaluation/benchmark.js` for the synthetic lexical retrieval
and abstention benchmark. `memory/evaluation/strategies.js` and the extraction
benchmarks additionally require local Ollama models. The results measure the
small synthetic test sets and cannot establish medical accuracy. See the
[voice memory experiment](../voice/README.md) for the optional Kokoro/Bolna lab.
