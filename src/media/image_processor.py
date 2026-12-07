"""Image metadata and processing helpers for FrameSync."""

from dataclasses import dataclass
from io import BytesIO
import logging
from pathlib import Path
from PIL import Image, ImageFilter, ImageOps

try:
    import cv2
except ImportError:
    cv2 = None

try:
    import numpy as np
except ImportError:
    np = None

log = logging.getLogger('frame-sync')


@dataclass(frozen=True)
class ImageSettings:
    width: int
    height: int
    jpeg_quality: int
    blur_radius: float
    smart_crop: bool
    smart_crop_faces: bool
    center_bias: float
    portrait_blur_sides: bool


def get_photo_date(path: Path) -> str | None:
    """Return EXIF capture/creation date string (YYYY:MM:DD HH:MM:SS) if present."""
    try:
        with Image.open(path) as img:
            exif = img.getexif()
            if exif:
                for tag in (36867, 36868, 306):
                    val = exif.get(tag)
                    if isinstance(val, str) and val.strip():
                        return val.strip()
    except Exception:
        pass
    return None


def detect_faces(gray, enabled: bool):
    if not enabled or cv2 is None:
        return []
    classifier = cv2.CascadeClassifier(cv2.data.haarcascades + 'haarcascade_frontalface_default.xml')
    if classifier.empty():
        log.warning('Face cascade classifier not found')
        return []
    return classifier.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=5, minSize=(24, 24))


def smart_crop_image(img: Image.Image, settings: ImageSettings) -> Image.Image:
    if not settings.smart_crop or cv2 is None or np is None:
        if settings.smart_crop and (cv2 is None or np is None):
            log.warning('OpenCV/NumPy not available — using center crop')
        return ImageOps.fit(img, (settings.width, settings.height), method=Image.Resampling.LANCZOS)

    w, h = img.size
    target_ratio = settings.width / settings.height
    preview = img.copy()
    preview.thumbnail((640, 640), Image.Resampling.LANCZOS)
    gray = cv2.cvtColor(np.asarray(preview), cv2.COLOR_RGB2GRAY)
    ph, pw = gray.shape

    vertical = pw / ph < target_ratio
    crop_len = min(ph, round(pw / target_ratio)) if vertical else min(pw, round(ph * target_ratio))
    axis_len = ph if vertical else pw
    max_offset = axis_len - crop_len
    if max_offset <= 0:
        return img.resize((settings.width, settings.height), Image.Resampling.LANCZOS)

    arr = gray.astype(np.float32) / 255.0
    dx = cv2.Sobel(arr, cv2.CV_32F, 1, 0, ksize=3)
    dy = cv2.Sobel(arr, cv2.CV_32F, 0, 1, ksize=3)
    detail = cv2.GaussianBlur(cv2.magnitude(dx, dy), (0, 0), 3)
    score_axis = detail.mean(axis=1 if vertical else 0)
    cap = np.percentile(score_axis, 90)
    if cap > 0:
        score_axis = np.minimum(score_axis, cap)

    faces = detect_faces(gray, settings.smart_crop_faces)
    log.info('Smart Crop: detected %d face(s)', len(faces))

    detail_scale = max(float(score_axis.mean()), 0.001)
    best_offset, best_score = max_offset // 2, float('-inf')

    for offset in range(max_offset + 1):
        end = offset + crop_len
        face_score = 0.0
        for x, y, fw, fh in faces:
            fstart = int(y if vertical else x)
            flen = int(fh if vertical else fw)
            margin = round(flen * 0.2)
            fstart = max(0, fstart - margin)
            fend = min(axis_len, fstart + flen + 2 * margin)
            overlap = max(0, min(end, fend) - max(offset, fstart))
            face_score += overlap / max(1, fend - fstart)

        centrality = abs(offset - max_offset / 2) / max(1, max_offset / 2)
        value = (
            100 * face_score
            + float(score_axis[offset:end].mean()) / detail_scale
            - settings.center_bias * centrality
        )
        if value > best_score:
            best_offset, best_score = offset, value

    ratio = best_offset / max_offset
    if vertical:
        crop_h = min(h, max(1, round(w / target_ratio)))
        top = round((h - crop_h) * ratio)
        box = (0, top, w, top + crop_h)
    else:
        crop_w = min(w, max(1, round(h * target_ratio)))
        left = round((w - crop_w) * ratio)
        box = (left, 0, left + crop_w, h)

    log.info('Smart Crop: offset %.1f%%', ratio * 100)
    return img.crop(box).resize((settings.width, settings.height), Image.Resampling.LANCZOS)


def format_image(file: Path, settings: ImageSettings) -> bytes:
    with Image.open(file) as source:
        img = ImageOps.exif_transpose(source).convert('RGB')

    w, h = img.size
    if w <= h:
        ratio = min(settings.width / w, settings.height / h)
        nw, nh = max(1, round(w * ratio)), max(1, round(h * ratio))
        foreground = img.resize((nw, nh), Image.Resampling.LANCZOS)
        if settings.portrait_blur_sides:
            log.info('Portrait photo: blurred background')
            background = ImageOps.fit(
                img, (settings.width, settings.height), method=Image.Resampling.LANCZOS
            ).filter(ImageFilter.GaussianBlur(radius=settings.blur_radius))
        else:
            log.info('Portrait photo: black bars')
            background = Image.new('RGB', (settings.width, settings.height), (0, 0, 0))
        background.paste(foreground, ((settings.width - nw) // 2, (settings.height - nh) // 2))
        result = background
    else:
        log.info('Landscape photo: Smart Crop')
        result = smart_crop_image(img, settings)

    output = BytesIO()
    result.save(output, 'JPEG', quality=settings.jpeg_quality, optimize=True)
    return output.getvalue()
