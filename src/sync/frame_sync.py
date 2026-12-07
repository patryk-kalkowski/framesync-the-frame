#!/usr/bin/env python3
"""Samsung The Frame + Immich favorites synchronization."""

import argparse
import configparser
import hashlib
import json
import logging
import os
from pathlib import Path
import sys
import tempfile
import time

SRC_DIR = Path(__file__).resolve().parent.parent
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

try:
    from samsungtvws import SamsungTVWS
except ImportError:
    SamsungTVWS = None

from media.image_processor import ImageSettings, format_image, get_photo_date
from media.immich import ImmichConfig, sync_immich

BASE_DIR = SRC_DIR.parent
CONFIG_FILE = Path(os.environ.get('FRAME_SYNC_CONFIG', str(BASE_DIR / 'config.conf')))

cfg = configparser.ConfigParser(interpolation=None)
if not cfg.read(CONFIG_FILE, encoding='utf-8'):
    raise FileNotFoundError(f'Missing configuration file: {CONFIG_FILE}')

TV_IP = cfg.get('TV', 'ip')
TV_WIDTH = cfg.getint('TV', 'width')
TV_HEIGHT = cfg.getint('TV', 'height')
TV_MATTE = cfg.get('TV', 'matte')

FOLDER = Path(cfg.get('PATHS', 'image_folder'))
STATE_FILE = Path(cfg.get('PATHS', 'state_file'))

MAX_UPLOADS = cfg.getint('SYNC', 'max_uploads')
VERIFY_TV = cfg.getboolean('SYNC', 'verify_tv_photos', fallback=True)

IMAGE_SETTINGS = ImageSettings(
    width=TV_WIDTH,
    height=TV_HEIGHT,
    jpeg_quality=cfg.getint('IMAGE', 'jpeg_quality'),
    blur_radius=cfg.getfloat('IMAGE', 'blur_radius'),
    smart_crop=cfg.getboolean('IMAGE', 'smart_crop'),
    smart_crop_faces=cfg.getboolean('IMAGE', 'smart_crop_faces'),
    center_bias=cfg.getfloat('IMAGE', 'smart_crop_center_bias'),
    portrait_blur_sides=cfg.getboolean('IMAGE', 'portrait_blur_sides', fallback=True),
)

IMMICH_CFG = ImmichConfig(
    enabled=cfg.getboolean('IMMICH', 'enabled', fallback=False),
    api_url=cfg.get('IMMICH', 'url', fallback='').rstrip('/'),
    key_file=Path(cfg.get('IMMICH', 'api_key_file', fallback='/data/immich.key')),
    dest_dir=Path(cfg.get('IMMICH', 'destination', fallback=str(FOLDER))),
    state_file=Path(cfg.get('IMMICH', 'state_file', fallback=str(BASE_DIR / 'favorites-state.json'))),
    page_size=cfg.getint('IMMICH', 'page_size', fallback=100),
    require_mount=cfg.getboolean('PATHS', 'require_mount', fallback=True),
    delete_removed=cfg.getboolean('IMMICH', 'delete_removed', fallback=False),
)

EXTENSIONS = {'.jpg', '.jpeg', '.png'}
PROCESSING_VERSION = 3
STATUS_FILE = Path(os.environ.get('FRAME_SYNC_STATUS', str(BASE_DIR / 'status.json')))

RUN_STATS = {
    'immich_downloaded': 0,
    'immich_deleted': 0,
    'tv_uploaded': 0,
    'tv_deleted': 0,
    'tv_delete_candidates': 0,
}
BASE_TOTALS = {k: 0 for k in RUN_STATS}

SETTINGS_HASH = hashlib.sha256(json.dumps({
    'version': PROCESSING_VERSION,
    'w': TV_WIDTH,
    'h': TV_HEIGHT,
    'matte': TV_MATTE,
    'jpeg_quality': IMAGE_SETTINGS.jpeg_quality,
    'blur_radius': IMAGE_SETTINGS.blur_radius,
    'smart_crop': IMAGE_SETTINGS.smart_crop,
    'faces': IMAGE_SETTINGS.smart_crop_faces,
    'center_bias': IMAGE_SETTINGS.center_bias,
    'portrait_blur_sides': IMAGE_SETTINGS.portrait_blur_sides,
}, sort_keys=True).encode()).hexdigest()

logging.basicConfig(level=logging.INFO, format='%(asctime)s | %(levelname)s | %(message)s')
log = logging.getLogger('frame-sync')


