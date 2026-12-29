# FACEIT Crosshair Peek

A Chrome extension that shows every player's CS2 crosshair on FACEIT - rendered, not just
the share code:

- **In the match room**, all ten crosshairs sit under the match banner, on every tab.
- **On a match row**, hovering it on any profile pops up the same ten.
- **On a profile**, the player's crosshair from their latest match is under their card.

FACEIT already stores each player's crosshair per match, but it's buried: open the
match room, switch to Stats, switch to the Advanced tab, and copy a code that means
nothing until you paste it into the game. This puts the rendered crosshairs where you are
already looking, for all ten players at once.

![screenshot](docs/screenshot.png)

## Install (unpacked)

1. Clone or download this repo.
2. Chrome → `chrome://extensions` → toggle **Developer mode** on (top right).
3. **Load unpacked** → select the `src/` folder.
4. Open any profile, e.g. `https://www.faceit.com/en/players/donk666`, and hover one of
   the recent matches — or the full history at
   `https://www.faceit.com/en/players/donk666/cs2/history`. Click a match to see the lineup
   in its room.

There is no build step. `src/` is the extension.

## How it works

Two FACEIT endpoints, no API key, no scraping of the match page. Requests carry your own
faceit.com session, the same way the site calls them itself:

```
GET /api/statistics/v1/cs2/matches/{matchId}/match-rounds/1/scoreboard-summary?statsType=2
    → payload.cs2.teams[].players[].crosshair      "CSGO-xxxxx-xxxxx-xxxxx-xxxxx-xxxxx"

GET /api/match/v4/match/{matchId}
    → payload.state                                FINISHED once it's over
    → payload.teams.{faction1,faction2}            team names, roster[] with nicknames
```

`statsType=1` is the General tab and carries no crosshair field; `statsType=2` is the
Advanced tab and does. Match IDs come straight out of the page DOM
(`a[href*="/cs2/room/"]`), which is the same row link on the overview and the history, so a
hover costs exactly one round trip. The latest match on a profile is simply the first of those
rows, so finding it costs nothing extra.

All three features read through one cache, `src/matchStore.js`. A finished match never
changes, so once any of them has loaded it, the others get it without a request - in another
tab and after a restart too. The newest 500 matches are kept, about 1 MB. Matches that are
still being played, or have no crosshairs yet, are not stored.

The match room and the profile load on their own, so they ask once per visit and leave it at
that. If the latest match can't be loaded, the profile just doesn't show a crosshair.

Decoding and drawing live in `src/crosshairRenderer.js`, which implements the real CS2
pixel math (`yresScale = height / 480`, round-to-even bar sizing) rather than
approximating it — so the preview matches what the player actually sees at 1080p.

## Footprint

The extension is scoped to `https://www.faceit.com/*` and cannot run on any other site —
Chrome never injects it elsewhere. It has no background service worker and no telemetry, so
an idle tab runs nothing. Its one permission is `storage`, for the match cache: match IDs,
team names, scores, and each player's FACEIT ID, nickname, kills, deaths and share code. That
stays on your computer and goes away with the extension.

Within faceit.com it has to be injected on every page, because the site is an SPA and a
narrower match pattern would never fire when you click through to a profile. It compensates
at runtime: listeners are attached only while you are actually on a player profile or in a
match room and removed again when you leave, and the only network requests are the two per
match that isn't cached yet, plus a player ID lookup when someone has changed their nickname
since the match.

## Known quirks

- **Not every match has advanced stats.** FACEIT only has crosshairs where the demo was
  parsed. Those matches show "no advanced stats for this match".
- **Log in to FACEIT.** Anonymous visitors get a very small request allowance on the stats
  endpoint, and some matches are refused to them entirely. Going over the allowance can block
  the endpoint for about an hour; the popup says how long is left and sends nothing until then.
- **The API returns two key casings.** Some matches come back `playerId` / `elo_delta`,
  others `player_id` / `eloDelta`. `pick()` in `content.js` reads both. Don't "clean this
  up" — it will silently break on roughly half of all matches.
- **`cl_crosshairstyle` 0 and 1** are the legacy dynamic styles and can't be drawn
  statically; they render as "dynamic".
- **CS2's Rush Hour update (2026-09-22) changed the share code twice.** Crosshairs went
  pixel-based: version 3/4 codes still look like `CSGO-xxxxx-...` but use a different byte
  layout, and since 2026-09-30 codes are `CS` plus 44 characters. The vendored decoder only
  understands version 1 and never checks, so `src/pixelCrosshair.js` routes every code by
  version first and decodes and draws the pixel-era ones itself. Its static styles (cross,
  dot, circle, square) are drawn; the new dynamic styles render as "dynamic", and Static
  Quadrant as "no preview". The gap is measured from the crosshair centre, so gap 0 is a
  closed plus; that matches the game and procrosshairs.com's renderer pixel for pixel, but
  it hasn't been checked against an unscaled in-game screenshot.
- **Codes that fail to decode** — wrong shape, or a checksum mismatch — render as "invalid
  code" rather than a crosshair. The underlying decoder silently substitutes its own defaults
  in that case, and showing those would mean displaying a crosshair that isn't the player's.
- **FACEIT's CSS classes are hashed** (`styles__MatchLink-sc-cf17d301-9`) and change every
  deploy. Nothing here depends on them - see "Never select on FACEIT CSS classes" in
  [CONTRIBUTING.md](CONTRIBUTING.md) for what it does depend on.

## Tuning

In `src/content.js`:

| Constant | Default | What it does |
| --- | --- | --- |
| `RENDER_SCALE` | `5` | CSS upscale of the pixel-exact canvas |
| `REFERENCE_HEIGHT` | `1080` | Game resolution the crosshair is drawn for |
| `HOVER_DELAY_MS` | `180` | Delay before firing the request on hover |

`MAX_MATCHES` in `src/matchStore.js` sets how many matches the cache keeps.

## License

GPL-3.0-or-later. See [LICENSE](LICENSE).

This is not a choice about openness so much as a consequence: `src/crosshairRenderer.js`
is derived from [girlglock/cs2-crosshair](https://github.com/girlglock/cs2-crosshair),
which is GPL-3, so the combined work is GPL-3 too. See [THIRD-PARTY.md](THIRD-PARTY.md).

Not affiliated with FACEIT or Valve. Counter-Strike is a trademark of Valve Corporation.
