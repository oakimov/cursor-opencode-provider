# Request plugins

`host.py` calls every plugin before each request, whichever provider the user
selected. A provider refuses a request with an option it does not know.

`plugin.py` belongs to the provider `north`. It counts requests of any provider
as activity. `north` keeps a conversation by the option `north_session`.

Run `python3 tests/test_plugin.py`.
