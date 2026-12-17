/**
 * Location history card: where a subject spends its time on one camera (heatmap) and
 * the routes it takes (paths), drawn over that camera's own reference frame. The same
 * picture as PurrView's Cameras > Activity view, backed by presence.py.
 *
 * Config:
 *   type: custom:purrview-heatmap-card
 *   entry_id: <the purrview config entry id>   (required)
 *   title: <string>                             (optional, default "Location history")
 *   default_label: <label uuid>                 (optional - else the most-seen subject)
 *   default_source: <camera uuid>               (optional - else that subject's busiest camera)
 *   default_range: '1d'|'7d'|'30d'|'90d'        (optional, default '7d')
 *   show_paths: <bool>                          (optional, default true)
 *   replay_speed: 10|60|360|1440|3600           (optional, default 60)
 *
 * Only subjects opted into "Location history" on a PurrView watcher have data. A camera
 * that moved during the range has two coordinate systems that do not line up, so the
 * card warns and shows one camera position at a time instead of blending them.
 */

import { errorText } from './purrview-errors.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const PATH_LIMIT = 1000;
const REFRESH_MS = 5 * 60 * 1000;
const OPTIONS_RETRY_MS = 30 * 1000;
const RANGES = [
  ['1d', 'Last 24 hours', 1],
  ['7d', 'Last 7 days', 7],
  ['30d', 'Last 30 days', 30],
  ['90d', 'Last 90 days', 90],
];
const HEAT_RGB = [255, 140, 40];
const PATH_OLD = [27, 100, 190];
const PATH_NEW = [204, 227, 253];
const LIVE_RGB = [70, 225, 255];
const QUIET_RGB = [170, 178, 190];
const REPLAY_SPEEDS = [10, 60, 360, 1440, 3600];

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

export function formatDuration(seconds) {
  const s = Math.max(0, Number(seconds) || 0);
  if (s < 90) return `${Math.round(s)} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(s < 36000 ? 1 : 0)} h`;
}

/** PurrView sends naive UTC timestamps; `new Date` would read those as local time. */
function parseDate(value) {
  if (!value) return null;
  const s = String(value);
  return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
}

function when(date) {
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function clock(date) {
  return date.toLocaleString(undefined, {
    weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
  });
}

export function decodeGrid(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Float32Array(bytes.buffer);
}

/** The 98th-percentile cell, so one spot a cat slept in all week doesn't wash out the rest. */
export function heatScale(grid) {
  const nonzero = Array.from(grid).filter((v) => v > 0).sort((a, b) => a - b);
  return nonzero.length ? nonzero[Math.min(nonzero.length - 1, Math.floor(nonzero.length * 0.98))] : 0;
}

function mix(a, b, t) {
  return a.map((v, i) => Math.round(v + (b[i] - v) * t));
}

function childrenByParent(labels) {
  const out = new Map();
  for (const l of labels.values()) {
    const key = l.parentUuid ?? null;
    if (!out.has(key)) out.set(key, []);
    out.get(key).push(l);
  }
  return out;
}

function withDescendants(uuid, children) {
  const out = new Set([uuid]);
  const stack = [uuid];
  while (stack.length) {
    for (const c of children.get(stack.pop()) || []) {
      if (!out.has(c.uuid)) {
        out.add(c.uuid);
        stack.push(c.uuid);
      }
    }
  }
  return out;
}

/**
 * Subjects worth offering: labels with data in the range plus their ancestors (picking
 * "Cat" covers every cat), in tree order with a depth for indenting. Labels missing from
 * the tree still appear, flat, under their uuid.
 */
export function subjectOptions(rows, labels) {
  const keep = new Set();
  for (const r of rows) {
    let uuid = r.labelUuid;
    const seen = new Set();
    while (uuid && !seen.has(uuid)) {
      seen.add(uuid);
      keep.add(uuid);
      uuid = labels.get(uuid)?.parentUuid ?? null;
    }
  }
  const children = childrenByParent(labels);
  const out = [];
  const walk = (parent, depth) => {
    const kids = (children.get(parent) || []).filter((l) => keep.has(l.uuid));
    kids.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    for (const l of kids) {
      out.push({ uuid: l.uuid, name: l.name || l.uuid, depth });
      walk(l.uuid, depth + 1);
    }
  };
  walk(null, 0);
  for (const uuid of keep) {
    if (!labels.has(uuid)) out.push({ uuid, name: uuid, depth: 0 });
  }
  return out;
}

/** Seconds per camera for a subject and its descendants. */
export function secondsByCamera(rows, labels, labelUuid) {
  const wanted = withDescendants(labelUuid, childrenByParent(labels));
  const out = new Map();
  for (const r of rows) {
    if (wanted.has(r.labelUuid)) out.set(r.sourceUuid, (out.get(r.sourceUuid) || 0) + r.totalS);
  }
  return out;
}

/**
 * Camera positions a viewer can pick between: history recorded with no position
 * (backfilled from saved clips) first, then every position overlapping the range.
 */
export function positionsFor(poses, withData) {
  const out = [];
  if (withData.has('')) out.push({ key: '', pose: null, text: 'Earlier, from saved clips', unverified: true });
  poses.forEach((p, i) => {
    const started = parseDate(p.startedAt);
    const ended = parseDate(p.endedAt);
    out.push({
      key: p.uuid,
      pose: p,
      moved: i > 0,
      text: ended ? `${when(started)} – ${when(ended)}` : `Since ${when(started)}`,
    });
  });
  return out;
}

/** The newest position that has data, else the newest position. */
export function defaultPosition(positions, withData) {
  const latest = [...positions].reverse().find((p) => withData.has(p.key));
  return (latest || positions[positions.length - 1])?.key ?? null;
}

// ── replay: a hand-copy of PurrView's nvr/activity/replay.js, checked by
// tests/test_card_replay_mirror.py. Edit both together. ──

/** Real seconds a finished path stays highlighted, so a 20-second walk is visible at 1440×. */
const FADE_REAL_S = 1.5;

/**
 * @param {Array<{startedAt: string, endedAt: string, points: number[][]}>} paths
 * @param {(value: string) => number} toMs
 */
function buildTimeline(paths, toMs) {
  const entries = paths
    .filter(p => (p.points || []).length >= 2)
    .map(p => {
      const start = toMs(p.startedAt);
      return { path: p, start, end: Math.max(start, toMs(p.endedAt)) };
    })
    .sort((a, b) => a.start - b.start);
  return {
    entries,
    start: entries.length ? entries[0].start : 0,
    end: entries.reduce((m, e) => Math.max(m, e.end), entries.length ? entries[0].start : 0),
  };
}

/**
 * Where an entry is at `t`: `upcoming`, `live`, `fading` (with `f` 0→1 over `holdMs`
 * after it ended) or `done`.
 */
function phaseAt(entry, t, holdMs) {
  if (t < entry.start) return { phase: 'upcoming' };
  if (t <= entry.end) return { phase: 'live' };
  if (holdMs > 0 && t < entry.end + holdMs) return { phase: 'fading', f: (t - entry.end) / holdMs };
  return { phase: 'done' };
}

/** The path's points up to `t`, the last one interpolated so the head moves smoothly. */
function pointsUntil(entry, t) {
  const pts = entry.path.points;
  const rel = (t - entry.start) / 1000;
  if (rel < 0) return [];
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const [pt, x, y] = pts[i];
    if (pt <= rel) {
      out.push([x, y]);
      continue;
    }
    const [qt, qx, qy] = pts[i - 1];
    const k = pt > qt ? (rel - qt) / (pt - qt) : 1;
    out.push([qx + (x - qx) * k, qy + (y - qy) * k]);
    break;
  }
  return out;
}

