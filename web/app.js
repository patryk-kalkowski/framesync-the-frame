'use strict';

const $ = (id) => document.getElementById(id);

const SYNCED_STATUSES = new Set(['On TV at last check', 'Previously uploaded']);
const PENDING_STATUSES = new Set(['Pending', 'Changed locally', 'Not on TV at last check']);
const TV_ONLY_STATUSES = new Set(['Other TV photo', 'Tracked older upload']);

const SECTION_META = {
  TV: { title: 'Television', order: 1 },
  IMMICH: { title: 'Immich integration', order: 2 },
  SYNC: { title: 'Synchronization', order: 3 },
  IMAGE: { title: 'Image processing', order: 4 },
};

const HIDDEN_SETTING_FIELDS = new Set(['TV.width', 'TV.height']);

const SLIDESHOW_OPTIONS = [
  { value: '3', label: '3 minutes' },
  { value: '15', label: '15 minutes' },
  { value: '60', label: '1 hour (60 min)' },
  { value: '720', label: '12 hours (720 min)' },
  { value: '1440', label: '24 hours (1440 min)' },
];

const MATTE_PRESETS = [
  { value: 'none', label: 'None (full screen)' },
  { value: 'modernthin_polar', label: 'Modern Thin · Polar' },
  { value: 'modern_polar', label: 'Modern · Polar' },
  { value: 'modern_warm', label: 'Modern · Warm' },
  { value: 'modern_antique', label: 'Modern · Antique' },
  { value: 'modern_neutral', label: 'Modern · Neutral' },
  { value: 'modern_sage', label: 'Modern · Sage' },
  { value: 'modern_apricot', label: 'Modern · Apricot' },
  { value: 'modern_terracotta', label: 'Modern · Terracotta' },
  { value: 'modern_navy', label: 'Modern · Navy' },
  { value: 'modern_black', label: 'Modern · Black' },
  { value: 'shadowbox_polar', label: 'Shadowbox · Polar' },
  { value: 'shadowbox_warm', label: 'Shadowbox · Warm' },
  { value: 'shadowbox_antique', label: 'Shadowbox · Antique' },
  { value: 'shadowbox_black', label: 'Shadowbox · Black' },
  { value: 'flexible_polar', label: 'Flexible · Polar' },
  { value: 'flexible_warm', label: 'Flexible · Warm' },
  { value: 'flexible_black', label: 'Flexible · Black' },
];

const FIELD_HINTS = {
  'TV.ip': 'Local IP address on your LAN.',
  'TV.matte': 'Art Mode border style. Changing matte re-uploads photos on the next sync.',
  'SYNC.interval_minutes': 'Set to 0 to disable automatic background sync.',
  'SYNC.verify_tv_photos': 'Query TV artwork IDs before deciding what needs uploading.',
  'IMAGE.blur_radius': 'Gaussian blur strength behind portrait images.',
  'IMAGE.portrait_blur_sides': 'Add blurred sidebars to vertical photos instead of default black areas.',
  'IMAGE.face_zoom': 'Zoom closer around detected faces (requires Smart Crop and Detect Faces).',
  'IMAGE.face_zoom_threshold': 'Minimum face height ratio (0.02–0.50) needed to trigger face zoom.',
  'IMAGE.smart_crop_center_bias': '0.0 keeps detected subjects centered; 1.0 prefers image center.',
  'IMMICH.delete_removed': 'Delete previously downloaded files when unfavorited in Immich.',
};

const state = {
  activeTab: 'overview',
  status: null,
  gallery: null,
  settings: null,
  logs: null,
  polling: false,
  galleryFilter: 'all',
  gallerySearch: '',
  galleryDensity: 'comfortable',
  logLevelFilter: 'all',
  logSearch: '',
  thumbUrls: new Map(),
  previewUrl: null,
  lightboxItems: [],
  lightboxIndex: -1,
  settingsDirty: false,
  theme: 'auto',
};

function applyTheme(choice) {
  const valid = choice === 'light' || choice === 'dark' ? choice : 'auto';
  state.theme = valid;
  if (valid === 'auto') {
    document.documentElement.removeAttribute('data-theme');
  } else {
    document.documentElement.setAttribute('data-theme', valid);
  }
  try {
    localStorage.setItem('framesync_theme', valid);
  } catch {
    // Ignore storage errors in restricted environments.
  }
  for (const btn of document.querySelectorAll('[data-theme-choice]')) {
    btn.classList.toggle('active', btn.dataset.themeChoice === valid);
  }
}

try {
  applyTheme(localStorage.getItem('framesync_theme') || 'auto');
} catch {
  applyTheme('auto');
}

for (const btn of document.querySelectorAll('[data-theme-choice]')) {
  btn.addEventListener('click', () => applyTheme(btn.dataset.themeChoice));
}

$('mobileThemeBtn').addEventListener('click', cycleTheme);
$('railThemeCycle').addEventListener('click', cycleTheme);

function cycleTheme() {
  const order = ['auto', 'light', 'dark'];
  const next = order[(order.indexOf(state.theme) + 1) % order.length];
  applyTheme(next);
  notice(`Theme: ${next}`);
}

async function api(path, body) {
  const init = {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
  const res = await fetch(path, init);
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || String(res.status));
  }
  return data;
}

function notice(message, isError = false) {
  const box = $('notice');
  $('noticeText').textContent = message;
  box.classList.toggle('error', Boolean(isError));
  box.hidden = false;
}

function clearNotice() {
  $('notice').hidden = true;
}

$('noticeClose').addEventListener('click', clearNotice);

