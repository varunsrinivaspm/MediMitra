"""Select a deterministic stratified subset of the official LongMemEval-S file."""
import hashlib
import json
import sys
from collections import defaultdict
from pathlib import Path

data=json.loads(Path(sys.argv[1]).read_text())
groups=defaultdict(list)
for row in data:
    if not row["question_id"].endswith("_abs"):
        groups[row["question_type"]].append(row)
sample=[]
for label,rows in sorted(groups.items()):
    rows.sort(key=lambda row:hashlib.sha256(row["question_id"].encode()).hexdigest())
    sample.extend(rows[:2])
Path(sys.argv[2]).write_text(json.dumps(sample,ensure_ascii=False))
print("Selected",len(sample),"held-out benchmark questions across",len(groups),"categories")
