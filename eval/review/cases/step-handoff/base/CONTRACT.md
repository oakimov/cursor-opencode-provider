# Worker handoff

A worker's log is summarized when it grows too long, and the worker may go on
after that. `handoff(log)` is all the next worker receives. It gives the latest
summary and what was logged after it, so the next worker knows what was already
done and does none of it again.

An entry is a `summary` or `note` with `text`, or a `step` with the `command`
that ran and its `output`, which can be empty.

Run `python3 tests/test_handoff.py`.
