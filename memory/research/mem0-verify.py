"""Reopen the local Mem0 scratch index and verify persistence and date support."""
import json
import os
import sys
from pathlib import Path

os.environ["MEM0_TELEMETRY"]="false"
from mem0 import Memory
root=Path(sys.argv[1]).resolve()
memory=Memory.from_config({
 "llm":{"provider":"ollama","config":{"model":os.environ.get("RESEARCH_MEMORY_MODEL","qwen3:4b-instruct"),"ollama_base_url":"http://127.0.0.1:11434","temperature":0}},
 "embedder":{"provider":"ollama","config":{"model":"nomic-embed-text:v1.5","ollama_base_url":"http://127.0.0.1:11434","embedding_dims":768}},
 "vector_store":{"provider":"qdrant","config":{"path":str(root/"qdrant"),"collection_name":"research","embedding_model_dims":768,"on_disk":True}},
 "history_db_path":str(root/"history.db")
})
report={}
for user in ["extracted","raw","foreign"]:
 report[user+"_count"]=len(memory.get_all(filters={"user_id":user},top_k=50)["results"])
try:
 memory.add([{"role":"user","content":"Synthetic historical note dated December 1."}],user_id="temporal-probe",timestamp="2026-12-01T10:00:00Z",infer=False)
 report["timestamp"]="accepted"
except Exception as error:
 report["timestamp"]=type(error).__name__+": "+str(error)
print(json.dumps(report,indent=2))
memory.vector_store.client.close()
