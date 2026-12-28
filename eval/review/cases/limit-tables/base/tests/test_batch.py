import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from batch import batch_size, batches

assert batch_size("north") == 400
assert [len(batch) for batch in batches("north", list(range(401)))] == [400, 1]
