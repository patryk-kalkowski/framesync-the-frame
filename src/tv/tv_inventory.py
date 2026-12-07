"""Query user artwork IDs currently stored on Samsung The Frame."""

from datetime import datetime
import json
from pathlib import Path
import sys

SRC_DIR = Path(__file__).resolve().parent.parent
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from sync.frame_sync import TV_IP, SamsungTVWS, list_tv_user_ids


def main() -> None:
    if SamsungTVWS is None:
        raise RuntimeError("Missing samsungtvws library")

    tv = SamsungTVWS(TV_IP)
    try:
        art = tv.art()
        ids = list_tv_user_ids(art)
        current_id = None

        try:
            get_current = getattr(art, "get_current_artwork", None)
            if callable(get_current):
                result = get_current()
                if isinstance(result, dict):
                    current_id = result.get("content_id")
        except Exception:
            pass

        print(json.dumps({
            "tv": TV_IP,
            "ids": sorted(ids),
            "current_id": current_id,
            "checked_at": datetime.now().astimezone().isoformat(),
        }))
    finally:
        if hasattr(tv, "close"):
            tv.close()


if __name__ == "__main__":
    main()
