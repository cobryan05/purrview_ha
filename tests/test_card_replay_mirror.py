"""The heatmap card's path replay must step through time exactly as the app's does.

The card's replay helpers are a hand-copy of the app's `nvr/activity/replay.js`; the two
repos share no build step, so this runs both over one scripted replay and asserts they
agree, rather than pinning either to literals. Needs node and a sibling app checkout
that has replay.js, and skips without either.
"""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

_REPO = Path(__file__).resolve().parents[1]
_HARNESS = _REPO / "tests" / "js" / "replay_mirror.mjs"
_APP_REPO = Path(__file__).resolve().parents[2] / "whiskerwatcher"
_APP_REPLAY = _APP_REPO / "apps" / "image_tagging_server" / "static" / "js" / "app" / "nvr" / "activity" / "replay.js"

_node = shutil.which("node")

pytestmark = [
    pytest.mark.skipif(_node is None, reason="node is not installed"),
    pytest.mark.skipif(not _APP_REPLAY.is_file(), reason=f"no replay.js in the app checkout at {_APP_REPO}"),
]


@pytest.fixture(scope="module")
def mirror():
    result = subprocess.run(
        [_node, str(_HARNESS), str(_REPO), str(_APP_REPO)],
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


def test_the_card_replays_a_day_the_same_way_as_the_app(mirror):
    assert mirror["card"] == mirror["app"]


def test_the_shared_trace_actually_exercises_replay(mirror):
    """Two copies that both did nothing would agree. Check the trace saw paths go live,
    fade and finish, and that skipping jumped a quiet gap a plain step would not."""
    trace = mirror["app"]
    seen = {p["phase"] for row in trace["phases"] for p in row}
    assert seen == {"upcoming", "live", "fading", "done"}
    steps = [b - a for a, b in zip(trace["skipped"], trace["skipped"][1:])]
    assert max(steps) > 45_000, "skip-quiet never jumped"
    assert trace["unskipped"] == 20 * 60_000 + 45_000
