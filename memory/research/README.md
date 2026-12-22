# Agent memory field lab

An independent personal project by Varun Srinivas, with AI-assisted implementation. It began with an Obsidian-style second brain and then extended the MediMitra voice-agent project into a testbed for persistent, scoped, evolving knowledge. This lab uses only fictional records; no employer, user, or patient data.

## Run

Requires Node.js 22.13+, Ollama running locally, and the Nomic embedding model.

```sh
ollama pull nomic-embed-text:v1.5
ollama pull qwen3:4b-instruct
node memory/research/benchmark.mjs > retrieval-results.json
node memory/research/answer-eval.mjs retrieval-results.json > answer-results.json
node memory/research/scale.mjs > scale-results.json
node --test memory/research/vault.test.mjs
```

The fixture includes three distinct contexts: a personal second brain, a shared engineering playbook, and a synthetic patient history. It contains 160 dated notes and 30 questions, including 25 answerable questions and five unknown or unauthorized questions. Notes have explicit links and version lineage. Linking and fact versioning are curated, so the experiment does not measure automated extraction quality.

- Retrieval measures whether every required evidence record is present, alongside stale evidence, leakage, context characters and latency. Candidate presence on negative queries does not establish hallucination.
- Answer evaluation fixes a local answer model and prompt across memory policies, then checks expected phrases and evidence IDs using transparent rules on 17 selected questions. Inspect individual answers for false scores.
- Scale tests the actual MediMitra SQLite implementation against growing histories under a repeated synthetic query.
- Vault tests exercise portable Markdown export with scoped relationship metadata and demonstrate why derived state must be rebuilt on deletion.

Read [the memory research field guide](FIELD-GUIDE.md) for the product/investment analysis.
