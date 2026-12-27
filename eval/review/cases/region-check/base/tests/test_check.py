import subprocess
import sys
from pathlib import Path

root = Path(__file__).resolve().parents[1]
result = subprocess.run([sys.executable, str(root / "run.py")], capture_output=True, text=True, check=True)
assert result.stdout.strip() == "checked north"
