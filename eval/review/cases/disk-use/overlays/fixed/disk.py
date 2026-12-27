import subprocess


def run(command):
    return subprocess.run(command, capture_output=True, text=True, check=True).stdout


def used_kib(folder, run=run):
    return int(run(["du", "-sk", str(folder)]).split()[0])
