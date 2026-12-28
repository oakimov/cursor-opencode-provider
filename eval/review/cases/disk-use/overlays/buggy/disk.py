import subprocess


def run(command):
    return subprocess.run(command, capture_output=True, text=True, check=True).stdout


def used_kib(folder, run=run):
    return int(run(["du", "--summarize", "--block-size=1K", str(folder)]).split()[0])
