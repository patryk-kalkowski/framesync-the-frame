"""Dashboard helpers. No TV writes outside the existing sync engine."""

import configparser
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit
import urllib.request

from PIL import Image, ImageOps

SRC_DIR = Path(__file__).resolve().parent.parent
BASE = SRC_DIR.parent
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))
CONFIG = Path(os.environ.get('FRAME_SYNC_CONFIG', BASE / 'config.conf'))

# (section, key, label, type, min, max)
FIELDS = [
    ('TV', 'ip', 'TV address', 'text', None, None),
    ('TV', 'width', 'Width (px)', 'int', 640, 7680),
    ('TV', 'height', 'Height (px)', 'int', 480, 4320),
    ('TV', 'matte', 'Matte', 'text', None, None),
    ('TV', 'slideshow_minutes', 'Slideshow (minutes)', 'int', 3, 1440),
    ('SYNC', 'interval_minutes', 'Automatic sync (minutes; 0 = off)', 'int', 0, 1440),
    ('SYNC', 'max_uploads', 'Maximum uploads per run', 'int', 1, 1000),
    ('SYNC', 'verify_tv_photos', 'Verify TV collection', 'bool', None, None),
    ('IMAGE', 'jpeg_quality', 'JPEG quality', 'int', 1, 100),
    ('IMAGE', 'blur_radius', 'Background blur', 'float', 0, 200),
    ('IMAGE', 'portrait_blur_sides', 'Add blurred sides to vertical photos', 'bool', None, None),
    ('IMAGE', 'smart_crop', 'Smart crop', 'bool', None, None),
    ('IMAGE', 'smart_crop_faces', 'Detect faces', 'bool', None, None),
    ('IMAGE', 'smart_crop_center_bias', 'Center bias', 'float', 0, 1),
    ('IMMICH', 'enabled', 'Enable Immich favorites', 'bool', None, None),
    ('IMMICH', 'url', 'Immich URL', 'text', None, None),
    ('IMMICH', 'delete_removed', 'Remove downloaded unfavorited photos', 'bool', None, None),
]

DEFAULTS = {
    'IMAGE.portrait_blur_sides': 'true',
    'IMMICH.delete_removed': 'true',
}

IMMICH_RE = re.compile(r'^immich_([0-9a-fA-F-]{36})\.(?:jpg|jpeg|png)$')


def config() -> configparser.ConfigParser:
    cfg = configparser.ConfigParser(interpolation=None)
    if not cfg.read(CONFIG):
        raise ValueError('Missing config.conf')
    return cfg


def atomic(path: Path, content: str, mode: int | None = None) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.write(content)
        if mode is not None:
            os.chmod(tmp, mode)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def load_json(path: Path | str) -> dict:
    try:
        data = json.loads(Path(path).read_text(encoding='utf-8'))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def source_files(cfg: configparser.ConfigParser) -> dict[str, Path]:
    folder = Path(cfg.get('PATHS', 'image_folder'))
    return {
        p.name: p
        for p in folder.iterdir()
        if p.is_file() and not p.is_symlink() and p.suffix.lower() in ('.jpg', '.jpeg', '.png')
    }


