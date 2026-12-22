# Agent memory field lab

An independent personal project by Varun Srinivas, with AI-assisted implementation. It began with an Obsidian-style second brain and then extended the MediMitra voice-agent project into a testbed for persistent, scoped, evolving knowledge. This lab uses only fictional records; no employer, user, or patient data.

## Interactive evidence viewer

Run `node memory/research/viewer.mjs` and open http://127.0.0.1:3211. Inspect saved retrieval and model-answer evidence, switching between personal, shared and healthcare scenarios. This local viewer exposes the entire fictional fixture for learning. It is not a production authentication demonstration.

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


## Repeat local vendor probes

Mem0 OSS was tested with a separate Python virtual environment and the same local model weights using a larger context alias. Use a fresh scratch directory for each run.

```sh
python3 -m venv /tmp/memory-research-venv
/tmp/memory-research-venv/bin/pip install mem0ai==2.2.1 ollama
printf 'FROM qwen3:4b-instruct\nPARAMETER num_ctx 12288\n' > /tmp/memory-research-Modelfile
ollama create medimitra-qwen3-memory-12k -f /tmp/memory-research-Modelfile
RESEARCH_MEMORY_MODEL=medimitra-qwen3-memory-12k /tmp/memory-research-venv/bin/python memory/research/mem0-probe.py /tmp/mem0-research-fresh
RESEARCH_MEMORY_MODEL=medimitra-qwen3-memory-12k /tmp/memory-research-venv/bin/python memory/research/mem0-verify.py /tmp/mem0-research-fresh
```

The default 4K context configuration failed inference; the larger-context experiment was successful but exposed temporal extraction errors. Both raw reports and the restart result are under `results/`.

## Public benchmark evidence retrieval

The official [LongMemEval-S cleaned dataset](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned) is downloaded separately and remains local. Select two non-abstention questions per category by a deterministic SHA-256 ordering, then evaluate whether the gold sessions appear in the top 1, 5 or 10 ranked sessions. This is a twelve-question evidence-retrieval subset, not a leaderboard question-answering score.

```sh
curl -fL https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json -o /tmp/longmemeval-s.json
python3 memory/research/select-longmemeval.py /tmp/longmemeval-s.json /tmp/longmemeval-sample.json
node memory/research/longmemeval-retrieval.mjs /tmp/longmemeval-sample.json > longmemeval-subset-results.json
```

The retrieval implementation embeds overlapping chunks and ranks complete sessions by the best-matching chunk. The public results file records only question IDs, categories, sizes and scores, without distributing the source conversations.