function formatDate(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatShortTime(value) {
  if (!value) return '—';
  const normalized = String(value).replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}),(\d+)/, '$1T$2.$3');
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatBytes(bytes) {
  if (bytes == null) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getFieldValue(section, key) {
  const f = state.settings?.fields?.find((item) => item.section === section && item.key === key);
  return f ? f.value : undefined;
}

async function fetchAuthImage(name, size = 'thumb') {
  const key = `${size}:${name}`;
  if (size === 'thumb' && state.thumbUrls.has(key)) {
    return state.thumbUrls.get(key);
  }
  const url = `/thumbnail?name=${encodeURIComponent(name)}${size === 'preview' ? '&size=preview' : ''}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error('Preview unavailable');
  }
  const blob = await res.blob();
  const objUrl = URL.createObjectURL(blob);
  if (size === 'thumb') {
    state.thumbUrls.set(key, objUrl);
  }
  return objUrl;
}

function createPlaceholderIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '24');
  svg.setAttribute('height', '24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  const rect = document.createElementNS(ns, 'rect');
  rect.setAttribute('x', '3');
  rect.setAttribute('y', '4');
  rect.setAttribute('width', '18');
  rect.setAttribute('height', '16');
  rect.setAttribute('rx', '2');
  const circ = document.createElementNS(ns, 'circle');
  circ.setAttribute('cx', '8.5');
  circ.setAttribute('cy', '9.5');
  circ.setAttribute('r', '1.5');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'm21 15-4.5-4.5a1.5 1.5 0 0 0-2.1 0L7 18');
  svg.append(rect, circ, path);
  return svg;
}

function shortStatusLabel(item) {
  switch (item.status) {
    case 'On TV at last check':
      return 'On TV';
    case 'Previously uploaded':
      return 'Uploaded';
    case 'Pending':
      return 'Pending';
    case 'Changed locally':
      return 'Changed';
    case 'Not on TV at last check':
      return 'Missing on TV';
    default:
      return item.status;
  }
}

function buildPhotoTile(item, currentId, siblingList, indexInList, showCaption = true) {
  const isPending = PENDING_STATUSES.has(item.status);
  const isDisplaying = Boolean(item.id && currentId && item.id === currentId);

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'photo-tile' + (isPending ? ' is-pending' : '');
  btn.title = `${item.name} (${item.status})`;

  const frame = document.createElement('div');
  frame.className = 'photo-frame';

  const cachedUrl = state.thumbUrls.get(`thumb:${item.name}`);
  if (cachedUrl) {
    const img = document.createElement('img');
    img.src = cachedUrl;
    img.alt = item.name;
    frame.append(img);
  } else {
    const holder = document.createElement('div');
    holder.className = 'photo-placeholder';
    holder.dataset.thumbName = item.name;
    holder.append(createPlaceholderIcon());
    frame.append(holder);
  }

  if (isDisplaying) {
    const disp = document.createElement('span');
    disp.className = 'photo-badge displaying';
    disp.textContent = 'Displaying';
    frame.append(disp);
  }

  if (isPending) {
    const badge = document.createElement('span');
    badge.className = 'photo-badge pending';
    badge.textContent = shortStatusLabel(item);
    frame.append(badge);
  }

  btn.append(frame);

  if (showCaption) {
    const caption = document.createElement('div');
    caption.className = 'photo-caption';
    const nameEl = document.createElement('span');
    nameEl.className = 'photo-name';
    nameEl.textContent = item.name;
    const stateEl = document.createElement('span');
    stateEl.className = 'photo-state-text';
    stateEl.textContent = shortStatusLabel(item);
    caption.append(nameEl, stateEl);
    btn.append(caption);
  }

  btn.addEventListener('click', () => openLightbox(siblingList, indexInList));

  const wrap = document.createElement('div');
  wrap.className = 'photo-tile-wrap';
  wrap.append(btn);

  if (item.thumbnail) {
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'photo-delete-btn';
    del.title = item.source === 'immich' ? 'Unfavorite in Immich & remove' : 'Delete photo';
    del.setAttribute('aria-label', del.title);
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '15');
    svg.setAttribute('height', '15');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.append(
      svgEl('polyline', { points: '3 6 5 6 21 6' }),
      svgEl('path', { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' })
    );
    del.append(svg);
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      deletePhotoItem(item);
    });
    wrap.append(del);
  }
  return wrap;
}

function observeThumbnails(container) {
  const placeholders = container.querySelectorAll('[data-thumb-name]');
  if (!placeholders.length) return;

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const el = entry.target;
        observer.unobserve(el);
        const name = el.dataset.thumbName;
        if (!name) continue;
        fetchAuthImage(name, 'thumb')
          .then((url) => {
            if (!el.isConnected) return;
            const img = document.createElement('img');
            img.src = url;
            img.alt = name;
            el.replaceWith(img);
          })
          .catch(() => { });
      }
    },
    { rootMargin: '180px' }
  );

  for (const el of placeholders) {
    observer.observe(el);
  }
}

/* Status & Overview */
function renderStatus() {
  const s = state.status;
  if (!s) return;

  const running = Boolean(s.running);
  const immichEnabled = Boolean(getFieldValue('IMMICH', 'enabled'));
  const tvIp = getFieldValue('TV', 'ip');
  const immichUrl = getFieldValue('IMMICH', 'url');
  const intervalMin = getFieldValue('SYNC', 'interval_minutes');
  const slideMin = getFieldValue('TV', 'slideshow_minutes');

  $('railTvIp').textContent = tvIp ? `TV: ${tvIp}` : 'TV: —';
  const immichEl = $('railImmichUrl');
  if (immichEnabled && immichUrl) {
    immichEl.textContent = `Immich: ${String(immichUrl).replace(/^https?:\/\//, '')}`;
    immichEl.title = immichUrl;
  } else {
    immichEl.textContent = immichEnabled ? 'Immich: —' : 'Immich: off';
    immichEl.title = '';
  }

  // Mode flags in header
  const flags = $('modeIndicators');
  flags.replaceChildren();

  // Headline & dot
  const dot = $('statusDot');
  dot.className = 'status-dot';
  let headline = 'Ready';
  if (running) {
    dot.classList.add('running');
    headline = 'Synchronizing…';
  } else if (s.last_result === 'success') {
    dot.classList.add('success');
    headline = 'Synchronized';
  } else if (s.last_result === 'partial_failure') {
    dot.classList.add('warn');
    headline = 'Completed with warnings';
  } else if (s.last_result === 'error') {
    dot.classList.add('error');
    headline = 'Synchronization failed';
  } else {
    headline = 'Not synchronized yet';
  }
  $('resultHeadline').textContent = headline;

  const phaseEl = $('phaseLabel');
  if (running && s.phase) {
    const phaseMap = {
      starting: 'Initializing',
      immich: 'Immich',
      tv_check: 'Checking TV',
      tv_upload: 'Uploading to TV',
      tv_delete: 'Updating TV',
      slideshow: 'Starting slideshow',
    };
    phaseEl.textContent = phaseMap[s.phase] || s.phase;
    phaseEl.hidden = false;
  } else {
    phaseEl.hidden = true;
  }

  const rawMsg = String(s.message || 'No status message');
  $('statusMessage').textContent =
    rawMsg.length > 260 && rawMsg.includes('Traceback')
      ? rawMsg.split('RuntimeError:').pop().trim() || rawMsg.slice(0, 240) + '…'
      : rawMsg;
  const errEl = $('statusError');
  if (s.error && !running && s.error !== s.message) {
    const lines = String(s.error).trim().split('\n');
    const shortErr = lines.length > 4 ? lines.slice(-3).join('\n') : String(s.error).trim();
    errEl.textContent = shortErr.length > 280 ? shortErr.slice(0, 280) + '… (see Logs for details)' : shortErr;
    errEl.hidden = false;
  } else {
    errEl.hidden = true;
  }

  $('lastSyncTime').textContent = formatDate(s.finished_at || s.last_run);
  $('lastDuration').textContent = s.duration_seconds != null ? `${s.duration_seconds}s` : '—';
  $('scheduleInfo').textContent =
    intervalMin !== undefined ? (Number(intervalMin) > 0 ? `Every ${intervalMin} min` : 'Manual only') : '—';
  $('slideshowInfo').textContent = slideMin !== undefined ? `${slideMin} min` : '—';

  $('display').disabled = running;
  $('fabSync').disabled = running;
  $('syncProgress').hidden = !running;
  $('appShell').classList.toggle('is-syncing', running);

  // Summary strip
  const uploaded = s.tv_uploaded ?? 0;
  const deleted = s.tv_deleted ?? 0;
  const candidates = s.tv_delete_candidates ?? 0;
  $('sumLastRun').textContent = `+${uploaded} / -${deleted}`;
  $('sumLastRunSub').textContent =
    candidates > 0 && deleted === 0
      ? `${candidates} deletion candidate(s) (dry-run)`
      : `Last run uploaded: ${uploaded}`;

  const immDl = s.immich_downloaded ?? 0;
  const immDel = s.immich_deleted ?? 0;
  if (immichEnabled) {
    $('sumImmich').textContent = 'Enabled';
    $('sumImmichSub').textContent = `Last run: +${immDl} / -${immDel}`;
  } else {
    $('sumImmich').textContent = 'Disabled';
    $('sumImmichSub').textContent = 'Local folder only';
  }
}

function renderOverviewCollection() {
  const g = state.gallery;
  const container = $('overviewPhotos');
  container.replaceChildren();

  if (!g) {
    $('sumOnTv').textContent = '—';
    $('sumPending').textContent = '—';
    return;
  }

  const localItems = g.items.filter((i) => i.thumbnail);
  const syncedCount = localItems.filter((i) => SYNCED_STATUSES.has(i.status)).length;
  const pendingCount = localItems.filter((i) => PENDING_STATUSES.has(i.status)).length;

  $('navGalleryCount').textContent = String(localItems.length);
  $('navGalleryCount').hidden = localItems.length === 0;

  if (g.tv_count != null) {
    $('sumOnTv').textContent = String(g.tv_count);
    $('sumTvSub').textContent = `Checked ${formatDate(g.checked_at)}`;
  } else {
    $('sumOnTv').textContent = String(syncedCount);
    $('sumTvSub').textContent = 'Not verified with TV yet';
  }

  $('sumPending').textContent = String(pendingCount);
  $('sumPendingSub').textContent =
    pendingCount > 0 ? 'Waiting for next sync' : 'All local photos up to date';

  $('overviewGallerySub').textContent =
    localItems.length > 0
      ? `${localItems.length} local photo(s) · ${syncedCount} synced · ${pendingCount} pending`
      : 'No local JPEG or PNG photos found';

  if (localItems.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-box';
    empty.textContent = 'Upload JPEG or PNG photos here, or enable Immich favorites in Settings.';
    container.append(empty);
    return;
  }

  // Prioritize currently displayed, then pending, then synced
  const ordered = [...localItems].sort((a, b) => {
    const score = (x) =>
      (x.id && x.id === g.current_id ? -2 : PENDING_STATUSES.has(x.status) ? -1 : 0);
    return score(a) - score(b);
  });

  const hasMore = ordered.length > 12;
  const previewList = hasMore ? ordered.slice(0, 11) : ordered.slice(0, 12);
  previewList.forEach((item, idx) => {
    container.append(buildPhotoTile(item, g.current_id, previewList, idx, true));
  });
  if (hasMore) {
    const moreTile = document.createElement('article');
    moreTile.className = 'photo-tile photo-tile--more';
    moreTile.title = `View all ${ordered.length} photos in Gallery`;
    moreTile.style.cursor = 'pointer';

    const thumb = document.createElement('div');
    thumb.className = 'photo-frame';
    thumb.style.display = 'flex';
    thumb.style.flexDirection = 'column';
    thumb.style.alignItems = 'center';
    thumb.style.justifyContent = 'center';
    thumb.style.gap = '4px';
    thumb.style.color = 'var(--md-sys-color-on-surface-variant)';

    const dots = document.createElement('span');
    dots.textContent = '•••';
    dots.style.fontSize = '24px';
    dots.style.letterSpacing = '2px';
    const sub = document.createElement('span');
    sub.textContent = `+${ordered.length - 11} more`;
    sub.style.fontSize = '12px';
    thumb.append(dots, sub);

    const meta = document.createElement('div');
    meta.className = 'photo-meta';
    const name = document.createElement('span');
    name.className = 'photo-name';
    name.textContent = 'View all in Gallery';
    meta.append(name);

    moreTile.append(thumb, meta);
    moreTile.addEventListener('click', () => switchTab('gallery'));
    container.append(moreTile);
  }
  observeThumbnails(container);
}

function renderOverviewLogs() {
  const box = $('overviewLogs');
  box.replaceChildren();
  const entries = state.logs?.entries || [];
  if (!entries.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-box';
    empty.textContent = 'No synchronization logs recorded yet.';
    box.append(empty);
    return;
  }
  const recent = entries.slice(-6).reverse();
  for (const entry of recent) {
    box.append(createLogRow(entry));
  }
}

/* Gallery */
function renderGallery() {
  const g = state.gallery;
  if (!g) return;

  const localItems = g.items.filter((i) => i.thumbnail);
  const tvOnlyItems = g.items.filter((i) => !i.thumbnail && TV_ONLY_STATUSES.has(i.status));
  const syncedLocal = localItems.filter((i) => SYNCED_STATUSES.has(i.status));
  const pendingLocal = localItems.filter((i) => PENDING_STATUSES.has(i.status));

  $('cntAll').textContent = String(localItems.length);
  $('cntTv').textContent = String(syncedLocal.length);
  $('cntPending').textContent = String(pendingLocal.length);
  $('cntTvOnly').textContent = String(tvOnlyItems.length);
  $('chipTvOnly').hidden = tvOnlyItems.length === 0;

  if (g.checked_at) {
    const curr = g.current_id ? ` · Displaying ${g.current_id}` : '';
    $('galleryInfo').textContent = `${g.tv_count} artwork(s) on TV · Checked ${formatDate(g.checked_at)}${curr}`;
  } else {
    $('galleryInfo').textContent = 'TV inventory has not been checked yet.';
  }

  const q = state.gallerySearch.trim().toLowerCase();
  const matchQuery = (item) =>
    !q ||
    item.name.toLowerCase().includes(q) ||
    (item.id && item.id.toLowerCase().includes(q));

  const localSection = $('localSection');
  const immichSection = $('immichSection');
  const gridLocal = $('photosLocal');
  const gridImmich = $('photosImmich');
  gridLocal.className = `photo-grid ${state.galleryDensity}`;
  gridImmich.className = `photo-grid ${state.galleryDensity}`;
  gridLocal.replaceChildren();
  gridImmich.replaceChildren();

  const tvOnlySection = $('tvOnlySection');
  const tvOnlyList = $('tvOnlyList');
  tvOnlyList.replaceChildren();

  if (state.galleryFilter === 'tv_only') {
    localSection.hidden = true;
    immichSection.hidden = true;
    const filteredTvOnly = tvOnlyItems.filter(matchQuery);
    tvOnlySection.hidden = false;
    if (!filteredTvOnly.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-box';
      empty.textContent = 'No unmatched TV artwork IDs match this filter.';
      tvOnlyList.append(empty);
    } else {
      for (const item of filteredTvOnly) {
        tvOnlyList.append(createTvOnlyRow(item, g.current_id));
      }
    }
    return;
  }

  localSection.hidden = false;
  immichSection.hidden = false;
  let visible = localItems;
  if (state.galleryFilter === 'tv') {
    visible = syncedLocal;
  } else if (state.galleryFilter === 'pending') {
    visible = pendingLocal;
  }
  visible = visible.filter(matchQuery);

  const localList = visible.filter((i) => i.source !== 'immich');
  const immichList = visible.filter((i) => i.source === 'immich');
  $('localCount').textContent = String(localList.length);
  $('immichCount').textContent = String(immichList.length);

  if (!localList.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-box';
    const msg = document.createElement('div');
    msg.textContent = q ? 'No local photos match your search.' : 'No uploaded or local photos yet.';
    empty.append(msg);
    if (!q) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'md-btn md-btn--tonal';
      btn.style.marginTop = '12px';
      btn.textContent = 'Create sample photos';
      btn.addEventListener('click', () => generateSamplePhotos(btn));
      empty.append(btn);
    }
    gridLocal.append(empty);
  } else {
    localList.forEach((item, idx) => {
      gridLocal.append(buildPhotoTile(item, g.current_id, localList, idx, true));
    });
    observeThumbnails(gridLocal);
  }

  if (!immichList.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-box';
    empty.textContent = q ? 'No Immich favorites match your search.' : 'No Immich favorite photos synced.';
    gridImmich.append(empty);
  } else {
    immichList.forEach((item, idx) => {
      gridImmich.append(buildPhotoTile(item, g.current_id, immichList, idx, true));
    });
    observeThumbnails(gridImmich);
  }

  const showUnmatched = state.galleryFilter === 'all' && tvOnlyItems.filter(matchQuery).length > 0;
  tvOnlySection.hidden = !showUnmatched;
  if (showUnmatched) {
    for (const item of tvOnlyItems.filter(matchQuery)) {
      tvOnlyList.append(createTvOnlyRow(item, g.current_id));
    }
  }
}

function createTvOnlyRow(item, currentId) {
  const row = document.createElement('div');
  row.className = 'tv-only-item';
  const idEl = document.createElement('span');
  idEl.className = 'mono';
  idEl.textContent = item.id || item.name;
  const tag = document.createElement('span');
  tag.className = 'muted';
  tag.textContent = item.id === currentId ? `${item.status} · Displaying` : item.status;
  row.append(idEl, tag);
  return row;
}

for (const chip of document.querySelectorAll('[data-filter]')) {
  chip.addEventListener('click', () => {
    state.galleryFilter = chip.dataset.filter;
    for (const c of document.querySelectorAll('[data-filter]')) {
      c.classList.toggle('active', c === chip);
    }
    renderGallery();
  });
}

$('gallerySearch').addEventListener('input', (e) => {
  state.gallerySearch = e.target.value;
  renderGallery();
});

for (const btn of document.querySelectorAll('[data-density]')) {
  btn.addEventListener('click', () => {
    state.galleryDensity = btn.dataset.density;
    for (const b of document.querySelectorAll('[data-density]')) {
      b.classList.toggle('active', b === btn);
    }
    renderGallery();
  });
}

/* Upload & Delete */
const SAMPLE_SVGS = [
  {
    name: 'alpine_morning.png',
    width: 1600,
    height: 1066,
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 1066" width="1600" height="1066"><defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#b0c6d4"/><stop offset="100%" stop-color="#ebe0ce"/></linearGradient></defs><rect width="1600" height="1066" fill="url(#sky)"/><circle cx="1152" cy="320" r="85" fill="#faeecd"/><path d="M0 660 Q400 540 800 640 T1600 610 L1600 1066 L0 1066 Z" fill="#5c7266"/><path d="M0 800 Q450 740 900 810 T1600 770 L1600 1066 L0 1066 Z" fill="#384a40"/></svg>',
  },
  {
    name: 'forest_canopy.png',
    width: 1200,
    height: 1500,
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 1500" width="1200" height="1500"><defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#c2d0c0"/><stop offset="100%" stop-color="#e1e8d8"/></linearGradient></defs><rect width="1200" height="1500" fill="url(#sky)"/><path d="M0 930 Q300 780 600 910 T1200 880 L1200 1500 L0 1500 Z" fill="#44604a"/><path d="M0 1125 Q350 1050 700 1140 T1200 1100 L1200 1500 L0 1500 Z" fill="#2a4230"/></svg>',
  },
  {
    name: 'nordic_fjord.png',
    width: 1600,
    height: 1066,
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 1066" width="1600" height="1066"><defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#c3ced0"/><stop offset="100%" stop-color="#e2e8e5"/></linearGradient></defs><rect width="1600" height="1066" fill="url(#sky)"/><path d="M0 660 Q380 560 780 650 T1600 620 L1600 1066 L0 1066 Z" fill="#4a5d63"/><path d="M0 800 Q420 750 880 820 T1600 780 L1600 1066 L0 1066 Z" fill="#2c3b40"/></svg>',
  },
  {
    name: 'tuscan_dusk.png',
    width: 1600,
    height: 1200,
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 1200" width="1600" height="1200"><defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#846c80"/><stop offset="100%" stop-color="#e5ae80"/></linearGradient></defs><rect width="1600" height="1200" fill="url(#sky)"/><circle cx="1152" cy="360" r="96" fill="#f8ce92"/><path d="M0 740 Q420 620 840 730 T1600 700 L1600 1200 L0 1200 Z" fill="#765c4c"/><path d="M0 900 Q450 830 920 910 T1600 870 L1600 1200 L0 1200 Z" fill="#483a31"/></svg>',
  },
];

async function svgToPngFile(sample) {
  const svgBlob = new Blob([sample.svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(svgBlob);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error(`Failed to render ${sample.name}`));
      i.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = sample.width;
    canvas.height = sample.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, sample.width, sample.height);
    const pngBlob = await new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error(`Failed to encode ${sample.name}`))), 'image/png');
    });
    return new File([pngBlob], sample.name, { type: 'image/png' });
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function generateSamplePhotos(btn) {
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Creating sample photos…';
  }
  try {
    const files = await Promise.all(SAMPLE_SVGS.map(svgToPngFile));
    await uploadFiles(files);
  } catch (err) {
    notice(`Sample generation failed: ${err.message}`, true);
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Create sample photos';
    }
  }
}

