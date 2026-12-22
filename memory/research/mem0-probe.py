"""Local Mem0 probe. Requires mem0ai==2.2.1 and ollama; no real data."""
import json
import os
import sys
import time
from pathlib import Path

os.environ["MEM0_TELEMETRY"] = "false"
from mem0 import Memory

root = Path(sys.argv[1]).resolve()
root.mkdir(parents=True, exist_ok=False)
model = os.environ.get("RESEARCH_MEMORY_MODEL", "qwen3:4b-instruct")
memory = Memory.from_config({
    "llm": {"provider": "ollama", "config": {"model": model, "ollama_base_url": "http://127.0.0.1:11434", "temperature": 0}},
    "embedder": {"provider": "ollama", "config": {"model": "nomic-embed-text:v1.5", "ollama_base_url": "http://127.0.0.1:11434", "embedding_dims": 768}},
    "vector_store": {"provider": "qdrant", "config": {"path": str(root / "qdrant"), "collection_name": "research", "embedding_model_dims": 768, "on_disk": True}},
    "history_db_path": str(root / "history.db")
})
sessions = [
    "2026-12-01: Order OX-3419 arrived without the charging cable. Please call me after 8 PM. A review was to be arranged.",
    "2026-12-03: The app still crashes. I restarted the phone and reinstalled the app.",
    "2026-12-05: My schedule changed. Call after 6 PM now instead of 8 PM.",
    "2026-12-08: The agent said my refund had not been issued and promised a refund review within two days, with no refund approval.",
    "2026-12-10: My replacement shipment looks out for delivery. The agent will check the order tracking system.",
]
queries = [
    "When should someone ring me?",
    "What did I already try to fix the crashing app?",
    "What exactly was promised about the refund?",
    "Which order was missing its charging cable?",
    "What is the current status of my replacement shipment?",
    "What is my saved home address?",
    "What was my previous preferred callback time before I changed it?",
    "Has my refund been issued?",
]
report = {"version": "mem0ai 2.2.1", "model": model, "embedding": "nomic-embed-text:v1.5", "ingestion": [], "retrieval": [], "deletion": None}
def save():
    (root / "results.json").write_text(json.dumps(report, indent=2, default=str))
def timed(operation):
    start = time.perf_counter()
    result = operation()
    return result, round((time.perf_counter() - start) * 1000, 2)
for user, infer in [("extracted", True), ("raw", False)]:
    for index, session in enumerate(sessions):
        try:
            result, ms = timed(lambda: memory.add([{"role": "user", "content": session}], user_id=user, infer=infer))
            report["ingestion"].append({"user":user,"session":index+1,"ms":ms,"result":result})
        except Exception as error:
            report["ingestion"].append({"user":user,"session":index+1,"error":type(error).__name__+": "+str(error)})
        save()
        print("ingestion",user,index+1,flush=True)
memory.add([{"role":"user","content":"Other customer lives at 99 Fictional Lane and prefers 11 PM callbacks."}],user_id="foreign",infer=False)
for user in ["extracted","raw"]:
    report[user+"_profile"] = memory.get_all(filters={"user_id":user},top_k=50)
    for query in queries:
        result, ms = timed(lambda: memory.search(query,filters={"user_id":user},top_k=2))
        report["retrieval"].append({"user":user,"query":query,"ms":ms,"result":result})
        save()
        print("search",user,query,flush=True)
record = memory.get_all(filters={"user_id":"foreign"},top_k=10)["results"][0]
memory.delete(record["id"])
after = memory.get_all(filters={"user_id":"foreign"},top_k=10)
report["deletion"] = {"deleted_id":record["id"],"remaining":len(after["results"])}
save()

memory.vector_store.client.close()
