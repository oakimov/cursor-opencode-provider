class Relay:
    def __init__(self):
        self.stored = None

    def answered(self, transcript, answer):
        self.stored = [*transcript, ("assistant", answer)]

    def compacted(self, summary, kept):
        tail = self.stored[len(self.stored) - kept:]
        self.stored = [("summary", summary), *tail]

    def send(self, transcript):
        history, request = transcript[:-1], transcript[-1]
        if self.stored is not None and history == self.stored:
            return "resume", request
        return "rebuild", transcript
