import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from handoff import handoff

assert handoff([{"kind": "note", "text": "old"}, {"kind": "summary", "text": "Parser done"}]) == "Parser done"
