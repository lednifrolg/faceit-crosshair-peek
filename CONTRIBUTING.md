# Contributing

There is no build step, no package.json, no test suite and no linter. `src/` **is** the
extension.

## Running it locally

1. `chrome://extensions` → **Developer mode** → **Load unpacked** → select `src/`.
2. After editing a file, hit the reload icon on the extension card, then reload the
   FACEIT tab.

## Testing a change

Open a profile history, e.g. `https://www.faceit.com/en/players/donk666/cs2/history`, and
hover a match row. Test the overview too (`https://www.faceit.com/en/players/donk666`) —
it lists recent matches through the same row links, and it is the page that breaks first
when the path matching changes.

Worth hovering at least one match with no advanced stats (an unparsed demo) to confirm it
says so rather than failing silently.

Then click through to a match room and check the lineup under the banner on both Overview and
Stats, **and again after a reload**: from the cache it is placed while the page is still
rendering, which is a different order of events. The network panel should show no new
`scoreboard-summary` request for a match you have already seen. On the profile, check the
crosshair under the player card.

## Releasing

1. Bump `version` in `src/manifest.json`.
2. Add a `CHANGELOG.md` section for the version.
3. Commit, then tag and push:

   ```bash
   git tag v1.2.3
   git push origin v1.2.3
   ```

`.github/workflows/release.yml` packages `src/` plus `LICENSE`, `THIRD-PARTY.md` and
`README.md` into `faceit-crosshair-peek-v1.2.3.zip` and attaches it to a GitHub release.
That zip is also what gets uploaded to the Chrome Web Store.

The workflow hard-fails if the tag doesn't match the manifest version, so bump the
manifest first.

## Things that look wrong but aren't

- **`src/crosshairRenderer.js` is vendored** from
  [girlglock/cs2-crosshair](https://github.com/girlglock/cs2-crosshair) and is GPL-3.
  Don't refactor or restyle it. Its licence is why this project is GPL-3.
- **`pick()` reads two key casings** (`playerId`/`player_id`, `elo_delta`/`eloDelta`).
  The scoreboard endpoint genuinely returns both. Normalising to one silently breaks
  roughly half of all matches, and it fails as "unknown" names rather than an error.
- **`getJson()` sends cookies** (`credentials: "same-origin"`) on purpose. With `"omit"`
  every hover looks like an anonymous client, and Cloudflare intermittently answers the stats
  endpoint with a challenge page (403, `cf-mitigated: challenge`) that a `fetch` can't pass.
- **A 429 stops all hovers until it expires.** Don't replace that with a retry: `retry-after`
  on the stats endpoint has been seen at close to an hour.
- **The manifest matches all of `www.faceit.com/*`** on purpose. FACEIT is an SPA, so a
  narrower match pattern would never inject when you reach a profile by clicking through.
  The cost is bought back at runtime by the activation gate at the bottom of `content.js`.
- **Never select on FACEIT CSS classes** — they're hashed
  (`styles__MatchLink-sc-cf17d301-9`) and change every deploy. The DOM contract is the
  `href` shape, plus two landmarks: the match banner is found by team name relative to the
  room's Overview link (`findBanner()`), and the player card by the nickname `h1` inside an
  `aside` (`findPlayerCard()`). If either moves, that feature shows nothing; hovering is
  unaffected.
- **Injected nodes get put back.** React replaces parts of the page whenever it likes, so a
  `MutationObserver` re-inserts the lineup or the profile crosshair when it goes missing. It
  must never start a request by itself: automatic lookups happen once per visit.
- **Only finished matches with crosshairs are stored.** Anything else can still change. If you
  change the shape `toMatch()` returns, bump `FORMAT` in `matchStore.js`.
- **`parseCode()` fails open.** On a bad pattern or checksum it returns its own
  `defaultSettings` *by reference*, which render as a plausible green crosshair —
  i.e. someone else's. `parseShareCode()` guards this with an identity comparison; don't
  "improve" it into a deep equality check.

New source files need SPDX `GPL-3.0-or-later` headers matching `content.js`, and must be
added to `manifest.json` — nothing loads them otherwise. All injected DOM uses the `fcp-`
class prefix and is built with `document.createElement`, never `innerHTML`.
