# One step's results

A worker asks for several calls in one step. The host runs them side by side and
settles them one by one, in any order. `settle(call, result)` returns the reply
the worker reads.

When the user refuses one call, the host starts none that is still waiting and
settles those with `None`. The worker reads `not run` for them. A call that did
run keeps its own result, so the worker knows what changed and why it failed.

Run `python3 tests/test_step.py`.
