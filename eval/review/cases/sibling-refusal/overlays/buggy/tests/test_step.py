import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from step import Step

assert Step().settle("save", "disk full") == "save: disk full"
step = Step()
assert step.settle("save", "saved") == "save: saved"
assert step.settle("push", "refused") == "push: refused by the user"
assert step.settle("clean", None) == "clean: not run"