async function uploadFiles(fileList) {
  const files = [...(fileList || [])].filter((f) => /\.(jpe?g|png)$/i.test(f.name));
  if (!files.length) {
    notice('Select JPEG or PNG files to upload.', true);
    return;
  }
  let uploaded = 0;
  for (const file of files) {
    try {
      const res = await fetch(`/gallery/upload?name=${encodeURIComponent(file.name)}`, {
        method: 'POST',
        body: file,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || String(res.status));
      state.gallery = data.gallery;
      uploaded += 1;
    } catch (err) {
      notice(`Upload failed (${file.name}): ${err.message}`, true);
    }
  }
  if (uploaded > 0) {
    renderOverviewCollection();
    renderGallery();
    notice(`Uploaded ${uploaded} photo(s) to server.`);
  }
}

async function deletePhotoItem(item) {
  if (!item) return;
  const isImmich = item.source === 'immich';
  const msg = isImmich
    ? `Remove favorite star in Immich and delete "${item.name}" from server?`
    : `Delete "${item.name}" from server?`;
  if (!window.confirm(msg)) return;

  try {
    const res = await api('/gallery/delete', { name: item.name });
    state.gallery = res.gallery;
    if ($('photoDialog').open) $('photoDialog').close();
    renderOverviewCollection();
    renderGallery();
    notice(res.unfavorited ? `Unfavorited in Immich & removed ${item.name}.` : `Deleted ${item.name}.`);
  } catch (err) {
    notice(err.message, true);
  }
}

const uploadZone = $('uploadZone');
const fileInput = $('fileUploadInput');
uploadZone.addEventListener('click', () => fileInput.click());
uploadZone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    fileInput.click();
  }
});
fileInput.addEventListener('change', () => {
  if (fileInput.files?.length) {
    uploadFiles(fileInput.files);
    fileInput.value = '';
  }
});
uploadZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  uploadZone.classList.add('drag-over');
});
uploadZone.addEventListener('dragleave', () => uploadZone.classList.remove('drag-over'));
uploadZone.addEventListener('drop', (e) => {
  e.preventDefault();
  uploadZone.classList.remove('drag-over');
  if (e.dataTransfer?.files?.length) {
    uploadFiles(e.dataTransfer.files);
  }
});

