# Ideas

One line each: what, effort (S ≈ hours, M ≈ days, L ≈ weeks), value (low / medium / high), and the main catch.

| Idea | Effort | Value | Notes |
| --- | --- | --- | --- |
| Location sharing by link | S | high | `?lon=&lat=&heading=&car=&time=&weather=` → start there; the save/resume code already does the placement. Cheapest viral feature. |
| Touch controls | M | high | On-screen pedals and steering, tilt optional; the menus already work with taps. Phones also need a lower preset (the low preset is close). |
| Time trials | M | medium | Start/finish on real roads (e.g. Hellisheiði, Krýsuvíkurvegur), ghost car stored in localStorage; leaderboards would need a backend (skip or use a static file). |
| F-roads with seasonal closures | M | medium | Vegagerðin publishes F-road opening dates and road conditions (umferdin.is); show closed roads as closed in spring, gate the low cars. Data feed is CORS-dependent: may need a build-time snapshot. |
| Live weather from Veðurstofa Íslands | M | medium | The game's weather (T/Y) from the nearest station's observation (wind, precipitation, cloud). Their XML/JSON service needs checking for CORS and terms; a build-time or hourly static snapshot avoids both. |
| Photo mode upgrades | S | medium | Photo mode exists (P); add time-of-day and weather sliders inside it, a hide-car toggle and a share link with the camera pose. |
| Multiplayer (see other drivers) | L | medium | Needs a server (WebSocket relay or WebRTC with a signalling server): against the static-site constraint and a running cost; ghosts or shared links give most of the fun for free. |
| Official place names (Örnefnagrunnur) | S–M | high | Landmælingar's place-name database (CC BY 4.0) has far more names than OSM, with types; replace or merge in `build_places.py`. |
| Winter season | M | high | Snow palette, short days, northern lights (a sky-shader band, cheap), icy grip; Icelandic winter is half the year. Started 23 Dec: snow weather now settles on the ground and roofs (`uSnow`). |
| Lakebeds / bathymetry | M | medium | Real depth for lakes (Þingvallavatn has a survey) and the sea; the car could then really sink instead of "drowning" on the surface. |
| More regions and the ring road | L | high | The pipeline is region-generic; the scaling plan (`docs/ICELAND_SCALING_PLAN.md`) covers streaming the whole country. |
| Wet-road look | S | low | **Done** (23 Dec): darker asphalt with bright markings and a sky sheen, drying after rain. Left: spray from other surfaces. |
| Town streets from OSM | S–M | medium | Vegagerðin has state roads only, so Hveragerði's streets are missing; OSM highways fill the gap (ODbL). |
