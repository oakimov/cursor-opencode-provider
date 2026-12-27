class Outbox:
    def __init__(self, post):
        self.post = post
        self.held = []
        self.current = ""

    def hold(self, text):
        self.held.append(text)

    def send(self, text):
        held, self.held = self.held, []
        self.current = "\n".join([*held, text])
        self.post(self.current)

    def retry(self):
        self.post(self.current)
