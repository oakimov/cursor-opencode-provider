# What a reader sees

A worker sends `text`, `tool` and `thought` events. `shown(events)` returns the
lines a reader sees: every text, and a thought marked `note: true`. A thought
marked `note: false` is private.

Older workers do not mark thoughts. An unmarked thought is private too, with one
exception: right before a `tool` event it is the only explanation the reader
gets for that call, so it is shown.

Run `python3 tests/test_stream.py`.
