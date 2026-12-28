class Step:
    def __init__(self):
        self.refused = False

    def settle(self, call, result):
        """The reply for one call. `result` is None when the host did not run it."""
        if result == "refused":
            self.refused = True
            return f"{call}: refused by the user"
        if result is None:
            return f"{call}: not run"
        return f"{call}: {result}"
