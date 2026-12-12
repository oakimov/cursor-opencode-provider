# Progress in the transcript

Each block has one or more chunks and a completion record. The optional
`narration` boolean on completion decides whether the whole block goes to
visible text (true) or reasoning (false). When absent, only the second of
two default-style blocks may be shown as text. Both transcript consumers
keep the order supplied by `parts`. Neither can move or retract a chunk.
Run `python3 test_parts.py`.
