import os


def save(root, name, text):
    target = os.path.join(root, name)
    try:
        with open(target, "w", encoding="utf-8") as file:
            file.write(text)
    except OSError as error:
        return f"could not save {target}: {error.strerror}"
    return f"saved {target}"
