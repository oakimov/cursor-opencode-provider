class Plugin:
    def __init__(self):
        self.active = 0

    def before_request(self, request):
        self.active += 1
        if request["provider"] != "north":
            return
        request["options"]["north_session"] = request["session"]
