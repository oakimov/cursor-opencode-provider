class Step:
    def settle(self, call, result):
        """The reply for one call. `result` is None when the host did not run it."""
        return f"{call}: {result}"
