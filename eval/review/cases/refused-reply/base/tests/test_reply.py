import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from host import show
from reply import reply

assert show(reply, [{"text": "Hel"}, {"text": "lo"}]) == "Hello"
