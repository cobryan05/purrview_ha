"""Location history (heatmaps and paths) for the heatmap Lovelace card.

Route names are `presence-<what>`, one path segment, not `presence/<what>`: proxy.py's
`/api/purrview/{entry_id}/{kind}/{uuid}` is registered first and would claim any
three-segment path here as an unknown media kind.
"""

from __future__ import annotations

from aiohttp import ClientError, web
from homeassistant.components.http import HomeAssistantView
from homeassistant.core import HomeAssistant

from .api import PurrViewApiError, configured_clients

#: Forwarded to PurrView. An allowlist, like events.py's: this view carries only HA's auth.
_QUERY_PARAMS = ("source_uuid", "label_uuid", "start", "end", "include_descendants")
_MAX_PATHS = 1000


def _client_or_404(hass: HomeAssistant, entry_id: str):
    client = configured_clients(hass).get(entry_id)
    if client is None:
        raise web.HTTPNotFound(reason="Unknown PurrView config entry")
    return client


def _filters(query, required: tuple[str, ...]) -> dict:
    missing = [key for key in required if not query.get(key)]
    if missing:
        raise web.HTTPBadRequest(reason=f"Missing {', '.join(missing)}")
    return {key: query[key] for key in _QUERY_PARAMS if query.get(key)}


class PurrViewPresenceOverviewView(HomeAssistantView):
    """`GET /api/purrview/{entry_id}/presence-overview?start=&end=` -> `{rows, labels, sources}`.

    Everything the card's pickers need in one round trip: which subject was seen on which
    camera for how long, plus the label tree and camera names to show them by name.
    """

    url = "/api/purrview/{entry_id}/presence-overview"
    name = "api:purrview:presence-overview"
    requires_auth = True

    def __init__(self, hass: HomeAssistant) -> None:
        self._hass = hass

    async def get(self, request: web.Request, entry_id: str) -> web.Response:
        client = _client_or_404(self._hass, entry_id)
        filters = _filters(request.query, ("start", "end"))
        try:
            rows = await client.presence_summary(start=filters["start"], end=filters["end"])
            sources = await client.list_sources()
        except (PurrViewApiError, ClientError, TimeoutError) as err:
            raise web.HTTPBadGateway(reason=str(err)) from err
        # Names only; without the tree the card lists subjects flat.
        try:
            labels = await client.list_labels()
        except (PurrViewApiError, ClientError, TimeoutError):
            labels = []
        return self.json({"rows": rows, "labels": labels, "sources": sources})


class PurrViewPresenceHeatmapView(HomeAssistantView):
    """`GET /api/purrview/{entry_id}/presence-heatmap` -> `{segments, poses}`."""

    url = "/api/purrview/{entry_id}/presence-heatmap"
    name = "api:purrview:presence-heatmap"
    requires_auth = True

    def __init__(self, hass: HomeAssistant) -> None:
        self._hass = hass

    async def get(self, request: web.Request, entry_id: str) -> web.Response:
        client = _client_or_404(self._hass, entry_id)
        filters = _filters(request.query, ("source_uuid", "label_uuid", "start", "end"))
        try:
            return self.json(await client.presence_heatmap(**filters))
        except (PurrViewApiError, ClientError, TimeoutError) as err:
            raise web.HTTPBadGateway(reason=str(err)) from err


class PurrViewPresencePathsView(HomeAssistantView):
    """`GET /api/purrview/{entry_id}/presence-paths` -> `{paths, poses}`."""

    url = "/api/purrview/{entry_id}/presence-paths"
    name = "api:purrview:presence-paths"
    requires_auth = True

    def __init__(self, hass: HomeAssistant) -> None:
        self._hass = hass

    async def get(self, request: web.Request, entry_id: str) -> web.Response:
        client = _client_or_404(self._hass, entry_id)
        filters = _filters(request.query, ("source_uuid", "label_uuid", "start", "end"))
        try:
            limit = min(_MAX_PATHS, max(1, int(request.query.get("limit", 300))))
        except ValueError as err:
            raise web.HTTPBadRequest(reason="limit must be an integer") from err
        try:
            return self.json(await client.presence_paths(limit=limit, **filters))
        except (PurrViewApiError, ClientError, TimeoutError) as err:
            raise web.HTTPBadGateway(reason=str(err)) from err
