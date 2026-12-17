<img src="https://raw.githubusercontent.com/cobryan05/purrview_ha/main/custom_components/purrview/brand/icon.png" alt="PurrView" width="128">

# PurrView for Home Assistant

[![HACS Default](https://img.shields.io/badge/HACS-Default-41BDF5.svg)](https://github.com/hacs/integration)
[![GitHub Release](https://img.shields.io/github/v/release/cobryan05/purrview_ha)](https://github.com/cobryan05/purrview_ha/releases)

[PurrView](https://github.com/cobryan05/purrview) watches your cameras, detects
and tracks the things you told it to care about, and records a clip when one of
your rules fires. It already pushes sensors, switches and event entities into
Home Assistant over MQTT, so your automations can hear about all of it. What it
could not do was *show* you any of it. For that you still had to go look at the
app.

This integration is the missing half. It brings the pictures over:

- The **live view** of a camera, with the detection boxes drawn on top, as a
  Lovelace card.
- Every **recorded event**, as a browsable card with filters — and in the Home
  Assistant media browser, so you can cast a clip to a TV.
- A few **services**, so an automation can record a camera on demand or flag an
  event it does not believe.

No YAML required, and nothing to add to your dashboard resources list — the cards
install themselves when you add the integration.

<p align="center">
  <img src="https://raw.githubusercontent.com/cobryan05/purrview_ha/main/docs/screenshots/home-assistant.webp"
       alt="The PurrView events card in a Home Assistant dashboard, between PurrView's MQTT entities"
       width="400">
</p>

## What you get

### Live view card

Point `purrview-card` at a camera and it shows you the current frame, refreshed
as PurrView produces new ones. The overlay is toggleable, so you can turn on just
the parts you want to see: the detection boxes, the tracks, the zones you drew,
or the labels. Handy when you are tuning a rule and want to know *why* the
driveway keeps triggering.

### Events card

`purrview-events-card` is two cards in one, and you flip between them with a
button.

The **grid** is a wall of event thumbnails, newest first. The date range sits on
the face of the card; the rest fold into a **Filters** box that counts how many
are narrowing the results, so a card showing nothing never leaves you guessing
why. The same five the app itself offers: camera, **Acting**, **Acted on**,
**Present**, and event type. The three label ones take the label tree, so picking
a parent gets you everything under it.

"Present" is the odd one and the useful one: it asks what the *clip* contains at
any point, whether or not a rule cared. "Show me every clip with a cat in it" is a
Present filter; "show me every clip where a cat did something" is an Acting one.

Click a thumbnail to play its clip or its timelapse, with the detection boxes
PurrView saw drawn over the video and a **Detection boxes** switch to turn them
off. Nothing is burned into the video — the boxes are drawn live from the sidecar
PurrView wrote beside the clip, so the switch is instant, your copy of the clip
stays untouched, and flipping it is remembered for next time. A clip recorded
before overlays existed, or with the overlay box unticked, simply plays without
the switch.

From there you can flag an event whose labels came out wrong, so you can fix them
in the app later, and you can pin one you want to keep — a pinned event is safe
from the retention cleanup and from the storage quota.

The **timeline** is for the question the grid is bad at: *when* does this keep
happening? One swimlane per camera/subject/event-type combination that actually
appears in your history — nothing empty, so the view stays the size of your
setup rather than the size of the possibility space. A histogram sits above it,
hovering a blip previews the event, and clicking one drops you into the grid
filtered to exactly that lane and hour.

Both cards have a proper visual editor. Every instance, camera, profile and
filter is a dropdown or a checklist, so you never have to go hunting for a uuid
to paste.

### Location history card

`purrview-heatmap-card` shows where a subject spends its time on one camera, as a
heatmap over that camera's view, plus the paths it walked. Pick the subject, the
camera and the last 24 hours, 7, 30 or 90 days. Hover a spot for how long was
spent there, or a path for when it was walked.

Only subjects you opt in under a PurrView watcher's **Location history** setting
are recorded. If a camera was moved during the range, the card warns you and
shows each camera position separately, because the two views don't line up.

### Media browser

Your PurrView recordings show up under **Media** in the Home Assistant sidebar,
organised four ways: By camera, By subject, By type, and Recent. Anything you can
do with media in Home Assistant you can do with these — including casting a clip
to a Chromecast or a TV.

### Services

- `purrview.start_recording` and `purrview.stop_recording` — record a camera right
  now, with no rule behind it. The clip lands in the Events view beside the
  rule-driven ones. Useful for "the doorbell rang, keep rolling for a minute".
- `purrview.flag_event` — mark an event as mislabelled for later review.
- `purrview.pin_event` — protect an event's video from cleanup.

> One thing to know about `start_recording` on a **Ring** camera: holding the
> stream open makes Ring stop reporting motion to everyone else for the duration.
> PurrView itself keeps analysing and keeps raising its own events, but the Ring
> app, the Home Assistant Ring integration and Frigate all go quiet until the
> recording ends. That is Ring's behaviour, not something this integration can
> work around.

## Before you start

You need:

- A **PurrView instance** this Home Assistant can reach over the network.
- An **API token** from that instance: Settings → Security → generate one, and
  keep it handy for the next step.

> **The API token is not the web-UI password.** They are two independent switches
> in PurrView, and turning on *either* one gates the whole app. So if you have set
> only a login password, this integration will be locked out no matter how right
> everything else looks. Generate an API token as well — that is what the config
> flow wants.

## Installation

PurrView is in the HACS default store, so there is no custom repository to add.

[![Open your Home Assistant instance and open this repository in HACS.](https://my.home-assistant.io/badges/hacs_repository.svg)](https://my.home-assistant.io/redirect/hacs_repository/?owner=cobryan05&repository=purrview_ha&category=integration)

1. In HACS, search for **PurrView** (or use the button above) and install it.
2. Restart Home Assistant.
3. Settings → Devices & Services → **Add Integration** → search for *PurrView*.
4. Enter the host, port and API token.

> Added it as a custom repository before it was listed? Remove the custom
> repository entry in HACS; the installed integration carries on as it is.

Then go to a dashboard, hit **Add card**, and search for PurrView. Both cards are
already in the picker.

Prefer to do it by hand? Copy `custom_components/purrview/` into your Home
Assistant `config/custom_components/` directory and restart. The HACS steps above
only do the copying.

### Connecting over HTTPS

HTTP is the default, which is what most people's PurrView is. If yours sits behind
TLS, tick **Connect over HTTPS** in the config flow. Untick **Verify the
certificate** only if that certificate is self-signed — it loosens verification
for this integration's own requests and nothing else in Home Assistant.

### If the token stops working

Tokens get rotated and revoked. When PurrView starts refusing yours, the
integration raises a repair prompt asking for a new one instead of quietly
failing. Paste the new token in and everything keeps working: the config entry
survives, and so does every card pointed at it. You do not have to rebuild your
dashboard.

## Card YAML

You should not need this — every card is fully configurable from the visual
editor. But if you build your dashboards in YAML:

```yaml
type: custom:purrview-card
entry_id: <purrview config entry id>   # required
profile_uuid: <watch profile uuid>     # required
source_uuid: <camera uuid>             # optional, defaults to the profile's first
```

```yaml
type: custom:purrview-events-card
entry_id: <purrview config entry id>   # required
title: Events                          # optional
page_size: 60                          # optional
max_height: 480                        # optional, px before the card scrolls internally
default_range: 7d                      # optional: today | 7d | 30d | all
default_source_uuids: []               # optional, preset camera filter
default_subject_refs: []               # optional, preset "Acting" filter
default_target_refs: []                # optional, preset "Acted on" filter
default_present_refs: []               # optional, preset "Present" filter
default_rule_uuids: []                 # optional, preset event-type filter
show_overlay: true                     # optional, detection boxes on by default
```

```yaml
type: custom:purrview-heatmap-card
entry_id: <purrview config entry id>   # required
title: Location history                # optional
default_label: <label uuid>            # optional, else the most-seen subject
default_source: <camera uuid>          # optional, else that subject's busiest camera
default_range: 7d                      # optional: 1d | 7d | 30d | 90d
show_paths: true                       # optional
```

One useful detail about the events card's `default_*` filters: they are also what the card's
**Reset filters** button returns to, not just where it starts. So a card you build
for the back-garden camera snaps back to the back garden, not to everything.

## Where the sensors come from

If you are looking for the camera entities, the detection counters, the recording
switches, or the event entities your automations trigger on — those are published
by PurrView itself over MQTT discovery, and they appear whether or not this
integration is installed. This integration does not create entities. It adds the
cards, the media browser entries and the services above. You will almost certainly
want both halves, but they are independent, and neither one breaks if the other is
missing.

## Something broken? Missing a feature?

Open an [issue](https://github.com/cobryan05/purrview_ha/issues). Screenshots of a
card doing the wrong thing are especially welcome, as is the Home Assistant log if
something failed outright. I would also like to hear what you have ended up
building with it — the cards and services got designed around my cameras and my
house, and the things I have not thought of are the things most likely to be
awkward for you.

## Development

```bash
pip install -r requirements_test.txt
pytest tests/
```

`pytest-homeassistant-custom-component` (pinned in `requirements_test.txt`)
requires **Python 3.14**. Tests use Home Assistant's own `hass` and
`aioclient_mock` fixtures — no manual `aiohttp` patching.

The cards' JavaScript has no automated suite; it is verified by hand against a
disposable Home Assistant instance. `tests/test_card_label_tree_mirror.py` is the
exception — it asserts the card's label tree still matches the app's, because the
two have no build step sharing them and divergence fails silently.

## License

Copyright 2026 Chris OBryan

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE) and
[NOTICE](NOTICE). You may obtain a copy of the License at
<http://www.apache.org/licenses/LICENSE-2.0>.

Unless required by applicable law or agreed to in writing, software distributed
under the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR
CONDITIONS OF ANY KIND, either express or implied.
