# MediMitra

AI patient intake for Indian clinics, built at the Bolna.ai hackathon (December 2026).

A patient describes their problem in a Telegram chat or on a web page, in their own language. MediMitra asks a few follow-up questions, then a Bolna voice agent calls the patient to fill in the gaps. The patient sees a short summary, corrects it if needed, and books a doctor. The doctor gets that summary on a web page and on Telegram, plus a Bolna phone briefing before the visit. After the visit, Bolna calls the doctor to record the visit notes and later checks in with the patient.

MediMitra collects and organises what the patient says. It never diagnoses or gives treatment advice. All data in this repository and the demo is synthetic.

## Agent memory research

[Explore the independent memory field lab](memory/research/README.md), including personal and shared knowledge, retrieval, versioning, permissions, answer evaluation, scale, and a [build-versus-buy field guide](memory/research/FIELD-GUIDE.md).

## Product Studio

[Run the synthetic end-to-end product and evaluation studio](studio/README.md) and read the [voice AI, memory and commerce case study](studio/CASE-STUDY.md).

## Demo video

https://github.com/user-attachments/assets/ac5850ea-f4af-4a38-bf07-f41e595209e9

Watch the demo above. It follows a fictional patient from the Telegram chat, through the Bolna call, booking and the doctor's briefing, to the post-visit follow-up. Each step is labelled as working in the build or designed.

## Contents

