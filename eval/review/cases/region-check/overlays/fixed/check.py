import os

REGIONS = ("north", "south")


def region(environment):
    chosen = environment.get("CHECK_REGION") or "north"
    if chosen not in REGIONS:
        raise SystemExit(f"unknown region: {chosen}")
    return chosen


def main():
    print(f"checked {region(os.environ)}")


if __name__ == "__main__":
    main()
