# MediMitra Product Studio

An independent, AI-assisted extension of the original MediMitra hackathon project. The Studio demonstrates how a patient can move between conversational channels, discover and book a clinician, complete a consultation and return for follow-up with retained context. All patient information is fictional.

## Run locally

Requires Node.js 22.13+.

```sh
npm ci --prefix web
npm ci --prefix voice
npm ci --prefix clinic
node studio/server.mjs
```

Open http://127.0.0.1:3210 and run the synthetic patient journey. The replay starts real local service APIs with isolated temporary state, simulates calls and appointments, validates the results, and cleans up. No provider credentials are required. The evaluation panel runs against the actual memory store.

```sh
node --test studio/studio.test.mjs
npm test --prefix memory
npm test --prefix voice
npm test --prefix web
npm test --prefix clinic
```

## Product journey

| Stage | Patient value | Verification |
|---|---|---|
| Intake | Continue across chat and voice without repeating previous reports | Shared scoped patient memory and voice callback |
| Confirmation | Correct an inaccurate report | Current evidence and preserved correction history |
| Discovery | See relevant clinicians and available slots | Match tool, availability, confirmed booking |
| Fulfillment | Clinician receives context before the visit | Authorized clinician context and simulated briefing |
| Follow-up | Patient receives confirmed visit details and continuity across contacts | Simulated debrief, scheduled check-in, returning recall |

The Studio presents 13 executable service-level checks and 11 retrieval scenarios. Separate provider-level tests require configured credentials. The original patient and doctor applications remain accessible through the existing launcher.

## Evidence

The golden retrieval set adds 250 unrelated history records and tests eight known facts, three negative/ambiguous questions, and cross-patient isolation. Latest-message-only coverage is 1/8, the bounded profile contains 6/8 expected records, and scoped retrieval returns 8/8 with 3/3 negative cases. The first run passed only 2/3 negative cases. An ambiguous medication-dose query overlooked an older unstructured report. The retrieval policy was corrected and a regression test added. These are synthetic retrieval results; they do not measure clinical accuracy or end-to-end voice quality.

See [the product and investment case study](CASE-STUDY.md).
