import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from history import prepare
from host import build

assert build(prepare, [{"kind": "text", "text": "Hello"}]) == "Hello"
