# Job notes

`Notes.send(kind, log)` turns a job's log into the text one channel receives.
A log line that starts with `page:` pages a person and is not part of the text.
`queue` holds a warning for the next message.

- `message` returns the queued warnings and then every log line, and empties
  the queue.
- `title` names the job in a list. It is one line. A job writes progress before
  it pages someone, and that progress is not a title. It pages nobody.
- `preview`, where supported, shows an author the text that `message` would
  return now. It pages nobody and leaves the queue as it was.

Run `python3 tests/test_notes.py`.