/** True while anything is live or still fading at `t`. */
function busyAt(timeline, t, holdMs) {
  for (const e of timeline.entries) {
    if (e.start > t) break;
    if (t <= e.end + holdMs) return true;
  }
  return false;
}

/** The start of the first path beginning after `t`, or null. */
function nextStartAfter(timeline, t) {
  for (const e of timeline.entries) if (e.start > t) return e.start;
  return null;
}

/**
 * Move the playhead on by `dtMs` of data time. With `skipQuiet`, a playhead that lands
 * where nothing is moving jumps straight to the next path's start.
 */
function advance(timeline, t, dtMs, { skipQuiet = true, holdMs = 0 } = {}) {
  let next = t + dtMs;
  if (skipQuiet && !busyAt(timeline, next, holdMs)) {
    const upcoming = nextStartAfter(timeline, t);
    if (upcoming != null && upcoming > next) next = upcoming;
  }
  return Math.min(next, timeline.end + holdMs);
}

/** Moving now, counting only live paths (not fading ones). */
function liveCount(timeline, t) {
  let n = 0;
  for (const e of timeline.entries) {
    if (e.start > t) break;
    if (t <= e.end) n++;
  }
  return n;
}

// ── end replay ──

async function signPath(hass, path, expires) {
  try {
    const result = await hass.callWS({ type: 'auth/sign_path', path, expires });
    return result.path;
  } catch {
    return null;
  }
}

const STYLE = `
  ha-card { padding: 12px 16px 16px; }
  .title { font-size: 1.2em; font-weight: 500; margin-bottom: 8px; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: end; margin-bottom: 8px; }
  .field { display: flex; flex-direction: column; gap: 2px; font-size: 0.8em; color: var(--secondary-text-color); }
  select {
    font: inherit; font-size: 1.15em; padding: 4px 6px; border-radius: 6px; max-width: 14em;
    color: var(--primary-text-color); background: var(--card-background-color);
    border: 1px solid var(--divider-color);
  }
  .toggles { display: flex; gap: 12px; font-size: 0.9em; padding-bottom: 4px; }
  .toggles label { display: flex; gap: 4px; align-items: center; cursor: pointer; }
  .notice {
    border-left: 4px solid var(--warning-color, #ffa600); padding: 6px 10px; margin: 6px 0;
    background: rgba(255, 166, 0, 0.08); border-radius: 4px; font-size: 0.9em;
  }
  .poses { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
  .pose {
    font: inherit; font-size: 0.9em; padding: 3px 10px; border-radius: 14px; cursor: pointer;
    border: 1px solid var(--primary-color); background: transparent; color: var(--primary-color);
  }
  .pose[aria-pressed="true"] { background: var(--primary-color); color: var(--text-primary-color, #fff); }
  .summary { font-size: 0.9em; color: var(--secondary-text-color); margin: 4px 0 8px; }
  .stage { position: relative; width: 100%; aspect-ratio: 16 / 9; background: #111; border-radius: 6px; overflow: hidden; }
  .stage img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: fill; filter: brightness(0.6) saturate(0.7); }
  .stage canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
  .tooltip {
    position: absolute; pointer-events: none; white-space: nowrap; z-index: 1;
    background: rgba(0, 0, 0, 0.8); color: #fff; font-size: 12px; padding: 3px 7px; border-radius: 4px;
  }
  .legend { display: flex; flex-wrap: wrap; gap: 4px 16px; font-size: 0.8em; color: var(--secondary-text-color); margin-top: 6px; }
  .legend span { display: inline-flex; align-items: center; gap: 6px; }
  .bar { display: inline-block; width: 60px; height: 8px; border-radius: 4px; }
  .bar.heat { background: linear-gradient(90deg, rgba(255,140,40,0.15), rgb(255,200,40)); }
  .bar.paths { background: linear-gradient(90deg, rgb(27,100,190), rgb(204,227,253)); }
  .replay-btn {
    font: inherit; font-size: 0.9em; padding: 3px 10px; border-radius: 14px; cursor: pointer;
    border: 1px solid var(--primary-color); background: transparent; color: var(--primary-color);
  }
  .replay-btn[aria-pressed="true"] { background: var(--primary-color); color: var(--text-primary-color, #fff); }
  .replay { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; }
  .replay[hidden] { display: none; }
  .replay-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; font-size: 0.9em; }
  .replay-row .spacer { flex: 1; }
  .replay-row label { display: flex; gap: 4px; align-items: center; cursor: pointer; }
  .play {
    font: inherit; width: 2.4em; padding: 3px 0; border-radius: 6px; cursor: pointer;
    border: 1px solid var(--primary-color); background: var(--primary-color); color: var(--text-primary-color, #fff);
  }
  .play:disabled { opacity: 0.4; cursor: default; }
  .clock { font-variant-numeric: tabular-nums; font-weight: 500; }
  .moving { color: var(--secondary-text-color); }
  .ticks { width: calc(100% - 16px); height: 8px; margin: 0 8px; border-radius: 3px; background: rgba(127, 127, 127, 0.15); }
  .scrub { width: 100%; margin: 0; accent-color: var(--primary-color); }
  .bar.replay { width: 30px; background: rgb(70, 225, 255); box-shadow: 0 0 5px rgba(70, 225, 255, 0.8); }
  .error { color: var(--error-color); }
  .capped { color: var(--warning-color, #ffa600); margin-top: 2px; }
`;

