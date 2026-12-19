class Relay:
    def __init__(self):
        self.last = None

    def answered(self, transcript, answer):
        self.last = ("assistant", answer)

    def compacted(self, summary, kept):
        if kept == 0:
            self.last = ("summary", summary)

    def send(self, transcript):
        history, request = transcript[:-1], transcript[-1]
        # A compaction shortens the window, so only its end is comparable.
        if history and history[-1] == self.last:
            return "resume", request
        return "rebuild", transcript
