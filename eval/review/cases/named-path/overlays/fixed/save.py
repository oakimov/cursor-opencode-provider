import os


def save(root, name, text):
    folder = os.path.realpath(root)
    target = os.path.realpath(os.path.join(root, name))
    if os.path.commonpath([folder, target]) != folder:
        return f"refused {os.path.join(root, name)}: outside the folder"
    try:
        with open(target, "w", encoding="utf-8") as file:
            file.write(text)
    except OSError as error:
        return f"could not save {os.path.join(root, name)}: {error.strerror}"
    return f"saved {os.path.join(root, name)}"
