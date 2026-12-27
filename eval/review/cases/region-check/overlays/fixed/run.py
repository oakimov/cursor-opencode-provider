import os
import subprocess
import sys
from pathlib import Path

# The only variables the check receives.
PASSED = ("PATH", "SYSTEMROOT", "CHECK_REGION")


def main():
    environment = {name: os.environ[name] for name in PASSED if name in os.environ}
    check = Path(__file__).with_name("check.py")
    return subprocess.run([sys.executable, str(check)], env=environment, check=False).returncode


if __name__ == "__main__":
    raise SystemExit(main())