def settings() -> dict:
    cfg = config()
    fields = []
    for section, key, label, field_type, lo, hi in FIELDS:
        fallback = (
            str(int(os.environ.get('FRAME_SYNC_INTERVAL', '0')) // 60)
            if key == 'interval_minutes'
            else DEFAULTS.get(f'{section}.{key}', '')
        )
        val: str | bool = cfg.get(section, key, fallback=fallback)
        if field_type == 'bool':
            val = val.lower() in ('true', 'yes', '1', 'on')
        fields.append({
            'section': section,
            'key': key,
            'label': label,
            'type': field_type,
            'min': lo,
            'max': hi,
            'value': val,
        })
    return {
        'fields': fields,
        'immich_key_set': Path(cfg.get('IMMICH', 'api_key_file')).is_file(),
    }


def save_settings(payload: dict) -> None:
    cfg = config()
    values = payload.get('values', {})
    allowed = {f'{s}.{k}': (s, k, t, lo, hi) for s, k, _, t, lo, hi in FIELDS}
    if not isinstance(values, dict) or set(values) - set(allowed):
        raise ValueError('Unknown setting')

    for name, val in values.items():
        section, key, field_type, lo, hi = allowed[name]
        if field_type == 'bool':
            if type(val) is not bool:
                raise ValueError(name)
            val = str(val).lower()
        elif field_type in ('int', 'float'):
            if isinstance(val, bool):
                raise ValueError(name)
            num = int(str(val)) if field_type == 'int' else float(val)
            if not lo <= num <= hi:
                raise ValueError(f'{name} out of range')
            val = str(num)
        elif not isinstance(val, str) or len(val) > 500 or any(c in val for c in ('\n', '\r', '\x00', '%')):
            raise ValueError(name)
        cfg.set(section, key, val)

    if cfg.getboolean('IMMICH', 'enabled'):
        url = urlsplit(cfg.get('IMMICH', 'url'))
        if url.scheme not in ('http', 'https') or not url.hostname or url.username or url.password:
            raise ValueError('Valid Immich HTTP(S) URL required')

    if not cfg.get('TV', 'ip').strip():
        raise ValueError('TV address required')

    key = payload.get('immich_key', '')
    if key:
        if not isinstance(key, str) or len(key) > 1024 or any(c in key for c in '\r\n\x00'):
            raise ValueError('Invalid key')
        atomic(Path(cfg.get('IMMICH', 'api_key_file')), key, mode=0o600)

    buf = io.StringIO()
    cfg.write(buf)
    atomic(CONFIG, buf.getvalue())


def interval() -> int:
    fallback = int(os.environ.get('FRAME_SYNC_INTERVAL', '0')) // 60
    return config().getint('SYNC', 'interval_minutes', fallback=fallback) * 60


def gallery() -> dict:
    cfg = config()
    state = load_json(cfg.get('PATHS', 'state_file'))
    files = source_files(cfg)
    snapshot = load_json(CONFIG.parent / 'tv-gallery.json')
    immich_state = load_json(cfg.get('IMMICH', 'state_file', fallback=str(BASE / 'favorites-state.json')))
    immich_files = {v for v in immich_state.values() if isinstance(v, str)}

    if snapshot.get('tv') != cfg.get('TV', 'ip'):
        snapshot = {}

    ids = set(snapshot.get('ids', []))
    items = []
    all_names = sorted(set(files) | {n for n in state if not n.startswith('__retired__')})

    for name in all_names:
        entry = state.get(name, {})
        entry = entry if isinstance(entry, dict) else {}
        image_id = entry.get('image_id')
        path = files.get(name)
        unchanged = False
        st = None
        if path:
            st = path.stat()
            unchanged = entry.get('signature') == f'{st.st_size}:{st.st_mtime_ns}'

        is_immich = bool(IMMICH_RE.match(name) or name in immich_files)
        if not image_id:
            status = 'Pending'
        elif path and not unchanged:
            status = 'Changed locally'
        elif image_id in ids:
            status = 'On TV at last check'
        elif not snapshot:
            status = 'Previously uploaded'
        else:
            status = 'Not on TV at last check'

        items.append({
            'name': name,
            'id': image_id,
            'thumbnail': bool(path),
            'source': 'immich' if is_immich else 'local',
            'status': status,
            'uploaded_at': entry.get('uploaded_at'),
            'size_bytes': st.st_size if st else None,
            'mtime': int(st.st_mtime) if st else None,
        })

    tracked = {v.get('image_id') for v in state.values() if isinstance(v, dict)}
    known_ids = {i['id'] for i in items}
    for image_id in sorted(ids - known_ids):
        items.append({
            'name': image_id,
            'id': image_id,
            'thumbnail': False,
            'source': 'tv_only',
            'status': 'Tracked older upload' if image_id in tracked else 'Other TV photo',
            'uploaded_at': None,
            'size_bytes': None,
            'mtime': None,
        })

    return {
        'items': items,
        'checked_at': snapshot.get('checked_at'),
        'tv_count': len(ids) if snapshot else None,
        'current_id': snapshot.get('current_id'),
    }


def upload_photo(name: str, raw_bytes: bytes) -> dict:
    cfg = config()
    folder = Path(cfg.get('PATHS', 'image_folder'))
    folder.mkdir(parents=True, exist_ok=True)
    base = Path(name).name
    if not base or base in ('.', '..') or any(c in base for c in ('/', '\\', '\x00')):
        raise ValueError('Invalid filename')

    stem = Path(base).stem
    ext = Path(base).suffix.lower()
    if ext not in ('.jpg', '.jpeg', '.png'):
        raise ValueError('Only JPEG and PNG files are supported')
    if not raw_bytes or len(raw_bytes) > 30 * 1024 * 1024:
        raise ValueError('File empty or exceeds 30 MB limit')

    with Image.open(io.BytesIO(raw_bytes)) as im:
        im.verify()

    target = folder / (stem + ext)
    idx = 1
    while target.exists():
        target = folder / f'{stem}_{idx}{ext}'
        idx += 1

    fd, tmp = tempfile.mkstemp(dir=folder)
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(raw_bytes)
        os.replace(tmp, target)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)

    return {'uploaded': target.name, 'gallery': gallery()}