- [Demo video](#demo-video)
- [Patient journey](#patient-journey)
- [Doctor journey](#doctor-journey)
- [Architecture](#architecture)
- [Setup](#setup)
- [Running the demo](#running-the-demo)
- [Live vs simulated](#live-vs-simulated)
- [Safety limits](#safety-limits)
- [Tests](#tests)
- [Further reading](#further-reading)

## Patient journey

The Telegram bot and the web chat run the same intake. The bot calls the web server's own `/ai`, `/voice` and `/clinic` routes, so both channels share logic, logs and fixtures.

1. **Describe the concern.** The patient types (or, on Telegram, sends a voice note) what is wrong. Voice notes under a minute are transcribed with Sarvam speech-to-text (`saaras:v4`). Photos and PDFs, such as prescriptions or reports, are saved to the patient's record and noted in shared memory.
2. **Follow-up questions.** The `sarvam-105b` model (Sarvam token factory, reasoning off for speed) picks the next most useful question with tap-able quick replies: when it started, which side, how it affects daily life. It also drafts a one-line handoff for the voice agent and flags possible emergencies on top of a keyword check.
3. **Choose a language.** English, Hindi, Kannada, Tamil or Telugu. Later questions and the call use it.
4. **Choose how to continue.**
   - **Call me now.** With the patient's consent, Bolna's Patient Intake agent calls straight away. The call opens from what the patient already said in chat (concern, details, transcript).
   - **Call me later.** The patient picks a slot (shown in IST), shares their number, and the voice service books it as a Cal.com event. At the slot time Bolna calls with the chat context. Cancelled bookings are not called.
   - **Continue in chat.** A couple more questions in chat. No call is placed.
5. **Summary and next actions.** After the call (or chat), the patient sees the summary and can pick: Book an appointment, Fix the summary, Add more details, Call me again, I need emergency help, or That's all for now. A booking already made during the call is shown and not repeated.
6. **Confirm or correct.** The patient-confirmed summary is saved to shared memory. It appears on the doctor page under **Not booked yet** and is sent to the doctor straight away (see below).
7. **Doctor matching and booking.** The patient books a slot from the clinic, or the voice agent matches doctors during the call. Matching ranks a fixed synthetic roster by concern and preferences, returns a signed shortlist of up to three, and checks only those doctors' calendars. Buttons lock after one tap and retries reuse the same IDs, so a booking is never made twice.
8. **Emergency.** Red-flag phrases (chest pain, difficulty breathing, fainting, heavy bleeding, stroke signs, self-harm and similar), or an emergency flag from the AI or the call, stop routine booking. The patient sees tap-to-call **108** (ambulance) and **112** (emergency), plus an optional partner line. There is no public ambulance booking API in India, so MediMitra does not book one.
9. **After the visit.** The patient receives the doctor's confirmed instructions on Telegram. On the follow-up day they get a Telegram check-in (better, same or worse) and, in live mode, a Bolna follow-up call.

## Doctor journey

1. **Summary arrives.** The confirmed summary shows on the doctor workspace (`/doctor` on the clinic service) and in the doctor's Telegram chat. `/patients` in the bot lists recent patients.
2. **Bolna briefing call.** The Doctor Briefing agent calls the doctor with the summary, once per intake. For a booked appointment it also calls 10 minutes before the start. The doctor can say what else they want to know, and the bot asks the patient those questions on Telegram.
3. **Visit notes by phone.** After the visit the doctor sends `/callback N` in Telegram, taps **Call me for visit notes** or **Finish visit and call me** on the page, or runs `node doctor-call.js BOOKING_ID`. The Doctor Debrief agent asks for the diagnosis, medicines, days and the follow-up interval, reads them back, and saves them only after the doctor confirms. The notes go on the patient's record and to the patient. Without a manual trigger, the clinic calls about 30 minutes after the scheduled start.
4. **Follow-up.** After N days the patient check-in runs. Answers go on the record, and the doctor's chat is warned if the patient feels worse.

The doctor workspace also has appointment search, date filters, shared patient history, consultation notes and **Create sample visit** for demos.

## Architecture

Four small Node services plus a launcher. Each owns one part of the flow and they talk over HTTP on localhost.

| Folder | Port | Owner | What it does |
|---|---|---|---|
| [`web/`](web/README.md) | 3000 | A | Patient web chat, Telegram bot (long polling), Sarvam AI questions and speech-to-text, same-origin proxy (`/voice/*` to 3001, `/clinic/*` to 3002) |
| [`voice/`](voice/README.md) | 3001 | B | All Bolna calls: intake, scheduled callbacks via Cal.com, doctor briefing, debrief, follow-up. Tool endpoints Bolna calls during a call (match doctors, slots, book). Emergency numbers |
| [`clinic/`](clinic/README.md) | 3002 | C | Slots and bookings (seeded, Google Calendar or Cal.com), doctor workspace at `/doctor`, briefing and debrief timers |
| [`memory/`](memory/README.md) | 3003 | shared | SQLite per-patient record over HTTP (`/v1/*`) and MCP (`/mcp`): context, updates, doctor notes, doctor matching and availability, matched bookings, follow-ups |
| `start-demo.js` | | | Starts all four with shared demo credentials and fixtures off |

```mermaid
flowchart TD
  P[Patient web chat] --> W[web 3000]
  T[Telegram bot] --> W
  W -->|Sarvam chat + STT| S[Sarvam AI]
  W -->|/voice| V[voice 3001]
  W -->|/clinic| C[clinic 3002]
  V -->|calls| B[Bolna agents: Intake, Briefing, Debrief, Follow-up]
  V -->|scheduled callbacks| K[Cal.com]
  B -->|tools during call| V
  V --> M[memory 3003, SQLite]
  C --> M
  W --> M
  C -->|brief and debrief| V
  D[Doctor workspace /doctor] --> C
```

### Shared per-patient record

Every intake, call result, confirmed summary, uploaded file, doctor note and check-in is written to the memory service against a `patientId` (`web-<random>` from browser storage, or `tg-<hash of chat id>` for Telegram). Each entry keeps its source, encounter, timestamp and correction reference. Retries with the same request key return the original entry. Services use role-specific bearer credentials, so a doctor token reads history and writes notes, and voice reads context. Channel IDs are not verified or linked across channels yet.

### API contract

The web service talks to voice and clinic through a frozen contract (v1), with a few additive optional fields.

| Call | Purpose |
|---|---|
| `POST /voice/intakes` | Start an intake: `intakeId`, `concern`, `details`, `language`, `consent` (true places a call), optional `channel`, `transcript`, `patientId` |
| `GET /voice/intakes/:id` | Poll status, summary, unknowns, possible emergency, any booking made on the call |
| `GET /voice/scheduled-calls/slots`, `POST /voice/scheduled-calls` | Call me later via Cal.com |
| `GET /voice/emergency` | 108, 112 and optional partner line |
| `POST /voice/handoffs`, `POST /voice/briefings`, `POST /voice/debriefs` | Doctor briefing and visit-notes calls |
| `GET /clinic/slots?language=`, `POST /clinic/bookings` | Slots and booking (409 on a taken slot, replay-safe on retry) |

See each folder's README for the full set, and [voice/DOCTOR_MATCHING.md](voice/DOCTOR_MATCHING.md) for the Bolna tool functions.

## Setup

Requirements: Node 22.13 or newer (the memory service uses Node's built-in SQLite), and npm.

```bash
npm ci --prefix web
npm ci --prefix voice
npm ci --prefix clinic
```

Copy each `.env.example` to `.env` in the same folder. Never commit `.env` files, keys, phone numbers or transcripts. Only variable names are listed here.

**`web/.env`**

| Variable | Purpose |
|---|---|
| `SARVAM_API_KEY` | Sarvam AI for questions and voice notes. Without it, scripted questions are used |
| `SARVAM_MODEL`, `SARVAM_REASONING`, `AI_TIMEOUT_MS` | Model (default `sarvam-105b`), reasoning (default `none`), timeout |
| `TELEGRAM_BOT_TOKEN` | Turns on the Telegram bot. Run it on one machine only |
| `DOCTOR_TELEGRAM_IDS` | Doctor chat IDs (comma-separated). Send `/doctor` to the bot to find yours |
| `FIXTURES` | `all`, `voice`, `clinic` or `none`. The launcher sets `none` |

**`voice/.env`**

| Variable | Purpose |
|---|---|
| `VOICE_MODE` | `mock` (default, no calls leave the machine) or `live` |
| `BOLNA_API_KEY` | Bolna API key |
| `BOLNA_INTAKE_AGENT_ID`, `BOLNA_BRIEFING_AGENT_ID`, `BOLNA_DEBRIEF_AGENT_ID`, `BOLNA_FOLLOWUP_AGENT_ID`, `BOLNA_AGENT_ID` | Agents for intake, doctor briefing, visit notes, follow-up and scheduled callbacks |
| `BOLNA_FROM_NUMBER` | Optional caller number on the Bolna account |
| `TEST_PATIENT_PHONE`, `TEST_DOCTOR_PHONE` | Consenting test numbers, E.164 |
| `CALL_ONLY_TO` | Comma-separated allow-list. Every outbound call is checked against it |
| `CAL_API_KEY`, `CAL_CALLBACK_EVENT_ID`, `CAL_BOOKING_URL`, `CALCOM_TEST_EMAIL`, `CAL_POLL_MS` | Cal.com scheduled callbacks |
| `FOLLOWUPS_ENABLED`, `FOLLOWUP_DAY_MINUTES` | Follow-ups on or off. Set `FOLLOWUP_DAY_MINUTES=1` so a 3-day follow-up runs after 3 minutes in a demo |
| `EMERGENCY_PARTNER_NAME`, `EMERGENCY_PARTNER_NUMBER` | Optional extra line next to 108 and 112 |
| `LIVE_INTAKE_TIMEOUT_MS` | Give up on an intake call after this long |

**`clinic/.env`**

| Variable | Purpose |
|---|---|
| `CALENDAR_MODE` | Seeded slots (default), Google Calendar or Cal.com |
| `GOOGLE_CALENDAR_DR_A`, `GOOGLE_CALENDAR_DR_B`, `GOOGLE_OAUTH_CREDENTIALS`, `GOOGLE_OAUTH_TOKEN` | Google Calendar mode |
| `CALCOM_API_KEY`, `CALCOM_EVENT_DR_A`, `CALCOM_EVENT_DR_B`, `CALCOM_TEST_EMAIL` | Cal.com mode |
| `DEBRIEF_AFTER_MINUTES` | When to call the doctor for notes after the start (default 30) |
| `APIFY_TOKEN`, `DOCTOR_DISCOVERY_ENABLED` | Optional doctor discovery, see [DOCTOR_DISCOVERY.md](DOCTOR_DISCOVERY.md) |

The launcher fills in the internal service URLs, ports (`WEB_PORT`, `VOICE_PORT`, `CLINIC_PORT`, `MEMORY_PORT`), demo tokens and state files.

## Running the demo

```bash
VOICE_MODE=mock node start-demo.js    # simulated calls
VOICE_MODE=live node start-demo.js    # real Bolna calls to allow-listed numbers
```

On Windows PowerShell, set `$env:VOICE_MODE="live"` first, or put `VOICE_MODE` in `voice/.env`.

- Patient: http://127.0.0.1:3000 or the Telegram bot
- Doctor: http://127.0.0.1:3002/doctor (demo doctor credential `demo-doctor-token`)
- Memory MCP: http://127.0.0.1:3003/mcp

A rehearsal run: send a knee concern, answer the questions, pick a language, choose **Call me now**, correct the summary, book a slot, then open the doctor page. Use `node doctor-call.js --brief BOOKING_ID` for the briefing, and `node doctor-call.js BOOKING_ID` for the visit-notes call. `node doctor-call.js --status BOOKING_ID` checks the outcome without dialling. Repeat with **Continue in chat** and check no call is placed.

To run `web/` on its own before the other services exist, use `cd web && npm start`. `FIXTURES=all` (the default) fakes voice and clinic, and a yellow banner shows whenever anything is simulated.

## Live vs simulated

| Part | State |
|---|---|
| Web chat and Telegram intake with Sarvam AI, five languages, voice notes, file uploads | Live |
| Bolna intake call, Call me now | Live in `VOICE_MODE=live`, simulated in mock |
| Call me later via Cal.com and Bolna | Live with Cal.com and Bolna keys |
| Summary, next actions, confirm and correct | Live |
| Doctor roster, matching and matched-booking slots | Simulated: fixed synthetic roster and SQLite slots |
| Clinic booking slots | Seeded by default, Google Calendar or Cal.com optional |
| Doctor workspace, doctor Telegram summary, `/patients` | Live |
| Bolna briefing, debrief and follow-up calls | Live when the agent IDs and test numbers are set, simulated in mock |
| Telegram follow-up check-in | Live, with days shortened by `FOLLOWUP_DAY_MINUTES` for demos |
| Emergency | Tap-to-call 108 and 112 only. No ambulance is dispatched |
| Patient identity across channels | Not linked. Web and Telegram IDs are unverified |

## Safety limits

- **No diagnosis or treatment advice.** The AI and the voice agents only gather and summarise what the patient says. Clinical decisions stay with the doctor, and the patient only receives instructions the doctor confirmed on a read-back.
- **Consent before any call.** The patient chooses Call me now or Call me later. Continue in chat never places a call.
- **`CALL_ONLY_TO` allow-list.** Every outbound Bolna call is checked against it, so a demo can only ring consenting test phones.
- **Emergencies come first.** Red flags stop booking and point to 108 and 112.
- **Synthetic data only.** No real patient data. Phone numbers are never logged or added to transcripts, and Telegram chat IDs are hashed into patient IDs.
- **Secrets stay out of Git.** Keys, tokens and numbers live in git-ignored `.env` files.
- **Prototype.** Production use would need verified patient and clinician identity, per-clinician authorisation, secure hosting and health-data compliance.

## Tests

```bash
npm test --prefix web && npm test --prefix voice && npm test --prefix clinic && npm test --prefix memory && node memory/integration-check.js
```

## Further reading

- [web/README.md](web/README.md): chat flow, Telegram bot, AI follow-ups, fixtures
- [voice/README.md](voice/README.md): Bolna calls, scheduled callbacks, emergency
- [voice/DOCTOR_MATCHING.md](voice/DOCTOR_MATCHING.md): Bolna custom functions for matching and booking
- [clinic/README.md](clinic/README.md): calendars, bookings, doctor workspace
- [memory/README.md](memory/README.md): shared memory, MCP, access tokens
- [FOLLOWUPS.md](FOLLOWUPS.md): doctor briefing, visit notes and follow-up loop
- [END_TO_END.md](END_TO_END.md): architecture diagrams and acceptance tests
- [DOCTOR_DISCOVERY.md](DOCTOR_DISCOVERY.md): optional Apify doctor discovery
- [TEAM_FOLLOWUP_HANDOFF.md](TEAM_FOLLOWUP_HANDOFF.md): team handoff notes
