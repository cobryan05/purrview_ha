/**
 * Runs the card's replay helpers and the app's `nvr/activity/replay.js` through one
 * scripted replay and prints both traces as JSON for tests/test_card_replay_mirror.py.
 * Takes the two repo roots as argv.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [cardRepo, appRepo] = process.argv.slice(2);

const CARD = `${cardRepo}/custom_components/purrview/www/purrview-heatmap-card.js`;
const APP = `${appRepo}/apps/image_tagging_server/static/js/app/nvr/activity/replay.js`;

const src = readFileSync(CARD, 'utf8');
const from = src.indexOf('const FADE_REAL_S');
const to = src.indexOf('// ── end replay', from);
if (from < 0 || to < 0) throw new Error('the card replay block is gone - the mirror moved, not diverged');
const names = ['FADE_REAL_S', 'buildTimeline', 'phaseAt', 'pointsUntil', 'busyAt', 'nextStartAfter', 'advance', 'liveCount'];
const cardModule = `${src.slice(from, to)}\nexport { ${names.join(', ')} };`;

const card = await import('data:text/javascript;base64,' + Buffer.from(cardModule).toString('base64'));
const app = await import(pathToFileURL(APP).href);

const MIN = 60_000;
const walk = (startMin, durMin, points) => ({
  startedAt: startMin * MIN,
  endedAt: (startMin + durMin) * MIN,
  points,
});
// Out of order (the API sends newest first), overlapping, a dwell with repeated
// timestamps, a single-point path that must be dropped, and a long quiet gap.
const paths = [
  walk(300, 2, [[0, 0.5, 0.5], [60, 0.6, 0.5], [120, 0.7, 0.4]]),
  walk(10, 5, [[0, 0.1, 0.9], [60, 0.2, 0.8], [60, 0.25, 0.8], [300, 0.4, 0.6]]),
  walk(12, 1, [[0, 0.9, 0.1], [60, 0.8, 0.2]]),
  walk(100, 0, [[0, 0.3, 0.3]]),
];

function trace(m) {
  const tl = m.buildTimeline(paths, (v) => v);
  const hold = m.FADE_REAL_S * 1000 * 60;
  const probes = [0, 10 * MIN, 11 * MIN, 12.5 * MIN, 13 * MIN + 30_000, 16 * MIN, 200 * MIN, 301 * MIN, 400 * MIN];
  let t = tl.start;
  const skipped = [];
  for (let i = 0; i < 12; i++) {
    t = m.advance(tl, t, 45_000, { skipQuiet: true, holdMs: hold });
    skipped.push(t);
  }
  return {
    fade: m.FADE_REAL_S,
    bounds: [tl.start, tl.end, tl.entries.length],
    phases: probes.map((p) => tl.entries.map((e) => m.phaseAt(e, p, hold))),
    points: probes.map((p) => tl.entries.map((e) => m.pointsUntil(e, p))),
    live: probes.map((p) => m.liveCount(tl, p)),
    busy: probes.map((p) => m.busyAt(tl, p, hold)),
    next: probes.map((p) => m.nextStartAfter(tl, p)),
    skipped,
    unskipped: m.advance(tl, 20 * MIN, 45_000, { skipQuiet: false, holdMs: hold }),
  };
}

console.log(JSON.stringify({ card: trace(card), app: trace(app) }));
