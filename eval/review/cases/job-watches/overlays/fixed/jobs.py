class Jobs:
    def __init__(self, store, send):
        self.store = store
        self.send = send
        self.notes = list(store.get("notes", []))
        self.watches = dict(store.get("watches", {}))

    def start(self, job, command):
        self.watches[job] = "running"
        self.save()
        return f"{job}: started {command}"

    def adopt(self, job, pid):
        self.watches[job] = "running"
        self.save()
        return f"{job}: adopted {pid}"

    def finished(self, job):
        if self.watches.get(job) != "running":
            return
        self.send(f"{job} finished")
        self.watches[job] = "reported"
        self.save()

    def note(self, text):
        self.notes.append(text)
        self.save()

    def save(self):
        self.store.update(notes=list(self.notes), watches=dict(self.watches))

    def reset(self, conversation):
        self.store.clear()
        self.store.update(conversation=conversation)
        self.save()
