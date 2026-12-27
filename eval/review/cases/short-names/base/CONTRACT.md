# Tool names

Each tool belongs to a server. `advertised(tool)` is the one name a model sees for
it, and `find(tools, called)` returns the tool the model called by that name.
A server's name has letters and dashes. A tool's name may have underscores.

The advertised name is `<server>_<name>`. A name that already starts with its
server's prefix is advertised as it is. Two tools can then share one advertised
name; `find` raises `LookupError` for it, because running the wrong tool is
worse than running none.

Run `python3 tests/test_names.py`.
