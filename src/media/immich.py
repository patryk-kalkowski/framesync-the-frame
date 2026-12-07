"""Immich favorites synchronization client."""

from dataclasses import dataclass
import json
import logging
import os
from pathlib import Path
import re
import tempfile
import urllib.parse
import urllib.request

log = logging.getLogger('frame-sync')

IMMICH_MANAGED_RE = re.compile(r'immich_[0-9a-fA-F-]{36}\.(?:jpg|png)')


@dataclass(frozen=True)
class ImmichConfig:
    enabled: bool
    api_url: str
    key_file: Path
    dest_dir: Path
    state_file: Path
    page_size: int
    require_mount: bool
    delete_removed: bool


def _immich_request(cfg: ImmichConfig, path: str, payload: dict | None = None) -> urllib.request.Request:
    key = cfg.key_file.read_text(encoding='utf-8').strip()
    if not key:
        raise RuntimeError('Immich API key is empty')
    headers = {'x-api-key': key}
    data = None
    if payload is not None:
        headers['Content-Type'] = 'application/json'
        data = json.dumps(payload).encode('utf-8')
    return urllib.request.Request(
        cfg.api_url + path,
        data=data,
        headers=headers,
        method='POST' if payload is not None else 'GET',
    )


def _fetch_favorites(cfg: ImmichConfig) -> dict:
    if cfg.page_size < 1:
        raise ValueError('IMMICH.page_size must be positive')
    result = {}
    page = 1
    expected_total = None

    while True:
        req = _immich_request(cfg, '/api/search/metadata', {
            'isFavorite': True,
            'type': 'IMAGE',
            'page': page,
            'size': cfg.page_size,
        })
        with urllib.request.urlopen(req, timeout=60) as response:
            data = json.load(response)

        assets = data['assets']
        items = assets['items']
        if not isinstance(items, list):
            raise RuntimeError('Invalid Immich response: assets.items')

        total = int(assets['total'])
        if expected_total is None:
            expected_total = total
        elif total != expected_total:
            raise RuntimeError('Favorites count changed during pagination; please retry')

        for item in items:
            if item.get('isFavorite') is True and item.get('type') == 'IMAGE':
                result[item['id']] = item
            else:
                raise RuntimeError('Immich returned a photo not matching the favorites filter')

        if len(result) >= expected_total:
            if len(result) != expected_total:
                raise RuntimeError('Inconsistent favorites count')
            return result

        if not items:
            raise RuntimeError('Incomplete favorites list from Immich')
        page += 1
        if page > 10000:
            raise RuntimeError('Exceeded Immich pagination limit')


def _immich_filename(item: dict) -> str | None:
    extension = {'image/jpeg': '.jpg', 'image/png': '.png'}.get(item.get('originalMimeType'))
    if not extension:
        log.warning('Immich: skipping format %s: %s', item.get('originalMimeType'), item.get('originalFileName'))
        return None
    asset_id = str(item['id'])
    if not re.fullmatch(r'[0-9a-fA-F-]{36}', asset_id):
        raise RuntimeError(f'Invalid Immich asset ID: {asset_id!r}')
    return f'immich_{asset_id}{extension}'


def _download_asset(cfg: ImmichConfig, asset_id: str, target: Path) -> None:
    req = _immich_request(cfg, f'/api/assets/{urllib.parse.quote(asset_id, safe="")}/original')
    fd, temp = tempfile.mkstemp(prefix='.immich-', dir=cfg.dest_dir)
    try:
        with os.fdopen(fd, 'wb') as stream:
            with urllib.request.urlopen(req, timeout=120) as response:
                while chunk := response.read(1024 * 1024):
                    stream.write(chunk)
            stream.flush()
            os.fsync(stream.fileno())

        if os.path.getsize(temp) == 0:
            raise RuntimeError('Downloaded empty file from Immich')
        os.chmod(temp, 0o644)
        if target.exists() or target.is_symlink():
            raise RuntimeError(f'Filename conflict: {target}')
        os.replace(temp, target)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def sync_immich(cfg: ImmichConfig, read_json_dict, atomic_json, publish_progress, run_stats: dict) -> None:
    if not cfg.enabled:
        log.info('Immich: sync disabled in config.conf')
        return
    if cfg.require_mount and not cfg.dest_dir.is_mount():
        raise RuntimeError(f'Immich destination is not mounted: {cfg.dest_dir}')
    if not cfg.dest_dir.is_dir():
        raise RuntimeError(f'Missing Immich destination directory: {cfg.dest_dir}')
    if not cfg.key_file.is_file():
        raise RuntimeError(f'Missing Immich API key file: {cfg.key_file}')

    old = read_json_dict(cfg.state_file)
    for asset_id, name in old.items():
        if not isinstance(name, str) or not IMMICH_MANAGED_RE.fullmatch(name):
            raise RuntimeError(f'Invalid Immich state entry: {asset_id!r}')

    publish_progress('immich', 'Checking Immich favorites...')
    current = _fetch_favorites(cfg)
    desired = {}
    added = 0
    removed = 0
    log.info('Immich: favorite photos: %d', len(current))

    for asset_id, item in current.items():
        name = _immich_filename(item)
        if name is None:
            continue
        desired[asset_id] = name
        target = cfg.dest_dir / name
        if target.exists() or target.is_symlink():
            if old.get(asset_id) != name or not target.is_file() or target.is_symlink():
                raise RuntimeError(f'Immich: file conflict at {target}')
            continue

        log.info('Immich: downloading %s', item.get('originalFileName'))
        _download_asset(cfg, asset_id, target)
        added += 1
        run_stats['immich_downloaded'] += 1
        publish_progress('immich', f"Downloaded from Immich: {run_stats['immich_downloaded']}")
        old[asset_id] = name
        atomic_json(cfg.state_file, old)

    if not cfg.delete_removed:
        return

    for asset_id, name in list(old.items()):
        if desired.get(asset_id) == name:
            continue
        target = cfg.dest_dir / name
        if target.is_symlink():
            raise RuntimeError(f'Immich: refusing to remove symlink {target}')
        if target.is_file():
            target.unlink()
            removed += 1
            run_stats['immich_deleted'] += 1
            publish_progress('immich', f"Removed from Immich folder: {run_stats['immich_deleted']}")
        del old[asset_id]
        atomic_json(cfg.state_file, old)

    atomic_json(cfg.state_file, desired)
    log.info('Immich: done, favorites=%d, downloaded=%d, removed=%d', len(desired), added, removed)