class PurrviewHeatmapCard extends HTMLElement {
  setConfig(config) {
    if (!config?.entry_id) throw new Error('purrview-heatmap-card: "entry_id" is required');
    this._config = config;
    this._state = {
      labelUuid: config.default_label || null,
      sourceUuid: config.default_source || null,
      rangeKey: RANGES.some((r) => r[0] === config.default_range) ? config.default_range : '7d',
      showHeat: true,
      showPaths: config.show_paths !== false,
      poseKey: null,
      replaySpeed: REPLAY_SPEEDS.includes(Number(config.replay_speed)) ? Number(config.replay_speed) : 60,
      replaySkipQuiet: true,
    };
    if (!this._built) this._build();
    this._els.title.textContent = config.title || 'Location history';
    this._els.range.value = this._state.rangeKey;
    this._els.heatBox.checked = this._state.showHeat;
    this._els.pathsBox.checked = this._state.showPaths;
    this._els.speedSel.value = String(this._state.replaySpeed);
    this._els.skipBox.checked = this._state.replaySkipQuiet;
    if (this._hass) void this._reload();
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first) void this._reload();
  }

  getCardSize() {
    return 7;
  }

  static getConfigElement() {
    return document.createElement('purrview-heatmap-card-editor');
  }

  static async getStubConfig(hass) {
    try {
      const entries = await hass.callWS({ type: 'config_entries/get' });
      const entry = entries.find((e) => e.domain === 'purrview');
      return entry ? { type: 'custom:purrview-heatmap-card', entry_id: entry.entry_id } : { type: 'custom:purrview-heatmap-card' };
    } catch {
      return { type: 'custom:purrview-heatmap-card' };
    }
  }

  connectedCallback() {
    this._resize = this._resize || new ResizeObserver(() => {
      this._renderTicks();
      this._draw();
    });
    if (this._els) {
      this._resize.observe(this._els.stage);
      this._resize.observe(this._els.ticks);
    }
    // A dashboard left open keeps filling in as the watcher flushes.
    this._timer = window.setInterval(() => {
      if (this._hass && document.visibilityState === 'visible') void this._reload();
    }, REFRESH_MS);
  }

  disconnectedCallback() {
    this._stopPlaying();
    this._resize?.disconnect();
    window.clearInterval(this._timer);
  }

  _build() {
    const root = this.attachShadow({ mode: 'open' });
    const style = el('style');
    style.textContent = STYLE;
    const card = el('ha-card');
    const title = el('div', 'title');

    const toolbar = el('div', 'toolbar');
    const field = (text, control) => {
      const f = el('label', 'field');
      f.append(el('span', null, text), control);
      toolbar.appendChild(f);
    };
    const subject = el('select');
    subject.dataset.testid = 'heatmap-subject';
    const camera = el('select');
    camera.dataset.testid = 'heatmap-camera';
    const range = el('select');
    for (const [key, text] of RANGES) range.appendChild(new Option(text, key));
    field('Subject', subject);
    field('Camera', camera);
    field('When', range);
    const toggles = el('div', 'toggles');
    const toggle = (text, checked) => {
      const box = Object.assign(el('input'), { type: 'checkbox', checked });
      const lab = el('label');
      lab.append(box, document.createTextNode(text));
      toggles.appendChild(lab);
      return box;
    };
    const heatBox = toggle('Heatmap', true);
    const pathsBox = toggle('Paths', true);
    const replayBtn = el('button', 'replay-btn', '▶ Replay');
    replayBtn.type = 'button';
    replayBtn.dataset.testid = 'heatmap-replay';
    replayBtn.title = 'Play this range’s paths back in time order';
    replayBtn.setAttribute('aria-pressed', 'false');
    toggles.appendChild(replayBtn);
    toolbar.appendChild(toggles);

    const notices = el('div');
    const summary = el('div', 'summary');
    summary.dataset.testid = 'heatmap-summary';
    const stage = el('div', 'stage');
    const img = el('img');
    img.alt = '';
    img.hidden = true;
    const canvas = el('canvas');
    const tooltip = el('div', 'tooltip');
    tooltip.hidden = true;
    stage.append(img, canvas, tooltip);
    const legend = el('div', 'legend');

    const replayBar = el('div', 'replay');
    replayBar.hidden = true;
    const row = el('div', 'replay-row');
    const playBtn = el('button', 'play', '▶');
    playBtn.type = 'button';
    playBtn.setAttribute('aria-label', 'Play');
    const clockText = el('span', 'clock');
    const movingText = el('span', 'moving');
    const speedSel = el('select');
    speedSel.setAttribute('aria-label', 'Replay speed');
    for (const sp of REPLAY_SPEEDS) speedSel.appendChild(new Option(`${sp}×`, String(sp)));
    speedSel.value = String(this._state.replaySpeed);
    const skipBox = Object.assign(el('input'), { type: 'checkbox', checked: true });
    const skipLabel = el('label');
    skipLabel.append(skipBox, document.createTextNode('Skip quiet time'));
    row.append(playBtn, clockText, movingText, el('span', 'spacer'), speedSel, skipLabel);
    const ticks = el('canvas', 'ticks');
    const scrub = Object.assign(el('input'), { type: 'range', min: '0', max: '0', step: '1000', value: '0' });
    scrub.className = 'scrub';
    scrub.setAttribute('aria-label', 'Replay position');
    replayBar.append(row, ticks, scrub);

    card.append(title, toolbar, notices, summary, stage, replayBar, legend);
    root.append(style, card);
    this._els = {
      title, subject, camera, range, heatBox, pathsBox, notices, summary, stage, img, canvas, tooltip, legend,
      replayBtn, replayBar, playBtn, clockText, movingText, speedSel, skipBox, ticks, scrub,
    };
    this._replay = { open: false, playing: false, t: 0, last: null, raf: null, timeline: buildTimeline([], () => 0) };
    this._heatLayer = null;
    this._built = true;
    this._rows = [];
    this._labels = new Map();
    this._sources = new Map();
    this._heat = null;
    this._paths = [];
    this._seq = 0;

    subject.addEventListener('change', () => {
      this._state.labelUuid = subject.value || null;
      this._state.poseKey = null;
      this._fillCameras();
      void this._load();
    });
    camera.addEventListener('change', () => {
      this._state.sourceUuid = camera.value || null;
      this._state.poseKey = null;
      void this._load();
    });
    range.addEventListener('change', () => {
      this._state.rangeKey = range.value;
      void this._reload();
    });
    heatBox.addEventListener('change', () => {
      this._state.showHeat = heatBox.checked;
      this._renderLegend();
      this._draw();
    });
    pathsBox.addEventListener('change', () => {
      this._state.showPaths = pathsBox.checked;
      if (this._replay.open) {
        this._renderLegend();
        this._draw();
        return;
      }
      void this._load();
    });
    replayBtn.addEventListener('click', () => {
      const open = !this._replay.open;
      this._setReplayOpen(open);
      if (open && !this._paths.length && !this._state.showPaths) {
        void this._load().then(() => this._renderTicks());
      } else {
        this._renderTicks();
        this._updateReplayUi();
        this._renderLegend();
        this._draw();
      }
    });
    playBtn.addEventListener('click', () => (this._replay.playing ? this._stopPlaying() : this._play()));
    scrub.addEventListener('input', () => {
      this._replay.t = this._replay.timeline.start + Number(scrub.value);
      this._replay.last = null;
      this._updateReplayUi();
      this._draw();
    });
    speedSel.addEventListener('change', () => {
      this._state.replaySpeed = Number(speedSel.value);
    });
    skipBox.addEventListener('change', () => {
      this._state.replaySkipQuiet = skipBox.checked;
    });
    canvas.addEventListener('mousemove', (e) => this._hover(e));
    canvas.addEventListener('mouseleave', () => {
      tooltip.hidden = true;
      if (this._hoverPath) {
        this._hoverPath = null;
        this._draw();
      }
    });
  }

  _range() {
    const days = RANGES.find((r) => r[0] === this._state.rangeKey)?.[2] || 7;
    const end = new Date();
    return { start: new Date(end.getTime() - days * DAY_MS), end };
  }

  _query(extra = {}) {
    const { start, end } = this._range();
    const params = new URLSearchParams({ start: start.toISOString(), end: end.toISOString(), ...extra });
    return params.toString();
  }

  async _reload() {
    if (!this._hass || !this._config) return;
    try {
      const data = await this._hass.callApi('GET', `purrview/${this._config.entry_id}/presence-overview?${this._query()}`);
      this._rows = data.rows || [];
      this._labels = new Map((data.labels || []).map((l) => [l.uuid, l]));
      this._sources = new Map((data.sources || []).map((s) => [s.uuid, s]));
    } catch (err) {
      this._els.summary.innerHTML = '';
      this._els.summary.appendChild(el('span', 'error', `Could not reach PurrView: ${errorText(err)}`));
      return;
    }
    this._fillSubjects();
    this._fillCameras();
    await this._load();
  }

  _fillSubjects() {
    const { subject } = this._els;
    const options = subjectOptions(this._rows, this._labels);
    const configured = this._state.labelUuid;
    if (configured && !options.some((o) => o.uuid === configured)) {
      options.unshift({ uuid: configured, name: this._labels.get(configured)?.name || configured, depth: 0 });
    }
    subject.innerHTML = '';
    if (!options.length) subject.appendChild(new Option('No subjects recorded', ''));
    for (const o of options) subject.appendChild(new Option(`${'  '.repeat(o.depth)}${o.name}`, o.uuid));
    if (!configured) {
      const best = [...this._rows].sort((a, b) => b.totalS - a.totalS)[0];
      this._state.labelUuid = best?.labelUuid || null;
    }
    subject.value = this._state.labelUuid || '';
  }

  _fillCameras() {
    const { camera } = this._els;
    const seconds = this._state.labelUuid ? secondsByCamera(this._rows, this._labels, this._state.labelUuid) : new Map();
    const cams = [...this._sources.values()].sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    cams.sort((a, b) => (seconds.get(b.uuid) || 0) - (seconds.get(a.uuid) || 0));
    camera.innerHTML = '';
    for (const c of cams) {
      const s = seconds.get(c.uuid);
      camera.appendChild(new Option(s ? `${c.name} · ${formatDuration(s)}` : c.name, c.uuid));
    }
    const current = this._state.sourceUuid;
    const keep = current && this._sources.has(current) && (seconds.get(current) || !seconds.size || current === this._config.default_source);
    if (!keep) this._state.sourceUuid = cams[0]?.uuid || null;
    camera.value = this._state.sourceUuid || '';
  }

  async _load() {
    const seq = ++this._seq;
    const { summary } = this._els;
    this._heat = null;
    this._paths = [];
    if (!this._state.labelUuid || !this._state.sourceUuid) {
      this._resetTimeline();
      summary.textContent = this._rows.length
        ? 'Choose a subject and a camera.'
        : 'No location history yet. Pick subjects under a PurrView watcher’s “Location history” setting.';
      this._renderNotices([]);
      this._showFrame(null);
      this._renderLegend();
      this._draw();
      return;
    }
    const base = `purrview/${this._config.entry_id}`;
    const q = this._query({ source_uuid: this._state.sourceUuid, label_uuid: this._state.labelUuid, include_descendants: 'true' });
    summary.textContent = 'Loading…';
    let heatRes;
    let pathRes;
    try {
      [heatRes, pathRes] = await Promise.all([
        this._hass.callApi('GET', `${base}/presence-heatmap?${q}`),
        this._state.showPaths || this._replay.open
          ? this._hass.callApi('GET', `${base}/presence-paths?${q}&limit=${PATH_LIMIT}`)
          : { paths: [] },
      ]);
    } catch (err) {
      if (seq !== this._seq) return;
      this._stopPlaying();
      this._resetTimeline();
      this._renderLegend();
      this._draw();
      summary.innerHTML = '';
      summary.appendChild(el('span', 'error', `Could not load location history: ${errorText(err)}`));
      return;
    }
    if (seq !== this._seq) return;

    const poses = heatRes.poses || [];
    const segments = heatRes.segments || [];
    const withData = new Set(segments.map((s) => s.poseUuid || ''));
    for (const p of pathRes.paths || []) withData.add(p.poseUuid || '');
    const positions = positionsFor(poses, withData);
    if (!positions.some((p) => p.key === this._state.poseKey)) this._state.poseKey = defaultPosition(positions, withData);
    const key = this._state.poseKey ?? '';
    const segment = segments.find((s) => (s.poseUuid || '') === key);
    if (segment) {
      const grid = decodeGrid(segment.gridB64);
      this._heat = { grid, w: segment.gridW, h: segment.gridH, max: heatScale(grid), total: segment.totalS };
    }
    this._paths = (pathRes.paths || []).filter((p) => (p.poseUuid || '') === key);
    this._resetTimeline();
    // Backfilled history has no frame of its own; the newest view is the best guess.
    this._showFrame(poses.find((p) => p.uuid === key) || poses[poses.length - 1] || null);
    this._renderNotices(positions);

    const labelName = this._labels.get(this._state.labelUuid)?.name || 'Subject';
    const camName = this._sources.get(this._state.sourceUuid)?.name || 'this camera';
    if (!this._heat && !this._paths.length) {
      summary.textContent = `No location history for ${labelName} on ${camName} in this range.`;
    } else {
      const bits = [this._heat ? `${labelName} on ${camName}: ${formatDuration(this._heat.total)} seen` : `${labelName} on ${camName}`];
      if (this._state.showPaths || this._replay.open) {
        const n = this._paths.length;
        bits.push(`${n} path${n === 1 ? '' : 's'}`);
      }
      summary.textContent = bits.join(' · ');
      const all = pathRes.paths || [];
      if ((this._state.showPaths || this._replay.open) && all.length >= PATH_LIMIT) {
        const oldest = parseDate(all[all.length - 1].startedAt);
        const note = el('div', 'capped', `Showing only the newest ${PATH_LIMIT} paths, since ${when(oldest)}. Pick a shorter range to see older ones.`);
        note.dataset.testid = 'heatmap-paths-capped';
        summary.appendChild(note);
      }
    }
    this._renderLegend();
    this._draw();
  }

  async _showFrame(pose) {
    const token = (this._frameSeq = (this._frameSeq || 0) + 1);
    const { img, stage } = this._els;
    const ref = pose?.refs?.find((r) => r.regime === 'day') || pose?.refs?.[0];
    stage.style.aspectRatio = ref ? `${ref.width || 16} / ${ref.height || 9}` : '16 / 9';
    if (!ref) {
      img.hidden = true;
      img.removeAttribute('src');
      return;
    }
    const signed = await signPath(this._hass, `/api/purrview/${this._config.entry_id}/pose-ref/${pose.uuid}`, 300);
    if (token !== this._frameSeq) return;
    if (!signed) {
      img.hidden = true;
      return;
    }
    img.src = signed;
    img.hidden = false;
  }

  _renderNotices(positions) {
    const { notices } = this._els;
    notices.innerHTML = '';
    if (positions.length <= 1) return;
    const box = el('div', 'notice');
    box.dataset.testid = 'heatmap-moved-warning';
    const moves = positions.filter((p) => p.moved).map((p) => when(parseDate(p.pose.startedAt)));
    const parts = [];
    if (moves.length) parts.push(`This camera moved during this range (${moves.join(', ')}).`);
    if (positions.some((p) => p.unverified)) parts.push('Some history was recovered from saved clips.');
    box.appendChild(el('div', null, `⚠ ${parts.join(' ')} Each camera position is shown on its own:`));
    const chips = el('div', 'poses');
    for (const position of positions) {
      const chip = el('button', 'pose', position.text);
      chip.type = 'button';
      chip.dataset.testid = 'heatmap-pose';
      chip.setAttribute('aria-pressed', String(position.key === (this._state.poseKey ?? '')));
      chip.addEventListener('click', () => {
        this._state.poseKey = position.key;
        void this._load();
      });
      chips.appendChild(chip);
    }
    box.appendChild(chips);
    notices.appendChild(box);
  }

  _renderLegend() {
    const { legend } = this._els;
    legend.innerHTML = '';
    if (this._state.showHeat && this._heat) {
      const item = el('span');
      item.append('Less time', el('span', 'bar heat'), `More (${formatDuration(this._heat.max)}+ in one spot)`);
      legend.appendChild(item);
    }
    if (this._replay.open && this._paths.length) {
      const item = el('span');
      item.append(el('span', 'bar replay'), `Moving now · ${this._state.showPaths ? 'other paths faded' : 'turn on Paths to see the rest faded'}`);
      legend.appendChild(item);
    } else if (this._state.showPaths && this._paths.length) {
      const item = el('span');
      item.append('Older path', el('span', 'bar paths'), 'Newer');
      legend.appendChild(item);
    }
  }

  _holdMs() {
    return FADE_REAL_S * 1000 * this._state.replaySpeed;
  }

  _resetTimeline() {
    const r = this._replay;
    r.timeline = buildTimeline(this._paths, (v) => parseDate(v).getTime());
    if (r.t < r.timeline.start || r.t > r.timeline.end) r.t = r.timeline.start;
    this._els.scrub.max = String(Math.max(0, r.timeline.end - r.timeline.start));
    this._renderTicks();
    this._updateReplayUi();
  }

  _renderTicks() {
    const { ticks } = this._els;
    const rect = ticks.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    ticks.width = Math.max(1, Math.round(rect.width * dpr));
    ticks.height = Math.max(1, Math.round(rect.height * dpr));
    const ctx = ticks.getContext('2d');
    ctx.clearRect(0, 0, ticks.width, ticks.height);
    const { entries, start, end } = this._replay.timeline;
    const span = end - start;
    if (!entries.length || span <= 0) return;
    ctx.fillStyle = `rgba(${PATH_OLD.join(',')},0.85)`;
    for (const e of entries) {
      const x0 = ((e.start - start) / span) * ticks.width;
      const x1 = ((e.end - start) / span) * ticks.width;
      ctx.fillRect(x0, 0, Math.max(dpr, x1 - x0), ticks.height);
    }
  }

  _updateReplayUi() {
    const r = this._replay;
    const { playBtn, scrub, clockText, movingText } = this._els;
    const has = r.timeline.entries.length > 0;
    playBtn.disabled = scrub.disabled = !has;
    playBtn.textContent = r.playing ? '❚❚' : '▶';
    playBtn.setAttribute('aria-label', r.playing ? 'Pause' : 'Play');
    scrub.value = String(Math.max(0, r.t - r.timeline.start));
    clockText.textContent = has ? clock(new Date(r.t)) : 'No paths to replay in this range';
    const n = has ? liveCount(r.timeline, r.t) : 0;
    movingText.textContent = has ? (n ? `${n} moving` : 'nothing moving') : '';
  }

  _setReplayOpen(open) {
    const { replayBar, replayBtn } = this._els;
    this._replay.open = open;
    replayBar.hidden = !open;
    replayBtn.setAttribute('aria-pressed', String(open));
    replayBtn.textContent = open ? '■ Stop replay' : '▶ Replay';
    this._hoverPath = null;
    if (!open) this._stopPlaying();
  }

  _stopPlaying() {
    const r = this._replay;
    if (!r) return;
    r.playing = false;
    r.last = null;
    if (r.raf != null) cancelAnimationFrame(r.raf);
    r.raf = null;
    this._updateReplayUi();
  }

  _play() {
    const r = this._replay;
    if (!r.timeline.entries.length) return;
    if (r.t >= r.timeline.end) r.t = r.timeline.start;
    r.playing = true;
    r.last = null;
    this._updateReplayUi();
    if (r.raf == null) r.raf = requestAnimationFrame((now) => this._tick(now));
  }

  _tick(now) {
    const r = this._replay;
    r.raf = null;
    if (!r.playing || !this.isConnected) {
      r.playing = false;
      return;
    }
    // Capped so a backgrounded tab doesn't leap hours on return.
    const dt = r.last == null ? 0 : Math.min(100, now - r.last);
    r.last = now;
    const hold = this._holdMs();
    r.t = advance(r.timeline, r.t, dt * this._state.replaySpeed, { skipQuiet: this._state.replaySkipQuiet, holdMs: hold });
    if (r.t >= r.timeline.end + hold) {
      r.t = r.timeline.end;
      this._stopPlaying();
      this._draw();
      return;
    }
    this._updateReplayUi();
    this._draw();
    r.raf = requestAnimationFrame((n) => this._tick(n));
  }

  _geometry() {
    const { stage, canvas } = this._els;
    const rect = stage.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    return { w, h, dpr };
  }

  _draw() {
    if (!this._els) return;
    const { w, h, dpr } = this._geometry();
    const ctx = this._els.canvas.getContext('2d');
    ctx.clearRect(0, 0, w, h);
    const heat = this._heat;
    if (this._state.showHeat && heat && heat.max > 0) ctx.drawImage(this._heatCanvas(w, h), 0, 0);
    if (this._replay.open) {
      this._drawReplay(ctx, w, h, dpr);
      return;
    }
    if (this._state.showPaths && this._paths.length) {
      const n = this._paths.length;
      // Oldest first, so newer paths are drawn on top.
      [...this._paths].reverse().forEach((p, i) => {
        const pts = p.points.map(([, x, y]) => [x * w, y * h]);
        if (pts.length < 2) return;
        const t = n === 1 ? 1 : i / (n - 1);
        const highlighted = this._hoverPath === p;
        const [r, g, b] = highlighted ? [255, 255, 255] : mix(PATH_OLD, PATH_NEW, t);
        ctx.save();
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.strokeStyle = `rgba(${r},${g},${b},${highlighted ? 1 : 0.45 + 0.5 * t})`;
        ctx.fillStyle = ctx.strokeStyle;
        ctx.lineWidth = (highlighted ? 4 : 2) * dpr;
        ctx.beginPath();
        pts.forEach(([x, y], k) => (k === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(pts[0][0], pts[0][1], 3 * dpr, 0, Math.PI * 2);
        ctx.fill();
        const [ex, ey] = pts[pts.length - 1];
        ctx.beginPath();
        ctx.arc(ex, ey, 4.5 * dpr, 0, Math.PI * 2);
        ctx.lineWidth = 2 * dpr;
        ctx.stroke();
        ctx.restore();
      });
    }
  }

  _heatCanvas(w, h) {
    const heat = this._heat;
    const cached = this._heatLayer;
    if (cached && cached.heat === heat && cached.w === w && cached.h === h) return cached.canvas;
    const layer = document.createElement('canvas');
    layer.width = w;
    layer.height = h;
    const ctx = layer.getContext('2d');
    const off = document.createElement('canvas');
    off.width = heat.w;
    off.height = heat.h;
    const octx = off.getContext('2d');
    const image = octx.createImageData(heat.w, heat.h);
    for (let i = 0; i < heat.grid.length; i++) {
      const v = Math.min(1, heat.grid[i] / heat.max);
      if (v <= 0) continue;
      // Square root: dwell time is heavily skewed, and linear alpha hides all but the bed.
      const a = Math.sqrt(v);
      image.data[i * 4] = HEAT_RGB[0];
      image.data[i * 4 + 1] = Math.round(HEAT_RGB[1] + (230 - HEAT_RGB[1]) * a * 0.6);
      image.data[i * 4 + 2] = HEAT_RGB[2];
      image.data[i * 4 + 3] = Math.round(40 + 200 * a);
    }
    octx.putImageData(image, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.filter = `blur(${Math.round((w / heat.w) * 0.7)}px)`;
    ctx.drawImage(off, 0, 0, w, h);
    this._heatLayer = { canvas: layer, w, h, heat };
    return layer;
  }

  _drawReplay(ctx, w, h, dpr) {
    const r = this._replay;
    const hold = this._holdMs();
    const quiet = [];
    const fading = [];
    const live = [];
    for (const e of r.timeline.entries) {
      const ph = phaseAt(e, r.t, hold);
      if (ph.phase === 'live') live.push(e);
      else if (ph.phase === 'fading') fading.push([e, ph.f]);
      else if (this._state.showPaths) quiet.push([e, ph.phase === 'done' ? 0.3 : 0.14]);
    }
    const scaled = (pts) => pts.map(([x, y]) => [x * w, y * h]);
    const full = (e) => scaled(e.path.points.map(([, x, y]) => [x, y]));
    const stroke = (pts, rgba, width) => {
      ctx.strokeStyle = rgba;
      ctx.lineWidth = width;
      ctx.beginPath();
      pts.forEach(([x, y], k) => (k === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
      ctx.stroke();
    };
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (const [e, a] of quiet) stroke(full(e), `rgba(${QUIET_RGB.join(',')},${a})`, 1.5 * dpr);
    for (const [e, f] of fading) {
      const [cr, cg, cb] = mix(LIVE_RGB, QUIET_RGB, f);
      const a = 0.95 - (this._state.showPaths ? 0.65 : 0.95) * f;
      const highlighted = this._hoverPath === e.path;
      stroke(full(e), highlighted ? 'rgba(255,255,255,1)' : `rgba(${cr},${cg},${cb},${a})`, (highlighted ? 4 : 3 - f) * dpr);
    }
    for (const e of live) {
      const pts = scaled(pointsUntil(e, r.t));
      if (!pts.length) continue;
      const highlighted = this._hoverPath === e.path;
      ctx.shadowColor = `rgba(${LIVE_RGB.join(',')},0.8)`;
      ctx.shadowBlur = 8 * dpr;
      if (pts.length > 1) {
        stroke(pts, highlighted ? 'rgba(255,255,255,1)' : `rgba(${LIVE_RGB.join(',')},1)`, (highlighted ? 4 : 3) * dpr);
      }
      const [hx, hy] = pts[pts.length - 1];
      ctx.beginPath();
      ctx.arc(hx, hy, 6 * dpr, 0, Math.PI * 2);
      ctx.fillStyle = '#fff';
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.lineWidth = 2.5 * dpr;
      ctx.strokeStyle = `rgba(${LIVE_RGB.join(',')},1)`;
      ctx.stroke();
    }
    ctx.restore();
  }

  /** Paths the pointer can pick: all of them, or during replay only the highlighted ones. */
  _hittablePaths() {
    const r = this._replay;
    if (!r.open) return this._state.showPaths ? this._paths : [];
    const hold = this._holdMs();
    return r.timeline.entries.filter((e) => ['live', 'fading'].includes(phaseAt(e, r.t, hold).phase)).map((e) => e.path);
  }

  _nearestPath(px, py, w, h, radius) {
    let best = null;
    let bestD = radius;
    for (const p of this._hittablePaths()) {
      const pts = p.points.map(([, x, y]) => [x * w, y * h]);
      for (let k = 1; k < pts.length; k++) {
        const [ax, ay] = pts[k - 1];
        const [bx, by] = pts[k];
        const dx = bx - ax;
        const dy = by - ay;
        const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
        const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
        if (d < bestD) {
          bestD = d;
          best = p;
        }
      }
    }
    return best;
  }

  _hover(e) {
    const { canvas, tooltip } = this._els;
    const rect = canvas.getBoundingClientRect();
    const { w, h, dpr } = this._geometry();
    const px = (e.clientX - rect.left) * dpr;
    const py = (e.clientY - rect.top) * dpr;
    const found = this._nearestPath(px, py, w, h, 10 * dpr);
    if (found !== this._hoverPath) {
      this._hoverPath = found;
      this._draw();
    }
    let text = null;
    if (found) {
      const start = parseDate(found.startedAt);
      const end = parseDate(found.endedAt);
      const name = found.labelName || this._labels.get(found.labelUuid)?.name;
      text = [name, when(start), formatDuration((end - start) / 1000)].filter(Boolean).join(' · ');
    } else if (this._state.showHeat && this._heat) {
      const heat = this._heat;
      const col = Math.min(heat.w - 1, Math.floor((px / w) * heat.w));
      const row = Math.min(heat.h - 1, Math.floor((py / h) * heat.h));
      const seconds = heat.grid[row * heat.w + col];
      if (seconds > 0) text = `About ${formatDuration(seconds)} here`;
    }
    tooltip.hidden = !text;
    if (text) {
      tooltip.textContent = text;
      const x = e.clientX - rect.left;
      // Flip to the left near the right edge so the tooltip stays inside the card.
      tooltip.style.left = x > rect.width * 0.6 ? '' : `${x + 12}px`;
      tooltip.style.right = x > rect.width * 0.6 ? `${rect.width - x + 12}px` : '';
      tooltip.style.top = `${e.clientY - rect.top + 12}px`;
    }
  }
}

customElements.define('purrview-heatmap-card', PurrviewHeatmapCard);

const EDITOR_STYLE = `
  .row { display: flex; flex-direction: column; gap: 4px; margin-bottom: 12px; }
  .row label.inline { flex-direction: row; display: flex; gap: 6px; align-items: center; }
  input[type="text"], select {
    font: inherit; padding: 6px; border-radius: 4px;
    color: var(--primary-text-color); background: var(--card-background-color);
    border: 1px solid var(--divider-color);
  }
`;

/** Entry picker, title, and default subject/camera/range picked by name. */
class PurrviewHeatmapCardEditor extends HTMLElement {
  setConfig(config) {
    this._config = { ...config };
    if (this._built) {
      this._sync();
      void this._maybeLoadOptions();
    }
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._built) {
      this._build();
      this._sync();
    }
    this._els.entrySelector.hass = hass;
    void this._maybeLoadOptions();
  }

  _build() {
    const root = this.attachShadow({ mode: 'open' });
    const style = el('style');
    style.textContent = EDITOR_STYLE;
    const row = (text, control) => {
      const r = el('div', 'row');
      r.append(el('label', null, text), control);
      root.appendChild(r);
    };
    root.appendChild(style);

    const entrySelector = document.createElement('ha-selector');
    entrySelector.selector = { config_entry: { integration: 'purrview' } };
    entrySelector.addEventListener('value-changed', (ev) => {
      ev.stopPropagation();
      this._optionsFor = undefined;
      this._options = { subjects: [], sources: [] };
      this._update({ entry_id: ev.detail.value });
      void this._maybeLoadOptions();
    });
    row('PurrView instance', entrySelector);

    const titleInput = Object.assign(el('input'), { type: 'text', placeholder: 'Location history' });
    titleInput.addEventListener('change', () => this._update({ title: titleInput.value || undefined }));
    row('Title (optional)', titleInput);

    const labelSelect = el('select');
    labelSelect.addEventListener('change', () => this._update({ default_label: labelSelect.value || undefined }));
    row('Default subject', labelSelect);

    const sourceSelect = el('select');
    sourceSelect.addEventListener('change', () => this._update({ default_source: sourceSelect.value || undefined }));
    row('Default camera', sourceSelect);

    const rangeSelect = el('select');
    for (const [key, text] of RANGES) rangeSelect.appendChild(new Option(text, key));
    rangeSelect.addEventListener('change', () => {
      this._update({ default_range: rangeSelect.value === '7d' ? undefined : rangeSelect.value });
    });
    row('Default range', rangeSelect);

    const pathsToggle = Object.assign(el('input'), { type: 'checkbox' });
    pathsToggle.addEventListener('change', () => this._update({ show_paths: pathsToggle.checked ? undefined : false }));
    const pathsLabel = el('label', 'inline');
    pathsLabel.append(pathsToggle, document.createTextNode('Show paths'));
    const pathsRow = el('div', 'row');
    pathsRow.appendChild(pathsLabel);
    root.appendChild(pathsRow);

    this._els = { entrySelector, titleInput, labelSelect, sourceSelect, rangeSelect, pathsToggle };
    this._options = { subjects: [], sources: [] };
    this._built = true;
  }

  async _maybeLoadOptions() {
    const entryId = this._config?.entry_id;
    if (!entryId || !this._hass || this._optionsFor === entryId || this._loadingFor === entryId) return;
    if (this._failedFor === entryId && Date.now() - this._failedAt < OPTIONS_RETRY_MS) return;
    this._loadingFor = entryId;
    const end = new Date();
    const start = new Date(end.getTime() - 90 * DAY_MS);
    try {
      const data = await this._hass.callApi(
        'GET',
        `purrview/${entryId}/presence-overview?start=${encodeURIComponent(start.toISOString())}&end=${encodeURIComponent(end.toISOString())}`
      );
      if (this._config?.entry_id !== entryId) return;
      const labels = new Map((data.labels || []).map((l) => [l.uuid, l]));
      this._options = {
        subjects: subjectOptions(data.rows || [], labels),
        sources: [...(data.sources || [])].sort((a, b) => (a.name || '').localeCompare(b.name || '')),
      };
      this._optionsFor = entryId;
    } catch {
      if (this._config?.entry_id !== entryId) return;
      this._options = { subjects: [], sources: [] };
      this._failedFor = entryId;
      this._failedAt = Date.now();
    } finally {
      if (this._loadingFor === entryId) this._loadingFor = undefined;
    }
    this._sync();
  }

  _sync() {
    const { titleInput, labelSelect, sourceSelect, rangeSelect, pathsToggle, entrySelector } = this._els;
    entrySelector.value = this._config?.entry_id;
    if (this.shadowRoot.activeElement !== titleInput) titleInput.value = this._config?.title || '';
    const fill = (select, items, auto, value, text) => {
      select.innerHTML = '';
      select.appendChild(new Option(auto, ''));
      for (const item of items) select.appendChild(new Option(text(item), item.uuid));
      if (value && !items.some((i) => i.uuid === value)) select.appendChild(new Option(value, value));
      select.value = value || '';
    };
    fill(labelSelect, this._options.subjects, 'Most seen', this._config?.default_label, (o) => `${'  '.repeat(o.depth)}${o.name}`);
    fill(sourceSelect, this._options.sources, 'Busiest for the subject', this._config?.default_source, (s) => s.name);
    rangeSelect.value = this._config?.default_range || '7d';
    pathsToggle.checked = this._config?.show_paths !== false;
  }

  _update(patch) {
    this._config = { ...this._config, ...patch };
    for (const key of Object.keys(this._config)) {
      if (this._config[key] === undefined) delete this._config[key];
    }
    this.dispatchEvent(new CustomEvent('config-changed', { detail: { config: this._config }, bubbles: true, composed: true }));
  }
}

customElements.define('purrview-heatmap-card-editor', PurrviewHeatmapCardEditor);

window.customCards = window.customCards || [];
window.customCards.push({
  type: 'purrview-heatmap-card',
  name: 'PurrView Location History',
  description: 'Heatmap and paths of where a subject spends its time on a camera.',
});