$('deletePhotoBtn').addEventListener('click', () => {
  const item = state.lightboxItems[state.lightboxIndex];
  if (item) deletePhotoItem(item);
});

/* Lightbox */
async function openLightbox(items, index) {
  if (!items || !items.length || index < 0 || index >= items.length) return;
  state.lightboxItems = items;
  state.lightboxIndex = index;

  const dialog = $('photoDialog');
  if (!dialog.open) {
    dialog.showModal();
  }
  await updateLightboxContent();
}

async function updateLightboxContent() {
  const item = state.lightboxItems[state.lightboxIndex];
  if (!item) return;

  const currentId = state.gallery?.current_id;
  const isPending = PENDING_STATUSES.has(item.status);
  const isDisplaying = Boolean(item.id && currentId && item.id === currentId);

  $('photoTitle').textContent = item.name;
  const badge = $('photoBadge');
  badge.textContent = isDisplaying ? `${item.status} · Displaying` : item.status;
  badge.className = 'lightbox-badge' + (isPending ? ' pending' : '');

  $('metaFile').textContent = item.name;
  $('metaStatus').textContent = isDisplaying ? `${item.status} (currently displayed)` : item.status;
  $('metaId').textContent = item.id || 'Not uploaded yet';
  $('metaUploaded').textContent = item.uploaded_at || '—';
  $('metaSize').textContent = formatBytes(item.size_bytes);

  $('prevPhoto').disabled = state.lightboxIndex <= 0;
  $('nextPhoto').disabled = state.lightboxIndex >= state.lightboxItems.length - 1;

  const img = $('largePhoto');
  const thumbFallback = state.thumbUrls.get(`thumb:${item.name}`);
  if (thumbFallback) {
    img.src = thumbFallback;
  }

  const targetIndex = state.lightboxIndex;
  try {
    const hiResUrl = await fetchAuthImage(item.name, 'preview');
    if (state.lightboxIndex !== targetIndex || !$('photoDialog').open) {
      URL.revokeObjectURL(hiResUrl);
      return;
    }
    if (state.previewUrl) {
      URL.revokeObjectURL(state.previewUrl);
    }
    state.previewUrl = hiResUrl;
    img.src = hiResUrl;
  } catch {
    // Keep thumbnail fallback if high-res preview fails.
  }
}

