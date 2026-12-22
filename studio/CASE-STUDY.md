# MediMitra — conversational continuity in healthcare

**Independent product research by Varun Srinivas, Associate Product Manager 2 at Flipkart, extending the original MediMitra hackathon project with AI-assisted implementation.**

## Product thesis

Healthcare navigation is a multi-step journey. Patients describe concerns, choose a clinician, reserve time, attend a consultation and return. Voice reduces interaction friction while durable memory reduces the cost of restarting. A useful product must preserve evidence, corrections and authorization alongside the operational state of appointments.

The target user is a returning patient coordinating routine care through familiar channels. The primary user outcome is appropriate care completion with continuity. The clinician receives a concise patient-confirmed history and can record visit notes without reconstructing the entire conversation.

## Transferable product skills

| Discipline | Product decision | Verification |
|---|---|---|
| Voice agents | Use conversation when clarification or hands-free intake is useful; keep chat and confirmation available | Structured callback, memory tool, simulated call sequence; separate real Bolna voice trial |
| Commerce journeys | Treat discovery, availability, booking and fulfillment as linked operational steps | Signed shortlist, idempotent appointment, visit notes and follow-up |
| Memory | Maintain scoped, attributable reports, effective dates and correction lineage; fetch evidence on demand | Current and historical recall, unknown and ambiguous queries, patient isolation |
| Evaluations | Measure individual capabilities and release gates; turn failures into regression tests | 11 scenario retrieval suite, 13 journey checks, existing component suites |

## Architecture

```mermaid
flowchart LR
  P[Patient] --> T[Telegram / web intake]
  P --> V[Bolna voice agent]
  T --> M[Patient-scoped memory API]
  V --> M
  V --> C[Clinic matching and booking]
  T --> C
  C --> D[Doctor workspace]
  D --> M
  D --> F[Debrief and follow-up scheduling]
  F --> V
  F --> T
  F --> M
  E[Studio scenario runner and evaluation] --> M
  E --> C
  E --> V
  E --> T
```

Bolna owns the voice interaction and calls the application’s memory and clinic tools. Telegram and the web application use shared patient intake logic. The memory service owns scoped evidence and provenance. The clinic owns appointment operations, and the voice service coordinates the mock or live call lifecycle. Confirmed clinical notes and patient-reported facts remain distinguishable.

At query time, a bounded patient profile provides readily available context. Scoped search resolves the question and favors active corrected records, while historical queries can retrieve superseded reports. The record includes source and effective dates. Unknown facts return no evidence; ambiguous questions request clarification. Background processing can turn conversation snippets into candidates for review. The product’s structured booking and consent state remains application-owned.

## Evaluation and iteration

The Studio uses synthetic fixtures, fresh storage and actual local services. The major checks cover the corrected report, cross-channel recall, clinician matching, available appointment, retry-safe booking, clinician access, confirmed debrief, scheduled follow-up, missing evidence and isolation. A full run passes 13 service-level checks.

The independent retrieval matrix tests eight known facts and three negative queries against 250 background records. Latest-message-only evidence covers 1/8 facts. The profile contains 6/8 and scoped query retrieval passes 8/8. Initially the negative set passed 2/3 because the policy failed to recognize a second, unstructured medication. The fix expands ambiguity detection to that evidence and adds a regression test. The negative set now passes 3/3, and no foreign record appears.

A previous eight-scenario synthetic comparison of internal semantic search and a locally tested Supermemory hybrid both returned 7/8, reaching 8/8 when supplied with application live state. Local evidence establishes feasibility for this workload. Larger independently labelled datasets and hosted vendor tests are required to compare reliability, operational cost, retention and performance. Earlier Bolna WebRTC tests demonstrated retrieval of a corrected medication across calls; conversational latency and incomplete ASR remain open issues. Local lookup latency does not represent actual caller wait time.

## Build vs buy and investment thesis

A company can build a scoped evidence store, structured patient profile, retrieval and test suite using its own records. It owns access policy, identity, clinical and operational state, consent and correction decisions. A memory vendor may offer repeatable infrastructure for ingestion, indexing, ranking, lifecycle management, integrations and observability across applications.

The decision depends on quality at a fixed cost and latency budget, time to deploy, data portability, failure recovery, support and governance. A vendor can earn durable adoption through measurable reliability across difficult workloads and integrations, even as foundational retrieval components improve. The risk is that commoditization and sufficiently capable in-house systems reduce willingness to pay. A fair vendor evaluation needs identical data, questions, freshness constraints, held-out cases and a complete cost model. The small local comparison is an exploratory result.

Research context: [Supermemory voice agent memory research](https://supermemory.ai/research/voice-agent-memory/).

## Pilot and product metrics

Start with a clinician-supervised, consented workflow for routine care navigation. Measure the fraction of eligible intake attempts that reach an appropriate confirmed next step, the share of booked visits completed and the fraction of planned follow-ups completed. Slice by language, channel, first-time versus returning patient and memory availability. Measure repeated questions per returning encounter, confirmation corrections, factual recall, abstention, unsafe retrieval, cross-patient leakage, appointment duplication, turn latency p50/p95, call drop rate and human handoffs. Instrument event timestamps from channel ingress through ASR, retrieval, LLM, TTS and final audio.

Release gates should require clinician review of representative synthetic and consented cases, zero observed cross-patient leakage in the test set, safe handling of urgent concerns, reliable confirmation and correct appointment identity. Monitor errors and review real-world failures before expansion. Patients must be able to correct reports and opt out; production deployment requires appropriate clinical, privacy and security review.

## Delivery

The repository includes the patient and clinician workflows, memory service, provider integrations, tests and Product Studio. The Studio runs a fresh, reproducible journey without paid provider access. All displayed scenarios and data are synthetic. Clinical effectiveness, production-scale performance, hosted vendor superiority and real-world patient adherence are unverified.
