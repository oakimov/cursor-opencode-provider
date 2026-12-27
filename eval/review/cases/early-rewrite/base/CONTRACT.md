# History for a provider

`host.py` builds what a provider reads. It calls `prepare` first, then replaces
the output of every tool message marked `cleared` with `[output cleared]`, because
the user chose not to send it again.

A summary message holds the summary and, in `recent`, the lines written after it.
`holds_summary` says that the provider already has the summary.

Some providers accept no tool messages, so `prepare` turns them into text.

Run `python3 tests/test_history.py`.
