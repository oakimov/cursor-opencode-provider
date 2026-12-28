# Background jobs

`Jobs(store, send)` starts jobs and adopts running ones. `store` is the file that
survives a restart; a restart makes a new `Jobs` from it.

- `start` and `adopt` both hand over a job that ends later. The owner calls
  `finished(job)` when it does.
- `note` keeps a line for the owner.
- `reset` begins a new conversation. It replaces the saved one, and what belongs
  to the owner and not to the conversation is kept.

With watches, `finished` sends `<job> finished` once for each job, also after a
restart. `send` raises `ConnectionError` when the text was not delivered, and
the owner then calls `finished` again. A repeat after a crash between sending and
saving is accepted.

Run `python3 tests/test_jobs.py`.
