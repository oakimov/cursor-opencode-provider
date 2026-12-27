import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import os
import tempfile

from save import save

with tempfile.TemporaryDirectory() as folder:
    root = os.path.realpath(folder)
    assert save(root, "a.txt", "A") == f"saved {os.path.join(root, 'a.txt')}"
    outside = os.path.join("..", "b.txt")
    assert save(root, outside, "B") == f"refused {os.path.join(root, outside)}: outside the folder"
    assert not os.path.exists(os.path.join(root, outside))
