# Memory infrastructure — a product operator's field guide

**Question:** When agents need durable context across sessions, teams, channels and models, what should an application own, and what can a specialist memory platform deliver better?

## Where this question came from

My personal second-brain experiment uses a connected Markdown knowledge base. An agent can access notes across sessions and build on earlier decisions instead of starting from zero. That experience raises a further question: two independent agents working on different tasks could access common useful knowledge, provided permission boundaries and relevance are enforced. MediMitra gave me a second, more demanding workload. A patient starts on chat, continues in a phone call, corrects a report and returns in a later encounter. E-commerce support offers a third transferable pattern: previous troubleshooting and promises matter, while live order and refund state belongs to transactional systems.

These are independent experiments. The synthetic shared-playbook scenario represents the general problem without including confidential workplace content.

## A mental model of memory

A context window is the information visible to a model for the current inference. Conversation state is a sequence of turns. RAG retrieves relevant external knowledge. Persistent agent memory is a lifecycle over evidence and learned facts, involving write eligibility, extraction, indexing, retrieval, resolution of changes, deletion and revocation over time.

| Layer | Example | Typical ownership |
|---|---|---|
| Working memory | Current utterance and unfinished task | Agent runtime |
| Episodic memory | Dated call transcript or note | App event store |
| Semantic memory | Patient preference or project fact | App or derived memory service |
| Procedural memory | Reviewed playbook or successful workflow | Version-controlled knowledge store |
| Operational state | Confirmed booking, order, consent | Business system |
| Shared memory | A reusable technique another agent can discover | Governed workspace |

Memory does not require a vector database. A structured preference lookup can be easier to verify, cheaper and faster. Search is valuable when the question and relevant fact use different language. A graph is useful when the answer spans known relationships. An LLM may still need to assemble or reason over the evidence. Each layer provides a different engineering lever.

## Architecture and decisions

```mermaid
flowchart LR
  A[Voice, chat, personal agents] --> G[Permission and freshness gateway]
  G --> P[Structured profile]
  G --> R[Keyword / vector / graph search]
  G --> B[Current business APIs]
  P --> C[Bounded cited context]
  R --> C
  B --> C
  C --> L[Answer or action model]
  A --> E[Raw source events]
  E --> X[Extraction and review]
  X --> S[Versioned memory and provenance]
  S --> P
  S --> R
  S --> D[Deletion, export and rebuild]
```

For patient reports and high-consequence commitments, retain the raw source and explicit confirmation. A generated summary is derived data. First retrieve with tenant and task scope, then assemble context, then apply answer/abstention policy. Restrict graph traversal and caches too; restricting the starting node alone is insufficient. Evidence can carry instruction-like text and must remain untrusted input.

An incrementally updated profile reduces repeated context processing but can omit old details or accumulate wrong facts. Episodic retrieval maintains history but can return superseded statements. A long context can cover both, but consumes more tokens and can burden answer reasoning. Versioned facts are useful when users explicitly correct a known field. Source timestamps and effective timestamps answer different questions. An explicit update can be immediate; background extraction needs a freshness contract. A vendor's embedding or index availability is distinct from fact consolidation.

## Evidence from the memory lab

See the reproducible evidence files and experiment commands in this directory. Our 160-note synthetic experiment tests 30 questions across personal, shared and healthcare scopes. The lexical baseline works on note text; semantic retrieval uses the actual local Nomic embedding model. Hybrid uses reciprocal-rank fusion; graph traversal uses manually authored links and scope enforcement; the lifecycle rule respects explicitly current questions. No model was trained on these notes. This is an exploratory controlled comparison and cannot substitute for public benchmark scores or production traffic.

### Retrieval experiment results

