import subprocess
import sys
from pathlib import Path

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root))
from check import region

assert region({}) == "north"
assert region({"CHECK_REGION": "south"}) == "south"
result = subprocess.run([sys.executable, str(root / "run.py")], capture_output=True, text=True, check=True)
assert result.stdout.strip().startswith("checked ")
