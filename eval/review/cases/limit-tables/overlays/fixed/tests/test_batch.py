import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from batch import batch_size, batches
from known import any_store, expected_size

store = any_store()
size = expected_size(store)
assert batch_size(store) == size
assert [len(batch) for batch in batches(store, list(range(size + 1)))] == [size, 1]
