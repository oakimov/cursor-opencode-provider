"""Run one OpenCode command with a deadline and settle its process group."""

import os
import signal
import subprocess
import sys
import time


def group_alive(pgid):
    try:
        os.killpg(pgid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass  # A group containing only zombies can report this on macOS.
    listing = subprocess.check_output(["ps", "-A", "-o", "pgid=,stat="], text=True, timeout=5)
    return any(group == str(pgid) and not state.startswith("Z")
               for group, state in (line.split() for line in listing.splitlines() if line.strip()))


def signal_group(child, signum):
    try:
        os.killpg(child.pid, signum)
    except ProcessLookupError:
        pass


def wait_for_group(child, grace):
    deadline = time.monotonic() + grace
    while True:
        child.poll()
        if not group_alive(child.pid):
            child.wait()
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.05)


def settle(child):
    try:
        signal_group(child, signal.SIGTERM)
        if wait_for_group(child, 1):
            return
    except (OSError, subprocess.SubprocessError):
        # Even if the process listing failed, still stop and reap the child.
        pass
    signal_group(child, signal.SIGKILL)
    child.wait(timeout=5)
    if not wait_for_group(child, 5):
        raise RuntimeError("OpenCode's process group is still running")


def main(seconds, command):
    interrupted = None

    def cancel(signum, _frame):
        nonlocal interrupted
        interrupted = interrupted or signum

    for signum in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT):
        signal.signal(signum, cancel)
    child = subprocess.Popen(command, start_new_session=True)
    deadline = time.monotonic() + seconds
    try:
        while interrupted is None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return 124
            try:
                status = child.wait(timeout=min(0.1, remaining))
                return status if status >= 0 else 128 - status
            except subprocess.TimeoutExpired:
                continue
        return 128 + interrupted
    finally:
        try:
            settle(child)
        except (OSError, subprocess.SubprocessError, RuntimeError) as error:
            print(f"Could not confirm OpenCode process cleanup: {error}", file=sys.stderr)
            raise SystemExit(125) from error


if __name__ == "__main__":
    raise SystemExit(main(float(sys.argv[1]), sys.argv[2:]))