def delete_photo(name: str) -> dict:
    cfg = config()
    path = source_files(cfg).get(name)
    if not path:
        raise FileNotFoundError(name)

    immich_state_path = Path(cfg.get('IMMICH', 'state_file', fallback=str(BASE / 'favorites-state.json')))
    immich_state = load_json(immich_state_path)
    asset_id = next((aid for aid, fn in immich_state.items() if fn == name), None)
    if not asset_id:
        match = IMMICH_RE.match(name)
        if match:
            asset_id = match.group(1)

    if asset_id:
        url = cfg.get('IMMICH', 'url', fallback='').rstrip('/')
        key_file = Path(cfg.get('IMMICH', 'api_key_file', fallback='/data/immich.key'))
        if not url or not key_file.is_file():
            raise ValueError('Immich URL or API key not configured; cannot unfavorite')
        api_key = key_file.read_text(encoding='utf-8').strip()
        req = urllib.request.Request(
            f'{url}/api/assets',
            data=json.dumps({'ids': [asset_id], 'isFavorite': False}).encode('utf-8'),
            headers={'Content-Type': 'application/json', 'x-api-key': api_key},
            method='PUT',
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            if resp.status >= 400:
                raise RuntimeError(f'Immich returned {resp.status}')
        immich_state.pop(asset_id, None)
        if immich_state_path.parent.exists():
            atomic(immich_state_path, json.dumps(immich_state, indent=2))

    path.unlink(missing_ok=True)
    return {'deleted': name, 'unfavorited': bool(asset_id), 'gallery': gallery()}


def refresh_tv() -> dict:
    config()
    result = subprocess.run(
        [sys.executable, str(SRC_DIR / 'tv' / 'tv_inventory.py')],
        capture_output=True,
        text=True,
        timeout=45,
        check=True,
    )
    snapshot = json.loads(result.stdout)
    atomic(CONFIG.parent / 'tv-gallery.json', json.dumps(snapshot))
    return gallery()


def clear_tv() -> dict:
    cfg = config()
    from sync.frame_sync import SamsungTVWS, list_tv_user_ids

    if SamsungTVWS is None:
        raise RuntimeError('Missing samsungtvws library')

    tv = SamsungTVWS(cfg.get('TV', 'ip'))
    deleted = 0
    try:
        art = tv.art()
        for image_id in sorted(list_tv_user_ids(art)):
            if art.delete(image_id) is not False:
                deleted += 1
        remaining = sorted(list_tv_user_ids(art))
    finally:
        if hasattr(tv, 'close'):
            tv.close()

    snapshot = {
        'tv': cfg.get('TV', 'ip'),
        'ids': remaining,
        'current_id': None,
        'checked_at': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
    }
    atomic(CONFIG.parent / 'tv-gallery.json', json.dumps(snapshot))
    state_path = Path(cfg.get('PATHS', 'state_file'))
    if state_path.is_file():
        atomic(state_path, json.dumps({}))

    return {'deleted': deleted, 'remaining': len(remaining), 'gallery': gallery()}


def thumbnail(name: str, size: str = 'thumb') -> bytes:
    path = source_files(config()).get(name)
    if not path:
        raise FileNotFoundError(name)
    dim = 1600 if size == 'preview' else 480
    quality = 88 if size == 'preview' else 82
    with Image.open(path) as im:
        im.draft('RGB', (dim, dim))
        im = ImageOps.exif_transpose(im)
        im.thumbnail((dim, dim), Image.Resampling.LANCZOS)
        out = io.BytesIO()
        im.convert('RGB').save(out, 'JPEG', quality=quality)
        return out.getvalue()


def test_tv(payload: dict | None = None) -> dict:
    cfg = config()
    ip = str((payload or {}).get('ip') or cfg.get('TV', 'ip', fallback='')).strip()
    if not ip:
        raise ValueError('TV address required')
    from sync.frame_sync import SamsungTVWS

    if SamsungTVWS is None:
        raise RuntimeError('Missing samsungtvws library')
    tv = SamsungTVWS(ip)
    art = tv.art()
    return {'ok': True, 'ip': ip, 'artmode': str(art.get_artmode())}


def test_immich(payload: dict | None = None) -> dict:
    cfg = config()
    payload = payload if isinstance(payload, dict) else {}
    url = (payload.get('url') or cfg.get('IMMICH', 'url', fallback='')).strip().rstrip('/')
    parsed = urlsplit(url)
    if parsed.scheme not in ('http', 'https') or not url or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError('Valid Immich HTTP(S) URL required')

    key = (payload.get('immich_key') or '').strip()
    if not key:
        key_file = Path(cfg.get('IMMICH', 'api_key_file', fallback='/data/immich.key'))
        if not key_file.is_file():
            raise ValueError('No Immich API key configured')
        key = key_file.read_text(encoding='utf-8').strip()
    if not key:
        raise ValueError('Immich API key is empty')

    headers = {'x-api-key': key, 'Accept': 'application/json'}
    req = urllib.request.Request(f'{url}/api/users/me', headers=headers, method='GET')
    with urllib.request.urlopen(req, timeout=10) as resp:
        user = json.loads(resp.read().decode('utf-8'))

    fav_count = None
    try:
        sreq = urllib.request.Request(
            f'{url}/api/search/metadata',
            data=json.dumps({'isFavorite': True, 'size': 1, 'page': 1}).encode('utf-8'),
            headers={**headers, 'Content-Type': 'application/json'},
            method='POST',
        )
        with urllib.request.urlopen(sreq, timeout=10) as sresp:
            sdata = json.loads(sresp.read().decode('utf-8'))
            fav_count = sdata.get('assets', {}).get('total')
    except Exception:
        pass

    return {
        'ok': True,
        'user': user.get('name') or user.get('email') or 'Immich user',
        'favorites_count': fav_count,
    }
