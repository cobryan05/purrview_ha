"""The heatmap card's backend: presence-overview/-heatmap/-paths, and the camera
reference frame it draws over (proxy.py's `pose-ref` kind).

A real PurrViewClient against aioclient_mock, not a MagicMock, so the upstream path and
query each view produces are what is checked.
"""

from urllib.parse import parse_qs

import pytest
from aiohttp import ClientConnectionError

from homeassistant.setup import async_setup_component

from custom_components.purrview.presence import (
    PurrViewPresenceHeatmapView,
    PurrViewPresenceOverviewView,
    PurrViewPresencePathsView,
)
from custom_components.purrview.api import PurrViewClient
from custom_components.purrview.const import DOMAIN
from custom_components.purrview.proxy import PurrViewMediaProxyView

BASE = "http://192.168.1.50:7999"
RANGE = "start=2026-12-01T00:00:00Z&end=2026-12-08T00:00:00Z"
ONE_SUBJECT = f"source_uuid=cam-1&label_uuid=mina&{RANGE}"


async def _register(hass):
    await async_setup_component(hass, "http", {})
    hass.data[DOMAIN] = {"entry-1": PurrViewClient(hass, host="192.168.1.50", port=7999)}
    # The order __init__.py uses: the media proxy first, so a presence path it could
    # claim as `{kind}/{uuid}` would be swallowed here exactly as in production.
    for view in (PurrViewMediaProxyView, PurrViewPresenceOverviewView, PurrViewPresenceHeatmapView, PurrViewPresencePathsView):
        hass.http.register_view(view(hass))


def _sent_query(aioclient_mock) -> dict:
    _, url, _, _ = aioclient_mock.mock_calls[-1]
    return parse_qs(url.query_string)


class TestHeatmapAndPaths:
    async def test_heatmap_answers_with_segments_and_positions(self, hass, hass_client, aioclient_mock):
        await _register(hass)
        aioclient_mock.get(
            f"{BASE}/api/presence/heatmap",
            json={"status": "success", "segments": [{"poseUuid": "p1", "totalS": 60}], "poses": [{"uuid": "p1"}]},
        )
        client = await hass_client()

        resp = await client.get(f"/api/purrview/entry-1/presence-heatmap?{ONE_SUBJECT}&include_descendants=false")

        assert resp.status == 200
        assert await resp.json() == {"segments": [{"poseUuid": "p1", "totalS": 60}], "poses": [{"uuid": "p1"}]}
        sent = _sent_query(aioclient_mock)
        assert sent["label_uuid"] == ["mina"]
        assert sent["include_descendants"] == ["false"]

    async def test_paths_forward_only_known_params_and_cap_the_limit(self, hass, hass_client, aioclient_mock):
        await _register(hass)
        aioclient_mock.get(f"{BASE}/api/presence/paths", json={"status": "success", "paths": [], "poses": []})
        client = await hass_client()

        resp = await client.get(f"/api/purrview/entry-1/presence-paths?{ONE_SUBJECT}&limit=999999&debug=1")

        assert resp.status == 200
        sent = _sent_query(aioclient_mock)
        assert "debug" not in sent
        assert int(sent["limit"][0]) < 999999

    async def test_a_query_without_a_camera_is_refused_before_reaching_purrview(
        self, hass, hass_client, aioclient_mock
    ):
        await _register(hass)
        client = await hass_client()

        resp = await client.get(f"/api/purrview/entry-1/presence-heatmap?label_uuid=mina&{RANGE}")

        assert resp.status == 400
        assert aioclient_mock.call_count == 0

    async def test_a_purrview_failure_is_a_502(self, hass, hass_client, aioclient_mock):
        await _register(hass)
        aioclient_mock.get(f"{BASE}/api/presence/heatmap", json={"status": "failure", "message": "bad range"})
        client = await hass_client()

        resp = await client.get(f"/api/purrview/entry-1/presence-heatmap?{ONE_SUBJECT}")

        assert resp.status == 502


class TestUpstreamUnavailable:
    """PurrView down, or a version without `/api/presence/*`: a 502 the card can report,
    not a 500 with a traceback on every refresh."""

    @pytest.mark.parametrize(
        ("route", "upstream"),
        [
            (f"presence-overview?{RANGE}", "summary"),
            (f"presence-heatmap?{ONE_SUBJECT}", "heatmap"),
            (f"presence-paths?{ONE_SUBJECT}", "paths"),
        ],
    )
    @pytest.mark.parametrize("failure", [{"status": 404}, {"exc": ClientConnectionError()}, {"exc": TimeoutError()}])
    async def test_is_a_502(self, hass, hass_client, aioclient_mock, route, upstream, failure):
        await _register(hass)
        aioclient_mock.get(f"{BASE}/api/presence/{upstream}", **failure)
        client = await hass_client()

        resp = await client.get(f"/api/purrview/entry-1/{route}")

        assert resp.status == 502


class TestOverview:
    async def test_an_unreadable_label_tree_still_lists_what_was_seen(self, hass, hass_client, aioclient_mock):
        await _register(hass)
        rows = [{"sourceUuid": "cam-1", "labelUuid": "mina", "totalS": 3600}]
        aioclient_mock.get(f"{BASE}/api/presence/summary", json={"status": "success", "rows": rows})
        aioclient_mock.get(f"{BASE}/api/sources/get", json={"status": "success", "sources": {"cam-1": {"name": "Deck"}}})
        aioclient_mock.get(f"{BASE}/api/labels", status=500)
        client = await hass_client()

        resp = await client.get(f"/api/purrview/entry-1/presence-overview?{RANGE}")

        assert resp.status == 200
        body = await resp.json()
        assert body == {"rows": rows, "labels": [], "sources": [{"uuid": "cam-1", "name": "Deck"}]}


class TestReferenceFrame:
    async def test_the_camera_frame_streams_through_the_media_proxy(self, hass, hass_client, aioclient_mock):
        await _register(hass)
        aioclient_mock.get(
            f"{BASE}/api/presence/poses/p1/ref", content=b"\xff\xd8jpeg", headers={"Content-Type": "image/jpeg"}
        )
        client = await hass_client()

        resp = await client.get("/api/purrview/entry-1/pose-ref/p1")

        assert resp.status == 200
        assert await resp.read() == b"\xff\xd8jpeg"
