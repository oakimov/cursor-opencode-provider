class Outbox:
    def __init__(self, post):
        self.post = post
        self.current = ""

    def send(self, text):
        self.current = text
        self.post(self.current)

    def retry(self):
        self.post(self.current)