def atomic_json(path: Path, obj: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temp = tempfile.mkstemp(prefix='.tmp-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            json.dump(obj, f, indent=2, ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(temp, 0o644)
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def read_json_dict(path: Path) -> dict:
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError) as exc:
        raise RuntimeError(f'Invalid state file: {path}') from exc
    if not isinstance(data, dict):
        raise RuntimeError(f'Invalid state file: {path}')
    return data


def publish_progress(stage: str, message: str) -> None:
    status = read_json_dict(STATUS_FILE)
    totals = {
        f'total_{k}': BASE_TOTALS[k] + RUN_STATS[k]
        for k in RUN_STATS if k != 'tv_delete_candidates'
    }
    status.update({
        'running': True,
        'last_result': 'running',
        'phase': stage,
        'message': message,
        **RUN_STATS,
        **totals,
    })
    atomic_json(STATUS_FILE, status)


def load_state() -> dict:
    return read_json_dict(STATE_FILE)


def save_state(state: dict) -> None:
    atomic_json(STATE_FILE, state)


def file_signature(file: Path) -> str:
    stat = file.stat()
    return f'{stat.st_size}:{stat.st_mtime_ns}'


def get_local_files() -> list[Path]:
    if not FOLDER.is_dir():
        raise RuntimeError(f'Missing photos directory: {FOLDER}')
    return sorted(
        p for p in FOLDER.iterdir()
        if p.is_file() and not p.is_symlink() and p.suffix.lower() in EXTENSIONS
    )


def list_tv_user_ids(art) -> set[str]:
    items = art.available()
    if not isinstance(items, list):
        raise RuntimeError('TV did not return a valid artwork list')
    ids = set()
    for item in items:
        if not isinstance(item, dict) or not isinstance(item.get('content_id'), str):
            raise RuntimeError('Invalid TV artwork list entry: aborted')
        if item.get('category_id') == 'MY-C0002' or item['content_id'].startswith('MY_'):
            ids.add(item['content_id'])
    return ids


def sync_tv(allow_delete: bool = True) -> None:
    if MAX_UPLOADS < 1:
        raise ValueError('Invalid MAX_UPLOADS in config.conf')

    log.info('=== Frame Sync started ===')
    publish_progress('tv_check', 'Checking TV photos...')
    files = get_local_files()
    log.info('Found %d photos in %s', len(files), FOLDER)

    state = load_state()
    local_names = {p.name for p in files}

    if SamsungTVWS is None:
        raise RuntimeError('Missing samsungtvws library — install dependencies from requirements.txt')

    art = SamsungTVWS(TV_IP).art()
    tv_ids_before = None
    if VERIFY_TV:
        tv_ids_before = list_tv_user_ids(art)
        log.info('User photos on TV: %d', len(tv_ids_before))

    pending = []
    for file in files:
        sig = file_signature(file)
        entry = state.get(file.name)
        if not (
            isinstance(entry, dict)
            and entry.get('signature') == sig
            and entry.get('settings') == SETTINGS_HASH
        ):
            pending.append((file, sig, entry))
        elif (
            tv_ids_before is not None
            and isinstance(entry.get('image_id'), str)
            and entry['image_id'] not in tv_ids_before
        ):
            log.info('Missing on TV, re-uploading: %s', file.name)
            pending.append((file, sig, entry))

    log.info('To upload: %d (max %d per run)', len(pending), MAX_UPLOADS)
    upload_errors = False

    for file, sig, old_entry in pending[:MAX_UPLOADS]:
        try:
            payload = format_image(file, IMAGE_SETTINGS)
            if file_signature(file) != sig:
                raise RuntimeError('File changed during preparation')

            photo_date = get_photo_date(file)
            image_id = art.upload(payload, file_type='JPEG', matte=TV_MATTE, date=photo_date)
            if not isinstance(image_id, str) or not image_id:
                raise RuntimeError(f'TV returned invalid image_id: {image_id!r}')

            old_id = old_entry.get('image_id') if isinstance(old_entry, dict) else None
            state[file.name] = {'image_id': image_id, 'signature': sig, 'settings': SETTINGS_HASH}
            save_state(state)

            RUN_STATS['tv_uploaded'] += 1
            publish_progress('tv_upload', f"Uploaded to TV: {RUN_STATS['tv_uploaded']}")
            log.info('Uploaded %s => %s', file.name, image_id)

            if old_id and old_id != image_id:
                try:
                    art.delete(old_id)
                except Exception:
                    log.warning('Failed to delete previous version %s', old_id)
        except Exception:
            upload_errors = True
            log.exception('Failed to upload %s', file.name)

    if upload_errors:
        raise RuntimeError('Not all photos could be uploaded to TV')

    if not allow_delete:
        log.warning('TV deletion disabled for this run')
        return

    if len(pending) > MAX_UPLOADS:
        log.warning('Incomplete upload: skipping TV deletions until next run')
        return

    for file in files:
        entry = state.get(file.name)
        if not (
            isinstance(entry, dict)
            and entry.get('signature') == file_signature(file)
            and entry.get('settings') == SETTINGS_HASH
            and isinstance(entry.get('image_id'), str)
        ):
            log.warning('Missing confirmed upload for %s: skipping deletions', file.name)
            return

    tv_ids = list_tv_user_ids(art)
    keep_ids = {state[file.name]['image_id'] for file in files}
    if not keep_ids.issubset(tv_ids):
        log.warning('TV did not confirm all new photos: skipping deletions')
        return

    delete_candidates = sorted(tv_ids - keep_ids)
    RUN_STATS['tv_delete_candidates'] = len(delete_candidates)
    publish_progress('tv_check', 'Checked TV gallery')
    log.info('Planned TV deletions (%d): %s', len(delete_candidates), delete_candidates)

    for image_id in delete_candidates:
        try:
            result = art.delete(image_id)
            if result is not False:
                RUN_STATS['tv_deleted'] += 1
                publish_progress('tv_delete', f"Sent TV delete command: {RUN_STATS['tv_deleted']}")
            log.info('Delete command %s, response: %r', image_id, result)
        except Exception:
            log.exception('Failed to delete %s', image_id)
            raise

    remaining = list_tv_user_ids(art)
    atomic_json(STATUS_FILE.parent / 'tv-gallery.json', {
        'tv': TV_IP,
        'ids': sorted(remaining),
        'checked_at': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
    })

    for name in list(state):
        entry = state[name]
        if name not in local_names and isinstance(entry, dict):
            old_id = entry.get('image_id')
            if not isinstance(old_id, str) or old_id not in remaining:
                del state[name]
    save_state(state)
    log.info('Remaining user photos on TV: %d', len(remaining))


def main() -> None:
    parser = argparse.ArgumentParser(description='FrameSync CLI')
    group = parser.add_mutually_exclusive_group()
    group.add_argument('--immich-only', action='store_true')
    group.add_argument('--tv-only', action='store_true')
    args = parser.parse_args()

    started = time.time()
    started_at = time.strftime('%Y-%m-%dT%H:%M:%S%z')
    result = 'success'
    error = None
    message = 'Synchronization completed successfully'

    initial = read_json_dict(STATUS_FILE)
    for key in BASE_TOTALS:
        try:
            BASE_TOTALS[key] = max(0, int(initial.get('total_' + key, 0)))
        except (TypeError, ValueError):
            BASE_TOTALS[key] = 0

    initial.update({
        'running': True,
        'last_result': 'running',
        'phase': 'starting',
        'started_at': started_at,
        'last_run': started_at,
        'message': 'Synchronization in progress',
        **RUN_STATS,
    })
    atomic_json(STATUS_FILE, initial)

    try:
        if not args.tv_only:
            sync_immich(IMMICH_CFG, read_json_dict, atomic_json, publish_progress, RUN_STATS)

        if not args.immich_only:
            try:
                sync_tv(allow_delete=not args.tv_only)
            except Exception as exc:
                result = 'partial_failure'
                error = str(exc)
                message = f'Immich finished; TV synchronization failed: {exc}'
                log.exception('TV synchronization failed')

        if args.immich_only:
            message = 'Immich favorites synchronization complete'
    except Exception as exc:
        result = 'error'
        error = str(exc)
        message = f'Synchronization failed: {exc}'
        log.exception('Synchronization failed')
        raise
    finally:
        finished = time.time()
        final_status = read_json_dict(STATUS_FILE)
        final_status.update({
            'running': False,
            'last_result': result,
            'phase': 'finished',
            'started_at': started_at,
            'last_run': started_at,
            'finished_at': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
            'duration_seconds': round(finished - started, 1),
            'message': message,
            'error': error,
            **RUN_STATS,
            **{
                f'total_{k}': BASE_TOTALS[k] + RUN_STATS[k]
                for k in RUN_STATS if k != 'tv_delete_candidates'
            },
        })
        atomic_json(STATUS_FILE, final_status)

    if result != 'success':
        raise RuntimeError(message)


if __name__ == '__main__':
    main()