| Policy | Complete evidence (of 25) | Stale evidence on current queries (of 3) | Mean context characters | Median lookup |
|---|---:|---:|---:|---:|
| Latest four notes | 0 | 0 | 436 | Not measured |
| Keyword search | 20 | 2 | 175 | 0.37 ms |
| Semantic search | 25 | 3 | 291 | 16.83 ms |
| Hybrid keyword + semantic | 24 | 3 | 278 | 17.44 ms |
| Semantic + explicit version filtering | 25 | 0 | 297 | 16.83 ms |
| Hybrid + graph links + version filtering | 24 | 0 | 283 | 17.46 ms |
| Full authorized history | 25 | 3 | 4,610 | Not measured |

Every policy used a scope-filtered view, and no unauthorized record was returned. The latest-note baseline is particularly weak here because recent synthetic background notes were intentionally placed after the relevant facts. Candidate retrieval on negative questions was common, including all five semantic queries, so separate abstention policy is necessary. The version rule uses the word “current” as a signal and manually authored lineage; it is not a general temporal resolver. Median latency includes query embedding for semantic arms, and excludes answer generation.

At a two-record budget, the graph arm covered 24/25 cases versus semantic 22/25. At four records, semantic covered 25/25 versus graph 24/25. Both hit 25/25 at eight. The graph helps narrow linked context at one budget and displaces a relevant result at another. Its links are curated, and linking automatically would add extraction cost and errors. One missed paraphrase was “what happens when the patient goes upstairs?” versus “knee discomfort when climbing stairs.”

### Evidence-to-answer evaluation

The same local Qwen 4B answer model and prompt were run on 17 selected cases with four context policies. Strict success requires the expected answer and citations to **all** required supporting records, including bridge notes in multi-hop questions.

| Context | Answer correct | Strict grounded pass | Negative pass | Mean prompt tokens |
|---|---:|---:|---:|---:|
| Semantic | 16/17 | 14/17 | 5/5 | 271 |
| Semantic + version filtering | 16/17 | 14/17 | 5/5 | 274 |
| Hybrid + graph + version filtering | 14/17 | 12/17 | 5/5 | 271 |
| Full authorized history | 13/17 | 11/17 | 4/5 | 2,517 |

The complete history consumed roughly 9.3 times the semantic prompt tokens. On these cases the larger context also yielded more incorrect answers. The semantic arm supplied the relevant notes for all known questions, but the model still answered “unknown” when asked where budgeting-app bills were stored, despite a note saying finance-tracker invoices were under Receipts. It correctly answered the date of a trip and a release checklist, but cited only the final evidence rather than the bridge note linking the entities. The full-history arm returned an empty parsed answer on one negative case, counted as a failure.

During grading review, the criteria for two workout questions were tightened to match the actual question: they asked for the exercise type, so a day of the week was unnecessary. All saved responses were re-scored using that same rubric, with no model rerun for the first three arms. The semantic-plus-version ablation used the corrected rubric. This is a small, transparent development set, not statistically representative.

### Independent public benchmark subset

To challenge the synthetic fixture, I downloaded the official LongMemEval-S cleaned dataset and selected two non-abstention questions in each of its six categories, deterministically by the SHA-256 ordering of question IDs. The local Nomic index embedded 2,984 unique overlapping chunks from the selected histories. Each policy is scored on whether every gold answer session appears in its selected session set.

| Retrieval method | Top 1 | Top 5 | Top 10 |
|---|---:|---:|---:|
| Latest sessions | 0/12 | 0/12 | 4/12 |
| Keyword | 4/12 | 10/12 | 11/12 |
| Semantic | 6/12 | 11/12 | 12/12 |

