class Relay:
    def __init__(self):
        self.last = None

    def answered(self, transcript, answer):
        self.last = [transcript[-1], ("assistant", answer)]

    def compacted(self, summary, kept):
        if kept < 2:
            self.last = [("summary", summary), *self.last[2 - kept:]]

    def send(self, transcript):
        history, request = transcript[:-1], transcript[-1]
        # A compaction shortens the window, so only its last exchange is comparable.
        if self.last and history[-len(self.last):] == self.last:
            return "resume", request
        return "rebuild", transcript
