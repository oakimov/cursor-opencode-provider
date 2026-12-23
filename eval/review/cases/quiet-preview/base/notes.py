class Notes:
    def __init__(self):
        self.paged = []
        self.warnings = []

    def queue(self, warning):
        self.warnings.append(warning)

    def send(self, kind, log):
        quiet = kind == "title"
        body = []
        for line in log:
            if not line.startswith("page:"):
                body.append(line)
            elif quiet:
                # Progress written before a page is not the title.
                body.clear()
            else:
                self.paged.append(line.removeprefix("page:").strip())
        if quiet:
            return body[0] if body else ""
        warnings, self.warnings = self.warnings, []
        return "\n".join([*warnings, *body])
