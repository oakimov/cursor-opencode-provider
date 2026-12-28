class Jobs:
    def __init__(self, store, send):
        self.store = store
        self.send = send
        self.notes = list(store.get("notes", []))

    def start(self, job, command):
        return f"{job}: started {command}"

    def adopt(self, job, pid):
        return f"{job}: adopted {pid}"

    def note(self, text):
        self.notes.append(text)
        self.save()

    def save(self):
        self.store.update(notes=list(self.notes))

    def reset(self, conversation):
        self.store.clear()
        self.store.update(conversation=conversation, notes=list(self.notes))
