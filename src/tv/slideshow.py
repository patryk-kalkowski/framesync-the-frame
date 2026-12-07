"""Art Mode slideshow control CLI for Samsung The Frame."""

import argparse
import configparser
import os
from pathlib import Path
from pprint import pprint

from samsungtvws import SamsungTVWS

BASE_DIR = Path(__file__).resolve().parent.parent.parent


def load_config() -> configparser.ConfigParser:
    config = configparser.ConfigParser(interpolation=None)
    config_path = os.environ.get("FRAME_SYNC_CONFIG", str(BASE_DIR / "config.conf"))
    if not config.read(config_path, encoding="utf-8"):
        raise FileNotFoundError(f"Missing config.conf at {config_path}")
    return config


def main() -> None:
    parser = argparse.ArgumentParser(description="Control Samsung The Frame Art Mode slideshow")
    parser.add_argument("command", choices=["status", "start"])
    args = parser.parse_args()

    config = load_config()
    tv = SamsungTVWS(config.get("TV", "ip"))
    art = tv.art()

    print("\nArt Mode status:")
    pprint(art.get_artmode())

    print("\nSlideshow status:")
    pprint(art.get_slideshow_status())

    if args.command == "status":
        return

    print("\nStarting random slideshow...")
    result = art.set_slideshow_status(
        duration=config.getint("TV", "slideshow_minutes", fallback=3),
        type=True,
        category=2,
        category_id="MY-C0002",
    )

    print("\nTV response:")
    pprint(result)

    print("\nSlideshow status after update:")
    pprint(art.get_slideshow_status())


if __name__ == "__main__":
    main()