$('prevPhoto').addEventListener('click', () => {
  if (state.lightboxIndex > 0) {
    state.lightboxIndex -= 1;
    updateLightboxContent();
  }
});

$('nextPhoto').addEventListener('click', () => {
  if (state.lightboxIndex < state.lightboxItems.length - 1) {
    state.lightboxIndex += 1;
    updateLightboxContent();
  }
});

$('toggleInfoBtn').addEventListener('click', () => {
  $('lightboxInfo').hidden = !$('lightboxInfo').hidden;
});

$('closePhoto').addEventListener('click', () => $('photoDialog').close());
$('photoDialog').addEventListener('close', () => {
  if (state.previewUrl) {
    URL.revokeObjectURL(state.previewUrl);
    state.previewUrl = null;
  }
});

document.addEventListener('keydown', (e) => {
  if (!$('photoDialog').open) return;
  if (e.key === 'ArrowLeft' && state.lightboxIndex > 0) {
    e.preventDefault();
    state.lightboxIndex -= 1;
    updateLightboxContent();
  } else if (e.key === 'ArrowRight' && state.lightboxIndex < state.lightboxItems.length - 1) {
    e.preventDefault();
    state.lightboxIndex += 1;
    updateLightboxContent();
  }
});

/* Logs */
function createLogRow(entry) {
  const row = document.createElement('div');
  row.className = 'log-row';

  const ts = document.createElement('span');
  ts.className = 'log-ts';
  ts.textContent = entry.timestamp ? formatShortTime(entry.timestamp) : '—';
  ts.title = entry.timestamp || '';

  const lvl = document.createElement('span');
  lvl.className = `log-lvl ${entry.level || 'INFO'}`;
  lvl.textContent = entry.level || 'INFO';

  const msg = document.createElement('span');
  msg.className = 'log-msg';
  msg.textContent = entry.message || entry.raw || '';

  row.append(ts, lvl, msg);
  return row;
}

function renderLogs() {
  const box = $('logsContainer');
  box.replaceChildren();
  const data = state.logs;
  if (!data) return;

  const q = state.logSearch.trim().toLowerCase();
  const entries = [...(data.entries || [])].reverse().filter((e) => {
    if (state.logLevelFilter === 'warn' && e.level !== 'WARNING' && e.level !== 'ERROR' && e.level !== 'CRITICAL') {
      return false;
    }
    if (q && !(e.raw || e.message || '').toLowerCase().includes(q)) {
      return false;
    }
    return true;
  });

  $('logsMeta').textContent = `Showing ${entries.length} of ${data.total ?? entries.length} recorded log line(s)`;

  if (!entries.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-box';
    empty.textContent = data.entries?.length
      ? 'No log entries match the active filters.'
      : 'No synchronization logs recorded yet. Run a synchronization to view output.';
    box.append(empty);
    return;
  }

  for (const entry of entries) {
    box.append(createLogRow(entry));
  }
}

for (const chip of document.querySelectorAll('[data-log-level]')) {
  chip.addEventListener('click', () => {
    state.logLevelFilter = chip.dataset.logLevel;
    for (const c of document.querySelectorAll('[data-log-level]')) {
      c.classList.toggle('active', c === chip);
    }
    renderLogs();
  });
}

$('logSearch').addEventListener('input', (e) => {
  state.logSearch = e.target.value;
  renderLogs();
});

$('clearLogs').addEventListener('click', async () => {
  if (!window.confirm('Clear all synchronization logs?')) return;
  $('clearLogs').disabled = true;
  try {
    await api('/logs/clear', {});
    state.logs = { entries: [], total: 0 };
    renderLogs();
    renderOverviewLogs();
    notice('Logs cleared.');
  } catch (err) {
    notice(err.message, true);
  } finally {
    $('clearLogs').disabled = false;
  }
});

$('refreshLogs').addEventListener('click', async () => {
  $('refreshLogs').disabled = true;
  try {
    state.logs = await api('/logs?limit=400');
    renderLogs();
  } catch (err) {
    notice(err.message, true);
  } finally {
    $('refreshLogs').disabled = false;
  }
});

$('copyLogs').addEventListener('click', async () => {
  const entries = state.logs?.entries || [];
  if (!entries.length) {
    notice('No log lines to copy.');
    return;
  }
  try {
    await navigator.clipboard.writeText(entries.map((e) => e.raw || e.message).join('\n'));
    notice('Copied logs to clipboard.');
  } catch {
    notice('Clipboard copy failed.', true);
  }
});

/* Settings */
function setSettingsDirty(dirty) {
  state.settingsDirty = dirty;
  $('dirtyIndicator').textContent = dirty ? 'Unsaved changes' : 'All changes saved';
  $('discardSettings').disabled = !dirty;
}

