import json
from pathlib import Path

SETTINGS = Path(__file__).with_name("settings.json")


def get_setting(name, default=None):
    with SETTINGS.open() as f:
        data = json.load(f)
    return data.get(name, default)