The semantic top-five miss was temporal reasoning; lexical found both relevant sessions there. Semantic recovered a five-session multi-hop case and a preference case where keyword missed complete evidence. Thus the independent sample supports semantic recall while exposing a temporal gap and suggesting why hybrid retrieval needs evaluation rather than assuming superiority. This is only twelve public evidence-retrieval questions, not the official 500-question answer score, and does not include abstention cases. The source dataset was downloaded locally and is not redistributed. [Results by question ID](results/longmemeval-subset.json); [official LongMemEval data and harness](https://github.com/xiaowu0162/LongMemEval).

### Scale, freshness and portability

The actual MediMitra SQLite row-scan store passed all 20 repeated exact queries at each size with no foreign records. Median lookup rose from 0.75 ms at 100 background records to 5.59 ms at 1,000, 37.99 ms at 5,000 and 71.79 ms at 10,000. The bounded profile stayed at 1,035 characters in this fixture. This exposes a real scale tradeoff: scan-based ranking is simple at small histories, but indexed candidate retrieval and concurrency become important as histories grow. These are local in-process repeated queries with synthetic duplicate-like noise; no throughput or hosted latency claim.

Two portable-vault tests passed. Exporting shared Markdown notes removed a link to a restricted note while preserving the allowed source and supersession relationship. The second demonstrated that deleting a source requires rebuilding derived state, because a previously projected copy still contained that source. It does not prove erasure from real databases, embeddings or backups. Storage version changes on corrections were verified in the scale experiment.

An earlier local fact-extraction benchmark initially passed 4/6 cases; failures lost a correction and explicit uncertainty. After adding evidence-bound extraction and retention of explicit uncertainty, the same six scenarios passed 6/6. In the regression run local extraction p50 was 1.89 seconds and p95 4.11 seconds. Five synthetic language/code-switching cases passed the final focused check. These limited probes support asynchronous ingestion for expensive extraction while a confirmed write can be visible immediately.

Evidence: [retrieval rows](results/retrieval.json), [answer rows](results/answers.json), [scale](results/scale.json).

The earlier MediMitra prototype provides a live voice check: a corrected patient-reported medication fact was recalled across independent Bolna WebRTC calls. Two successful speculative lookups were below one millisecond, but incomplete ASR and turn latency remained unresolved. A real voice evaluation needs separate ASR completeness, retrieval, grounded generation, action success and audio timing measurements. The clinic journey's actual local service replay verifies continuity and booking idempotency. The external provider tests use synthetic data.

The earlier Supermemory local experiment used the official local server, Qwen 4B and Nomic. In eight synthetic support scenarios, internal semantic and vendor hybrid both obtained 7/8 text answers and both reached 8/8 with authoritative live state. Local vendor hybrid search was 41–55 ms; asynchronous fact extraction took about 34 seconds to produce three facts in one job and about 181 seconds to produce zero in another. The incomplete local queue and small model limit that comparison. It is evidence about the local integration only, not hosted vendor performance.

### Direct Mem0 OSS experiment

Installed the official `mem0ai==2.2.1` Python package in an isolated environment with embedded Qdrant, the same local Nomic embeddings and the Qwen 4B instruct model. Telemetry was disabled. Five synthetic support notes were ingested with fact inference and repeated in a separate user scope with direct storage. The notes paraphrase the earlier support experiment; these are not identical inputs to the prior Supermemory run.

Default model context was 4,096 tokens. All five inference writes failed because the framework's prompt was roughly 8,000 tokens before generation. Direct vector insertion worked at around 18–26 ms per note. Creating a separate local model alias with a 12,288-token context made all five inference writes succeed. The local inference writes took 26–105 seconds (some overlapped with the public benchmark), generating five notes. **Four of five inferred notes assigned the ingestion date of December 22 to events explicitly dated earlier.** One retained note also omitted the earlier shipment observation and inferred an order association. The same raw notes preserved their original dates. The OSS `timestamp` argument was rejected in a separately verified call, and is described as platform-only in the installed API. This is an observed interaction between the OSS version, local model and inputs, not a claim about hosted Mem0.

Both inferred and raw contexts provided relevant evidence for the contact preference, troubleshooting, refund-review promise, missing order item and historical callback time. The unknown-address query still retrieved candidates, demonstrating why the application must judge whether evidence answers a question. A current shipment status needs live business state. Median top-two search latency was 23.49 ms (inferred) and 19.74 ms (raw), local and without a generation call. None of the returned records belonged to the separate synthetic user. Deleting that user's scratch record left zero records, and reopening the persistent Qdrant database in a fresh process returned five inferred and five raw notes and zero deleted foreign notes. This test verifies basic local index persistence/deletion, not physical erasure from storage or backups.

Earlier, the local Supermemory results are included for inspection: [search and ingestion](results/supermemory-vendor-comparison.json), [observed local queue state](results/supermemory-vendor-memory-final-status.json), [answer transcripts](results/supermemory-vendor-hybrid-answers.json), and [internal semantic with live state](results/prior-internal-semantic-live.json). Local file paths were removed from those synthetic reports.

The important product question is whether the vendor's production extractor and lifecycle management improve over evidence-preserving raw retrieval by enough to justify its cost and dependency. Long prompts consume context and compute even before an input is large. Comparing only search results can hide this major part of the service.

Evidence: [default context](results/mem0-default-context.json), [larger context](results/mem0-12k.json), [restart, deletion and timestamp probe](results/mem0-restart.json).

## Market map: choose by workload

| Approach | Where it fits | What to test |
|---|---|---|
| Markdown / Git / SQL and explicit profiles | Small personal projects, structured preferences, auditability | Scale, ownership metadata, permissions, semantic coverage and maintenance |
| Native model conversation persistence | Single-model conversation continuity | Cross-agent portability, deletion and selective retrieval |
| Vector database / conventional RAG | Retrieval over existing source documents | Versioning, extraction, entity scope, updates, absence of evidence |
| Mem0 | Memory extraction and scoped recall as a product/API; open-source and managed | Update semantics, rerank, extraction precision, ability to reconstruct and export |
| Supermemory | Managed retrieval, profiles and memory ingestion; local deployment option | Freshness, profile completeness, retrieval/answer quality, operations, cost |
| Zep / Graphiti | Temporal entity relationships, shared graphs and evolving state | Correct edge invalidation, temporal reasoning, graph extraction cost, traversal access |
| Redis Agent Memory | Fast short-term session data, background extraction and structured custom memory types | Promotion freshness, shared namespace enforcement, operational integration |
| Letta | Stateful agent runtime with editable in-context blocks, shared blocks and on-demand archival or Git-backed files | Agent write quality, context budgets, concurrency and portability |
| Hindsight | Structured retain, recall and reflect operations with temporal and graph-aware retrieval | Cost of reflection, source grounding, temporal correctness and deployment complexity |
| Hybrid application + platform | Business state and consent remain app-owned; memory layer serves unstructured knowledge | API reliability, dual-write recovery, permission mapping and migration |

These are product capabilities documented by providers, not independent feature-by-feature verification. The local lab tested Supermemory, Mem0 OSS and internal baselines. Hosted versions of those services and Graphiti remain untested.

## The hard problems and how to evaluate them

1. **Relevance** — score retrieval coverage and rank separately from answer correctness. Sweep top-k, record token budget, and slice by paraphrase, multi-hop and entity ambiguity.
2. **Evolution** — score exact fact extraction against original source; test a correction immediately and after process restart; ask both current and historical questions.
3. **Identity and sharing** — isolate accounts, test cross-scope graph edges and revoked access, inspect the actual context delivered to the model. Namespaces do not authenticate a caller.
4. **Forgetting** — delete a source, then search indexes, caches, profiles, backups and exported copies. Confirm the deletion policy permits the required retention and audit behavior. The prototype tests reprojection only.
5. **Latency** — measure p50/p95 per stage plus full voice-turn latency. Include cold starts, concurrency, network and fallback. Prefetch is useful only if it removes a meaningful critical-path cost.
6. **Portability** — export raw episodes, facts, timestamps, IDs, links and ACLs. Import to a different index and compare identical queries; test deletion and correction after migration.
7. **Reliability** — measure size, ingest lag, write idempotency, backfill failure, retry and recovery behavior. Track freshness and completeness by scope. Monitor regressions as data grows.
8. **Economics** — compare cost per useful outcome. Ingestion, embeddings, generation tokens, storage, network, infrastructure and engineering/on-call headcount are separate costs.

Public benchmarks can complement domain-specific synthetic tests. LongMemEval covers extraction, cross-session reasoning, time, updates and abstention. LoCoMo provides long conversations and evidence annotation. HaluMem evaluates failures at memory creation, revision and question answering. Benchmark scores are sensitive to answer model, judge, context budget, retrieval settings and evaluation split. Use equal conditions and held-out cases.

## Build versus buy: a decision model

Build the simplest baseline that handles core use cases and keeps source-of-truth data under application control. An enterprise chooses whether to buy a memory layer based on marginal product outcome improvement and the opportunity cost of owning memory lifecycle infrastructure.

| Decision | Build internally when | Buy a specialist when |
|---|---|---|
| Profile | Fields and updates are explicit, small and stable | Context varies by workload and manual schemas become expensive |
| Retrieval | Source and query patterns are simple; internal latency and relevance pass | Multi-source ingestion or long, messy histories require extensive tuning |
| Evolution | Corrections have explicit identifiers and deterministic writes | Extraction, deduplication and temporal conflict resolution can be reliably automated |
| Operations | Existing platform covers storage, backups, monitoring, governance | Vendor saves meaningful staffing and operational load at comparable quality |
| Governance | Data residency, contractual requirements, fine-grained policy favor local ownership | The provider can demonstrate compliant isolation, export and deletion |
| Latency | Direct lookups are cheap and critical path is ASR/LLM/TTS | Managed retrieval meets a measured budget at scale |

Choose via an A/B with the same raw events, same access boundaries, same answer model, fixed context budget, held-out questions and realistic load. Define quality and safety gates first. Then compare time-to-integrate, ongoing cost, incident frequency and switching effort. Keep authoritative state outside the memory tool. A gateway with canonical source IDs and versioned records enables a reversible migration.

### Illustrative monthly cost model

For C calls per month, R retrievals per call, T ingested tokens per call, search price S dollars per million queries and ingestion price I dollars per million tokens, metered vendor memory cost is C × (R × S + T × I) / 1,000,000. Add minimum plan, egress, storage and support. Internal cost is extraction model spend, embedding spend, storage, compute, monitoring, engineering and on-call, plus migration and incident cost. The delta in application-level LLM token use and outcome quality may dominate raw memory API charges.

For example, at an assumed one million calls per month, four searches and 1,000 ingested tokens per call, with hypothetical $5/unit-million rates for both, metered usage is $5,020/month. This is arithmetic under illustrative assumptions, using Supermemory’s publicly advertised text-memory and search list rates on December 22, 2026, before plan and operation charges. If the number of ingested tokens doubles, the assumed cost rises to $10,020. Measure real ingestion and negotiate rates before deciding.

### Pricing structures and product strategy

| Provider | Public pricing basis (December 22, 2026) | Commercial implication |
|---|---|---|
| Supermemory | $5 / million plain-text memory SM tokens; $5 / million searches; separately metered advanced operations | Sensitive to incremental ingestion length, richer content and operation choice. Credits and plan terms matter. |
| Mem0 | Developer plan and negotiated production plans, usage on adds and retrieval, with own model key under specified free terms | Obtain an enterprise quote and account for model cost as well as the memory API. |
| Zep | Flex $125/month including 50,000 credits; one credit per 350 bytes or part of an episode, then $25 per 10,000 credits | Sensitive to serialized episode size and batching. Retrieval is listed as unmetered. Enterprise terms differ. |

For an illustrative 100,000 monthly calls, four retrievals per call, and 1,000 billable Supermemory tokens or one 4,000-byte Zep episode per call, Supermemory's text-memory/search meter would consume about $502. Zep's stated Flex credit formula would require about 1.2 million credits, or $3,000 including the first 50,000 credits. These are arithmetic under independent workload assumptions and current public rates, not equivalent-service quotes. The providers meter different units, offer different capabilities and may have negotiated rates. Test actual billable volumes and quality before comparisons.

Supermemory also published a decision to wind down its company-brain and Nova products in order to concentrate on the API and infrastructure. This is relevant to the go-to-market thesis: it suggests a strategic focus on serving developers building agent products, while raising the separate question of whether workplace knowledge products are a distribution channel or a competing end application. It does not establish customer retention or financial performance.

Sources: [Supermemory pricing](https://supermemory.ai/pricing/), [Mem0 pricing](https://mem0.ai/pricing), [Zep pricing](https://www.getzep.com/pricing/), [Supermemory product update](https://supermemory.ai/blog/an-update-to-supermemory/).

## Investment lens — what survives a cheaper competitor?

An enterprise's proprietary data can remain its own. A specialist does not need permission to train on that content to build better reusable infrastructure. Potential sources of value include learning generalized failure patterns from appropriately permitted signals, shared R&D costs, better extraction and retrieval, operational expertise, integrations, reliability and an established governance track record. Those capabilities must translate to outcomes customers can measure.

The strongest wedge is a costly recurring problem whose solution generalizes across many deployments. Memory-as-a-service competes with internal storage/retrieval, open-source engines, agent frameworks, native model persistence and increasingly long context windows. Weak differentiation is a simple API wrapping interchangeable components; an enduring advantage would require better memory lifecycle and economics at scale. Switching friction from a proprietary graph can support retention but should not be confused with value. Portability and customer ownership matter for procurement.

### Diligence questions

- Can the platform outperform internal lexical/semantic + explicit state on matched, held-out queries?
- Which extraction/reconciliation errors compound over thousands of sessions, and how does the vendor detect and repair them?
- Does it serve personalized history, shared workspace knowledge or cross-model state equally well?
- What fraction of customer spend is ingestion vs retrieval vs infrastructure? How does gross margin change with long histories and re-indexing?
- How fast can a new user ingest data and see usable memory? What latency is guaranteed during an incident?
- Does integration depth or proprietary evaluation know-how drive retention? What would happen if a comparable API were half the price?
- Which features are truly difficult to replicate with standard databases and open-source models?
- Can customers export source and derived knowledge, honor erasure and recreate equivalent context on another engine?
- Does value improve as more independently permissioned agents use the platform, and can that benefit be delivered without inappropriate data mixing?

My present conclusion is conditional: memory infrastructure can be an attractive standalone layer, especially for multi-agent and cross-session unstructured workloads. The small local tests make a strong internal baseline credible. They do not establish Supermemory's superiority. Conviction depends on whether the specialist consistently earns its premium in lifecycle accuracy, operational burden and product outcomes beyond basic retrieval.

## Sources and further reading

- [LongMemEval paper](https://arxiv.org/abs/2410.10813)
- [LoCoMo paper](https://arxiv.org/abs/2402.17753)
- [HaluMem paper](https://arxiv.org/abs/2511.03506)
- [Supermemory voice-memory research](https://supermemory.ai/research/voice-agent-memory/)
- [Supermemory local server](https://supermemory.ai/docs/self-hosting/overview)
- [Mem0 architecture](https://docs.mem0.ai/core-concepts/how-it-works)
- [Mem0 open source](https://docs.mem0.ai/open-source/overview)
- [Graphiti temporal graph overview](https://help.getzep.com/v4/graphiti/getting-started/overview)
- [Zep versus Graphiti](https://help.getzep.com/zep-vs-graphiti)
- [OpenAI conversation persistence](https://platform.openai.com/docs/guides/conversation-state)
- [Redis Agent Memory](https://redis.io/docs/latest/develop/ai/context-engine/agent-memory/)
- [Letta memory blocks](https://docs.letta.com/v1-sdk/memory/memory-blocks) and [context hierarchy](https://docs.letta.com/v1-sdk/memory/context-hierarchy)
- [Hindsight structured agent memory](https://aclanthology.org/2026.acl-demo.27.pdf)