function renderSettings() {
  const data = state.settings;
  if (!data) return;

  const container = $('fields');
  container.replaceChildren();

  const grouped = new Map();
  for (const f of data.fields) {
    if (!grouped.has(f.section)) grouped.set(f.section, []);
    grouped.get(f.section).push(f);
  }

  const sortedSections = [...grouped.keys()].sort(
    (a, b) => (SECTION_META[a]?.order ?? 99) - (SECTION_META[b]?.order ?? 99)
  );

  for (const section of sortedSections) {
    const meta = SECTION_META[section] || { title: section, subtitle: '' };
    const panel = document.createElement('section');
    panel.className = 'md-card md-card--outlined settings-panel';

    const head = document.createElement('div');
    head.className = 'settings-panel-head';
    const h2 = document.createElement('h2');
    h2.textContent = meta.title;
    head.append(h2);
    if (meta.subtitle) {
      const p = document.createElement('p');
      p.textContent = meta.subtitle;
      head.append(p);
    }

    const grid = document.createElement('div');
    grid.className = 'fields-grid';

    for (const f of grouped.get(section)) {
      const id = `${f.section}.${f.key}`;
      if (HIDDEN_SETTING_FIELDS.has(id)) continue;
      const hint = FIELD_HINTS[id];

      if (f.type === 'bool') {
        const label = document.createElement('label');
        label.className = 'switch-row switch-row-wide';
        const input = document.createElement('input');
        input.id = id;
        input.type = 'checkbox';
        input.checked = Boolean(f.value);
        input.addEventListener('change', () => setSettingsDirty(true));

        const textWrap = document.createElement('span');
        const titleRow = document.createElement('span');
        titleRow.className = 'md-label-row';
        const title = document.createElement('strong');
        title.textContent = f.label;
        titleRow.append(title);
        if (FIELD_TOOLTIPS[id]) {
          titleRow.append(createTooltipBadge(FIELD_TOOLTIPS[id]));
        }
        textWrap.append(titleRow);
        if (hint) {
          const help = document.createElement('span');
          help.className = 'field-help';
          help.textContent = hint;
          textWrap.append(help);
        }
        label.append(input, textWrap);
        grid.append(label);
      } else if (id === 'TV.matte') {
        const label = document.createElement('label');
        label.className = 'field';
        const titleRow = document.createElement('span');
        titleRow.className = 'md-label-row';
        const title = document.createElement('span');
        title.textContent = f.label;
        titleRow.append(title);
        if (FIELD_TOOLTIPS[id]) {
          titleRow.append(createTooltipBadge(FIELD_TOOLTIPS[id]));
        }

        const select = document.createElement('select');
        select.id = `${id}.preset`;
        for (const opt of MATTE_PRESETS) {
          const o = document.createElement('option');
          o.value = opt.value;
          o.textContent = opt.label;
          select.append(o);
        }
        const customOpt = document.createElement('option');
        customOpt.value = '__custom__';
        customOpt.textContent = 'Custom matte ID…';
        select.append(customOpt);

        const input = document.createElement('input');
        input.id = id;
        input.type = 'text';
        input.placeholder = 'e.g. shadowbox_polar';
        input.value = f.value ?? 'none';

        const isPreset = MATTE_PRESETS.some((opt) => opt.value === input.value);
        select.value = isPreset ? input.value : '__custom__';
        input.hidden = isPreset;

        select.addEventListener('change', () => {
          if (select.value === '__custom__') {
            input.hidden = false;
            input.focus();
          } else {
            input.value = select.value;
            input.hidden = true;
          }
          setSettingsDirty(true);
        });
        input.addEventListener('input', () => setSettingsDirty(true));

        label.append(titleRow, select, input);
        if (hint) {
          const help = document.createElement('span');
          help.className = 'field-help';
          help.textContent = hint;
          label.append(help);
        }
        grid.append(label);
      } else if (id === 'TV.slideshow_minutes') {
        const label = document.createElement('label');
        label.className = 'field';
        const titleRow = document.createElement('span');
        titleRow.className = 'md-label-row';
        const title = document.createElement('span');
        title.textContent = f.label;
        titleRow.append(title);
        if (FIELD_TOOLTIPS[id]) {
          titleRow.append(createTooltipBadge(FIELD_TOOLTIPS[id]));
        }

        const select = document.createElement('select');
        select.id = id;
        const currentVal = String(f.value ?? '3');
        const options = [...SLIDESHOW_OPTIONS];
        if (!options.some((opt) => opt.value === currentVal)) {
          options.unshift({ value: currentVal, label: `${currentVal} minutes` });
        }
        for (const opt of options) {
          const o = document.createElement('option');
          o.value = opt.value;
          o.textContent = opt.label;
          select.append(o);
        }
        select.value = currentVal;
        select.addEventListener('change', () => setSettingsDirty(true));

        label.append(titleRow, select);
        if (hint) {
          const help = document.createElement('span');
          help.className = 'field-help';
          help.textContent = hint;
          label.append(help);
        }
        grid.append(label);
      } else {
        const label = document.createElement('label');
        label.className = 'field';
        const titleRow = document.createElement('span');
        titleRow.className = 'md-label-row';
        const title = document.createElement('span');
        title.textContent = f.label;
        titleRow.append(title);
        if (FIELD_TOOLTIPS[id]) {
          titleRow.append(createTooltipBadge(FIELD_TOOLTIPS[id]));
        }
        const input = document.createElement('input');
        input.id = id;
        input.type = f.type === 'text' ? 'text' : 'number';
        if (f.min !== null) input.min = String(f.min);
        if (f.max !== null) input.max = String(f.max);
        if (f.type === 'float') input.step = 'any';
        input.value = f.value ?? '';
        input.addEventListener('input', () => setSettingsDirty(true));
        label.append(titleRow, input);
        if (hint) {
          const help = document.createElement('span');
          help.className = 'field-help';
          help.textContent = hint;
          label.append(help);
        }
        grid.append(label);
      }
    }

    if (section === 'TV') {
      const tvRow = document.createElement('div');
      tvRow.style.display = 'flex';
      tvRow.style.alignItems = 'center';
      tvRow.style.gridColumn = '1 / -1';

      const tvBtn = document.createElement('button');
      tvBtn.id = 'testTvBtn';
      tvBtn.type = 'button';
      tvBtn.className = 'md-btn md-btn--tonal md-btn--compact';
      tvBtn.textContent = 'Test TV connection';

      const tvStatus = document.createElement('p');
      tvStatus.id = 'tvTestStatus';
      tvStatus.className = 'immich-test-status muted';
      tvStatus.hidden = true;

      tvBtn.addEventListener('click', async () => {
        const testedIp = ($('TV.ip')?.value || '').trim();
        tvBtn.disabled = true;
        tvStatus.hidden = false;
        tvStatus.className = 'immich-test-status muted';
        tvStatus.textContent = `Testing connection to ${testedIp || 'configured TV'}…`;
        try {
          const res = await api('/tv/test', { ip: testedIp });
          tvStatus.className = 'immich-test-status ok';
          tvStatus.textContent = `Connected to TV at ${res.ip} (Art Mode: ${res.artmode}).`;
        } catch (err) {
          tvStatus.className = 'immich-test-status err';
          tvStatus.textContent = `Connection failed (${testedIp || 'default'}): ${err.message}`;
        } finally {
          tvBtn.disabled = false;
        }
      });

      tvRow.style.justifyContent = 'flex-end';
      tvRow.append(tvBtn);
      grid.append(tvRow, tvStatus);
    }

    if (section === 'IMMICH') {
      const keyRow = document.createElement('div');
      keyRow.className = 'immich-key-row';

      const keyLabel = document.createElement('label');
      keyLabel.className = 'field';
      const keyTitle = document.createElement('span');
      keyTitle.textContent = 'Immich API key';
      const keyInput = document.createElement('input');
      keyInput.id = 'immichKey';
      keyInput.type = 'password';
      keyInput.autocomplete = 'off';
      keyInput.placeholder = data.immich_key_set
        ? 'Leave blank to keep existing key'
        : 'Paste Immich API key';
      keyInput.addEventListener('input', () => setSettingsDirty(true));
      keyLabel.append(keyTitle, keyInput);

      const pill = document.createElement('span');
      pill.id = 'keyStatus';
      pill.className = 'key-pill' + (data.immich_key_set ? ' configured' : '');
      pill.textContent = data.immich_key_set ? 'API key configured' : 'No API key set';

      const testBtn = document.createElement('button');
      testBtn.id = 'testImmichBtn';
      testBtn.type = 'button';
      testBtn.className = 'md-btn md-btn--tonal';
      testBtn.textContent = 'Test connection';

      const testStatus = document.createElement('p');
      testStatus.id = 'immichTestStatus';
      testStatus.className = 'immich-test-status muted';
      testStatus.hidden = true;

      testBtn.addEventListener('click', async () => {
        const testedUrl = ($('IMMICH.url')?.value || '').trim();
        testBtn.disabled = true;
        testStatus.hidden = false;
        testStatus.className = 'immich-test-status muted';
        testStatus.textContent = `Testing connection to ${testedUrl || 'configured URL'}…`;
        try {
          const res = await api('/immich/test', {
            url: testedUrl,
            immich_key: keyInput.value || '',
          });
          const favTxt = res.favorites_count != null ? ` · ${res.favorites_count} favorite(s) found` : '';
          testStatus.className = 'immich-test-status ok';
          testStatus.textContent = `Connected to ${testedUrl || 'Immich'} as ${res.user}${favTxt}. Run Synchronize to download new favorites.`;
        } catch (err) {
          testStatus.className = 'immich-test-status err';
          testStatus.textContent = `Connection failed (${testedUrl || 'default'}): ${err.message}`;
        } finally {
          testBtn.disabled = false;
        }
      });

      keyRow.append(keyLabel, pill, testBtn);
      grid.append(keyRow, testStatus);
    }

    if (section === 'IMAGE') {
      panel.append(head, grid, buildImageProcessingGuide());
      container.append(panel);
      wireImageProcessingGuide();
    } else {
      panel.append(head, grid);
      container.append(panel);
    }
  }

  setSettingsDirty(false);
}

const FIELD_TOOLTIPS = {
  'IMAGE.smart_crop': 'Automatically shifts the 16:9 crop window toward sharp details instead of cutting blindly from the center.',
  'IMAGE.smart_crop_faces': 'Detects faces so Smart Crop avoids cutting off heads when fitting photos to 16:9.',
  'IMAGE.smart_crop_center_bias': '0.00 follows off-center subjects; 1.00 keeps the crop window near the photo center.',
  'IMAGE.portrait_blur_sides': 'On: pads vertical photos with blurred sidebars. Off: adds solid black sidebars.',
};

