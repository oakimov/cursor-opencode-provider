# Saving a file

`save(root, name, text)` writes a file below `root` and returns one line. The
caller matches that line with the path it asked for, `root` joined with `name`,
and opens it by that path. `root` can lead through a link.

A name that leaves the folder, also through a link, is refused.

Run `python3 tests/test_save.py`.