function createTooltipBadge(text) {
  const wrap = document.createElement('span');
  wrap.className = 'md-tooltip-wrap';
  const trigger = document.createElement('span');
  trigger.className = 'md-info-trigger';
  trigger.tabIndex = 0;
  trigger.textContent = '?';
  trigger.setAttribute('aria-label', text);
  const tip = document.createElement('span');
  tip.className = 'md-tooltip';
  tip.role = 'tooltip';
  tip.textContent = text;
  wrap.append(trigger, tip);
  return wrap;
}

const GUIDE_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(GUIDE_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

let guideAnimTimer = null;
const guideState = {
  faceSample: 0.14,
  animating: true,
};

function buildImageProcessingGuide() {
  const wrapper = document.createElement('div');
  wrapper.className = 'image-guide';

  const head = document.createElement('div');
  head.className = 'image-guide-head';
  head.textContent = 'Visual guide';

  const grid = document.createElement('div');
  grid.className = 'image-guide-grid';

  // 1. Center Bias Card
  const biasCard = document.createElement('div');
  biasCard.className = 'guide-card';
  const biasHead = document.createElement('div');
  biasHead.className = 'guide-card-head';
  const biasTitle = document.createElement('span');
  biasTitle.className = 'guide-card-title';
  biasTitle.textContent = 'Center bias';
  const biasVal = document.createElement('span');
  biasVal.id = 'guideBiasVal';
  biasVal.className = 'guide-card-val';
  biasHead.append(biasTitle, biasVal);

  const biasSvg = svgEl('svg', { viewBox: '0 0 320 180', class: 'guide-svg' });
  biasSvg.append(
    svgEl('rect', { x: 0, y: 0, width: 320, height: 180, fill: 'var(--md-sys-color-surface-container)' }),
    // Off-center subject near the top (~y=44)
    svgEl('circle', { cx: 160, cy: 38, r: 16, fill: 'var(--md-sys-color-tertiary)', opacity: '0.88' }),
    svgEl('ellipse', { cx: 160, cy: 84, rx: 28, ry: 32, fill: 'var(--md-sys-color-tertiary)', opacity: '0.52' }),
    // Horizontal center marker (y=90)
    svgEl('line', { x1: 12, y1: 90, x2: 308, y2: 90, stroke: 'var(--md-sys-color-outline)', 'stroke-width': 1, 'stroke-dasharray': '3 3' }),
    // 16:9 crop window sliding vertically (width 288, height 108)
    svgEl('rect', { id: 'guideBiasFrame', x: 16, y: 8, width: 288, height: 108, rx: 6, fill: 'none', stroke: 'var(--md-sys-color-primary)', 'stroke-width': 2.5 }),
    svgEl('rect', { x: 10, y: 10, width: 68, height: 18, rx: 4, fill: 'var(--md-sys-color-surface-container-lowest)', opacity: '0.88' }),
    svgEl('rect', { x: 10, y: 152, width: 68, height: 18, rx: 4, fill: 'var(--md-sys-color-surface-container-lowest)', opacity: '0.88' })
  );
  const biasLblT = svgEl('text', { x: 16, y: 23, 'font-size': 10, fill: 'var(--md-sys-color-on-surface-variant)' });
  biasLblT.textContent = '0.0 Subject';
  const biasLblB = svgEl('text', { x: 16, y: 165, 'font-size': 10, fill: 'var(--md-sys-color-on-surface-variant)' });
  biasLblB.textContent = '1.0 Center';
  biasSvg.append(biasLblT, biasLblB);

  const biasControls = document.createElement('div');
  biasControls.className = 'guide-controls';
  biasControls.id = 'guideBiasControls';
  for (const [val, label] of [[0, '0.00 Subject'], [0.15, '0.15 Default'], [0.5, '0.50 Mixed'], [1, '1.00 Center']]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'guide-pill';
    b.dataset.biasVal = String(val);
    b.textContent = label;
    b.addEventListener('click', () => {
      const inp = $('IMAGE.smart_crop_center_bias');
      if (inp) {
        inp.value = String(val);
        setSettingsDirty(true);
        updateImageGuide();
      }
    });
    biasControls.append(b);
  }

  const biasCap = document.createElement('p');
  biasCap.id = 'guideBiasCaption';
  biasCap.className = 'guide-caption';

  biasCard.append(biasHead, biasSvg, biasControls, biasCap);

  // 3. Portrait Blur Sides Card
  const portCard = document.createElement('div');
  portCard.className = 'guide-card';
  const portHead = document.createElement('div');
  portHead.className = 'guide-card-head';
  const portTitle = document.createElement('span');
  portTitle.className = 'guide-card-title';
  portTitle.textContent = 'Vertical photo framing';
  const portVal = document.createElement('span');
  portVal.id = 'guidePortVal';
  portVal.className = 'guide-card-val';
  portHead.append(portTitle, portVal);

  const portSvg = svgEl('svg', { viewBox: '0 0 320 180', class: 'guide-svg' });
  const portDefs = svgEl('defs');
  const blurFilter = svgEl('filter', { id: 'guideBlurFilter', x: '-15%', y: '-15%', width: '130%', height: '130%' });
  blurFilter.append(svgEl('feGaussianBlur', { stdDeviation: 7 }));
  const portClip = svgEl('clipPath', { id: 'guidePortClip' });
  portClip.append(svgEl('rect', { id: 'guidePortClipRect', x: 92, y: 0, width: 136, height: 180 }));
  portDefs.append(blurFilter, portClip);

  // Blurred expanded copy of the photo for sidebars
  const portBlurGroup = svgEl('g', { id: 'guidePortSides', filter: 'url(#guideBlurFilter)', opacity: '0.95' });
  portBlurGroup.append(
    svgEl('rect', { x: -20, y: -10, width: 360, height: 200, fill: 'var(--md-sys-color-primary-container)' }),
    svgEl('path', { d: 'M-10 140 Q80 95 160 128 T330 112 L330 190 L-10 190 Z', fill: 'var(--md-sys-color-secondary)', opacity: '0.55' }),
    svgEl('circle', { cx: 160, cy: 62, r: 44, fill: 'var(--md-sys-color-primary)', opacity: '0.5' }),
    svgEl('ellipse', { cx: 160, cy: 175, rx: 95, ry: 72, fill: 'var(--md-sys-color-tertiary)', opacity: '0.45' })
  );

  // Crisp foreground photo clipped cleanly inside frame
  const portFgGroup = svgEl('g', { 'clip-path': 'url(#guidePortClip)' });
  portFgGroup.append(
    svgEl('rect', { id: 'guidePortBg', x: 92, y: 0, width: 136, height: 180, fill: 'var(--md-sys-color-primary-container)' }),
    svgEl('path', { d: 'M0 142 Q80 118 160 132 T320 122 L320 180 L0 180 Z', fill: 'var(--md-sys-color-secondary)', opacity: '0.35' }),
    svgEl('ellipse', { cx: 160, cy: 158, rx: 34, ry: 72, fill: 'var(--md-sys-color-primary)', opacity: '0.48' }),
    svgEl('circle', { cx: 160, cy: 70, r: 18, fill: 'var(--md-sys-color-primary)', opacity: '0.78' })
  );
  const portBorder = svgEl('rect', { id: 'guidePortPhoto', x: 92, y: 0, width: 136, height: 180, fill: 'none', stroke: 'var(--md-sys-color-primary)', 'stroke-width': 2 });

  portSvg.append(portDefs, svgEl('rect', { x: 0, y: 0, width: 320, height: 180, fill: 'var(--md-sys-color-surface-container)' }), portBlurGroup, portFgGroup, portBorder);

  const portCap = document.createElement('p');
  portCap.id = 'guidePortCaption';
  portCap.className = 'guide-caption';

  portCard.append(portHead, portSvg, portCap);

  grid.append(biasCard, portCard);
  wrapper.append(head, grid);
  return wrapper;
}

function updateImageGuide() {
  const bias = Math.max(0, Math.min(1, Number($('IMAGE.smart_crop_center_bias')?.value) || 0));
  const portraitBlur = Boolean($('IMAGE.portrait_blur_sides')?.checked);

  // 1. Update Center Bias diagram (vertical crop window slide)
  const biasFrame = $('guideBiasFrame');
  if (biasFrame) {
    // Frame y moves between 8 (subject near top) and 36 (centered: (180-108)/2 = 36)
    const fy = Math.round(8 + bias * 28);
    biasFrame.setAttribute('y', fy);
    $('guideBiasVal').textContent = bias.toFixed(2);
    for (const p of document.querySelectorAll('#guideBiasControls .guide-pill')) {
      p.classList.toggle('active', Math.abs(Number(p.dataset.biasVal) - bias) < 0.005);
    }
    $('guideBiasCaption').textContent =
      bias < 0.25
        ? 'Low bias: 16:9 window shifts to keep off-center subjects in frame.'
        : bias > 0.7
          ? 'High bias: resists shifting away from the photo center.'
          : 'Balanced: favors subjects while avoiding extreme edge crops.';
  }

  // 3. Update Portrait Framing diagram
  const portSides = $('guidePortSides');
  const portPhoto = $('guidePortPhoto');
  const portClipRect = $('guidePortClipRect');
  const portBg = $('guidePortBg');
  const portCanvas = portSides?.parentElement?.querySelector('rect');
  if (portSides && portPhoto && portClipRect && portBg) {
    portSides.setAttribute('opacity', portraitBlur ? '0.95' : '0');
    if (portCanvas) {
      portCanvas.setAttribute('fill', portraitBlur ? 'var(--md-sys-color-surface-container)' : '#000000');
    }
    const rectAttrs = { x: 92, y: 0, width: 136, height: 180 };
    for (const el of [portPhoto, portClipRect, portBg]) {
      for (const [k, v] of Object.entries(rectAttrs)) {
        el.setAttribute(k, v);
      }
    }
    $('guidePortVal').textContent = portraitBlur ? 'Blurred sides' : 'Black sides';
    $('guidePortCaption').textContent = portraitBlur
      ? 'Preserves entire vertical photo with soft blurred sidebars.'
      : 'Preserves entire vertical photo with solid black sidebars.';
  }
}

function wireImageProcessingGuide() {
  const watchIds = [
    'IMAGE.smart_crop_center_bias',
    'IMAGE.portrait_blur_sides',
  ];
  for (const id of watchIds) {
    const el = $(id);
    if (!el) continue;
    el.addEventListener('input', updateImageGuide);
    el.addEventListener('change', updateImageGuide);
  }
  updateImageGuide();
}

$('discardSettings').addEventListener('click', () => {
  renderSettings();
  notice('Reverted unsaved settings changes.');
});

$('clearTvBtn').addEventListener('click', async () => {
  if (!window.confirm('Delete ALL user photos currently stored on Samsung The Frame TV?')) return;
  const btn = $('clearTvBtn');
  const origText = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Clearing TV…';
  notice('Clearing all photos from TV…');
  try {
    const res = await api('/tv/clear', {});
    state.gallery = res.gallery;
    renderOverviewCollection();
    renderGallery();
    notice(`Deleted ${res.deleted} photo(s) from TV.`);
  } catch (err) {
    notice(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = origText;
  }
});

$('settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.settings) return;
  const values = {};
  for (const f of state.settings.fields) {
    const id = `${f.section}.${f.key}`;
    const el = $(id);
    if (!el) continue;
    values[id] = f.type === 'bool' ? el.checked : el.value;
  }
  const keyInput = $('immichKey');
  $('saveSettingsBtn').disabled = true;
  $('saveSettingsTopBtn').disabled = true;
  try {
    await api('/settings', {
      values,
      immich_key: keyInput ? keyInput.value : '',
    });
    state.settings = await api('/settings');
    renderSettings();
    renderStatus();
    notice('Configuration saved. Applies to the next run.');
  } catch (err) {
    notice(err.message, true);
  } finally {
    $('saveSettingsBtn').disabled = false;
    $('saveSettingsTopBtn').disabled = false;
  }
});

/* Data Loaders & Actions */
async function refreshStatus() {
  if (state.polling) return;
  state.polling = true;
  try {
    state.status = await api('/status');
    renderStatus();
    if (state.status.running || state.activeTab === 'logs') {
      state.logs = await api('/logs?limit=400');
      renderOverviewLogs();
      if (state.activeTab === 'logs') renderLogs();
    }
  } catch (err) {
    notice(err.message, true);
  } finally {
    state.polling = false;
  }
}

async function loadInitialData() {
  const [statusRes, settingsRes, galleryRes, logsRes] = await Promise.all([
    api('/status'),
    api('/settings'),
    api('/gallery'),
    api('/logs?limit=400'),
  ]);
  state.status = statusRes;
  state.settings = settingsRes;
  state.gallery = galleryRes;
  state.logs = logsRes;

  renderStatus();
  renderOverviewCollection();
  renderOverviewLogs();
  renderGallery();
  renderLogs();
  renderSettings();
}

async function triggerSync(display) {
  $('display').disabled = true;
  $('fabSync').disabled = true;
  try {
    await api('/sync', { display });
    notice(display ? 'Synchronization and slideshow requested.' : 'Synchronization started.');
    await refreshStatus();
  } catch (err) {
    notice(err.message, true);
    await refreshStatus();
  }
}

async function checkTvInventory() {
  $('refresh').disabled = true;
  $('overviewCheckTv').disabled = true;
  try {
    state.gallery = await api('/gallery/refresh', {});
    renderOverviewCollection();
    renderGallery();
    state.logs = await api('/logs?limit=400');
    renderOverviewLogs();
    if (state.activeTab === 'logs') renderLogs();
    notice('TV artwork collection checked.');
  } catch (err) {
    notice(err.message, true);
  } finally {
    $('refresh').disabled = false;
    $('overviewCheckTv').disabled = false;
  }
}

$('fabSync').addEventListener('click', () => triggerSync(false));
$('display').addEventListener('click', () => triggerSync(true));
$('refresh').addEventListener('click', checkTvInventory);
$('overviewCheckTv').addEventListener('click', checkTvInventory);
$('openLogsBtn').addEventListener('click', () => switchTab('logs'));

async function switchTab(tab) {
  state.activeTab = tab;
  clearNotice();

  for (const btn of document.querySelectorAll('[data-tab]')) {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle('active', active);
    if (active) {
      btn.setAttribute('aria-current', 'page');
    } else {
      btn.removeAttribute('aria-current');
    }
  }

  for (const id of ['overview', 'gallery', 'logs', 'settings']) {
    $(id).hidden = id !== tab;
  }

  const titles = { overview: 'Overview', gallery: 'Gallery', logs: 'Logs', settings: 'Settings' };
  $('mobileTitle').textContent = titles[tab] || 'FrameSync';

  try {
    if (tab === 'gallery') {
      state.gallery = await api('/gallery');
      renderGallery();
      renderOverviewCollection();
    } else if (tab === 'logs') {
      state.logs = await api('/logs?limit=400');
      renderLogs();
    } else if (tab === 'settings' && !state.settingsDirty) {
      state.settings = await api('/settings');
      renderSettings();
    }
  } catch (err) {
    notice(err.message, true);
  }
}

for (const btn of document.querySelectorAll('[data-tab]')) {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
}

loadInitialData().catch((err) => notice(err.message, true));

setInterval(() => {
  refreshStatus();
}, 4000);
