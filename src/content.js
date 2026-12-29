/* FACEIT Crosshair Peek - content script
 *
 * Renders CS2 crosshairs from the share codes in a match's advanced scoreboard, in three
 * places: a popup when you hover a match row on a profile, a lineup of all ten players in
 * the match room, and the profile owner's crosshair from their latest match. All three
 * share one cache, so a match loaded by any of them is free for the others.
 *
 * Copyright (C) 2026 Filip Tomasovych
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * This program is free software: you can redistribute it and/or modify it under
 * the terms of the GNU General Public License as published by the Free Software
 * Foundation, either version 3 of the License, or (at your option) any later
 * version. See the LICENSE file for details.
 */
(() => {
  "use strict";

  const HOVER_DELAY_MS = 180;
  const RENDER_SCALE = 5;          // CSS upscale of the pixel-exact canvas
  const REFERENCE_HEIGHT = 1080;   // game resolution the crosshair is drawn for
  const DEFAULT_COOLDOWN_S = 60;   // wait after a 429 that doesn't say how long to wait
  const UPDATE_DELAY_MS = 50;      // how long to let a burst of page changes settle

  const renderer = new CS2CrosshairRenderer();

  /* Any page under a player's profile, capturing the nickname. Both the activation gate
   * and the self-row lookup need "is this a profile, and whose?", so they share one regex:
   * when these were two patterns they drifted, and the overview page silently matched
   * neither. The trailing (?:\/|$) is what admits /players/donk666 alongside its subpages. */
  const PROFILE_PATH = /\/players(?:-modal)?\/([^/]+)(?:\/|$)/;

  /* The profile pages that list matches newest first, which is what makes the first row the
   * latest match. Other tabs link to matches too (clips, for one) in an order of their own. */
  const LATEST_FIRST_PATH = /\/players(?:-modal)?\/[^/]+(?:\/cs2(?:\/history)?)?\/?$/;

  /** A CS2 match room, on any of its tabs, capturing the match ID. */
  const ROOM_PATH = /\/cs2\/room\/([^/]+)/;

  // ---------------------------------------------------------------- caching

  /* In front of MatchStore, which keeps finished matches across pages. This one also
   * shares requests in flight and remembers matches that will never have stats. */
  const matchCache = new Map();  // matchId -> Promise<match>, see toMatch()
  const selfIds = new Map();     // nickname -> Promise<playerId|null>

  // --------------------------------------------------------------- fetching

  /* Send the visitor's own session, exactly as FACEIT's frontend does for these endpoints.
   * Without cookies every hover looks like an anonymous client: Cloudflare intermittently
   * answers with a challenge page, and some matches are refused outright. */
  async function getJson(url) {
    const res = await fetch(url, { credentials: "same-origin" });
    if (!res.ok) {
      const err = new Error(`${res.status} ${url}`);
      err.status = res.status;
      err.challenged = res.headers.get("cf-mitigated") === "challenge";
      if (res.status === 429) err.retryAt = Date.now() + cooldownSeconds(res.headers) * 1000;
      throw err;
    }
    return res.json();
  }

  function cooldownSeconds(headers) {
    for (const name of ["retry-after", "ratelimit-reset"]) {
      const seconds = Number(headers.get(name));
      if (seconds > 0) return seconds;
    }
    return DEFAULT_COOLDOWN_S;
  }

  /* The last 429 from the scoreboard endpoint. Until it expires, hovers fail locally instead
   * of sending requests FACEIT has already said it will refuse. */
  let rateLimit = null;

  /** The API returns camelCase on some matches and snake_case on others. */
  const pick = (obj, ...keys) => {
    for (const k of keys) if (obj && obj[k] != null) return obj[k];
    return undefined;
  };

  function nicknameIn(path) {
    const m = PROFILE_PATH.exec(path);
    return m ? decodeURIComponent(m[1]) : null;
  }

  /** Keyed by nickname, so SPA navigation needs no cache invalidation. */
  function getPlayerId(nick) {
    if (!selfIds.has(nick)) {
      selfIds.set(
        nick,
        getJson(`/api/users/v1/nicknames/${encodeURIComponent(nick)}`)
          .then((j) => j?.payload?.id ?? j?.payload?.guid ?? null)
          .catch(() => {
            selfIds.delete(nick); // one flaky lookup shouldn't kill the highlight for good
            return null;
          })
      );
    }
    return selfIds.get(nick);
  }

  /** The player a profile belongs to, or null if they weren't in the match. Matching the
   *  nickname costs nothing; only a player renamed since then needs the ID lookup. */
  async function findPlayer(match, nick) {
    if (!nick) return null;
    const players = match.teams.flatMap((t) => t.players);
    const wanted = nick.toLowerCase();
    const named = players.find((p) => p.nickname.toLowerCase() === wanted);
    if (named) return named;
    const id = await getPlayerId(nick);
    return players.find((p) => p.id === id) ?? null;
  }

  /** What the match room knows about a match: whether it's over, and who is on which side. */
  function getLobby(matchId) {
    return getJson(`/api/match/v4/match/${encodeURIComponent(matchId)}`)
      .then(({ payload }) => ({
        finished: payload.state === "FINISHED",
        teams: [payload.teams?.faction1, payload.teams?.faction2]
          .filter(Boolean)
          .map((t) => ({ name: t.name ?? null, roster: t.roster ?? [] })),
      }))
      .catch(() => null);
  }

  function getScoreboard(matchId) {
    return getJson(
      `/api/statistics/v1/cs2/matches/${encodeURIComponent(matchId)}` +
        `/match-rounds/1/scoreboard-summary?statsType=2`
    ).catch((err) => {
      if (err.status === 429) rateLimit = err;
      throw err;
    });
  }

  /** Merges both responses into what gets rendered and stored. Teams and players come out in
   *  the order the match room lists them; the scoreboard's own order is arbitrary. */
  function toMatch(scoreboard, lobby) {
    const sides = lobby?.teams ?? [];
    const roster = sides.flatMap((t) => t.roster);
    const nicknames = new Map(roster.map((m) => [m.id, m.nickname]));
    const seat = (player) => roster.findIndex((m) => m.id === player.id);

    const teams = (scoreboard?.payload?.cs2?.teams ?? [])
      .filter((team) => team.players?.length)
      .map((team) => {
        const players = team.players.map((pl) => {
          const id = pick(pl, "playerId", "player_id");
          const stat = pl.stats ?? {};
          return {
            id,
            crosshair: pl.crosshair || null,
            nickname: nicknames.get(id) ?? id?.slice(0, 8) ?? "unknown",
            kills: pick(stat, "kills", "Kills"),
            deaths: pick(stat, "deaths", "Deaths"),
          };
        });
        players.sort((a, b) => seat(a) - seat(b));
        const side = sides.findIndex((t) =>
          t.roster.some((m) => players.some((p) => p.id === m.id))
        );
        return { side, name: sides[side]?.name ?? null, score: team.score, players };
      })
      .sort((a, b) => a.side - b.side);

    return { finished: lobby?.finished ?? false, teams };
  }

  const hasCrosshairs = (match) =>
    match.teams.some((t) => t.players.some((p) => p.crosshair));

  /** Rejections from FACEIT carry the match's `lobby`, for callers that explain them. */
  async function loadMatch(matchId) {
    const saved = await MatchStore.read(matchId);
    if (saved) return saved;
    if (rateLimit && Date.now() < rateLimit.retryAt) {
      const { message, status, retryAt } = rateLimit;
      throw Object.assign(new Error(message), { status, retryAt });
    }

    const lobbyRequest = getLobby(matchId);
    try {
      const scoreboard = await getScoreboard(matchId);
      const match = toMatch(scoreboard, await lobbyRequest);
      // Only what can't change any more: a match still being played or parsed would
      // otherwise be stuck half-empty for good.
      if (match.finished && hasCrosshairs(match)) MatchStore.write(matchId, match);
      return match;
    } catch (err) {
      err.lobby = await lobbyRequest;
      throw err;
    }
  }

  function getMatch(matchId) {
    if (matchCache.has(matchId)) return matchCache.get(matchId);
    const p = loadMatch(matchId);
    matchCache.set(matchId, p);

    // A 404 on a finished match is permanent - FACEIT never parsed that demo - so keep the
    // rejection cached and let repeat lookups resolve for free. Anything else may be
    // transient or simply too early: allow another try.
    const forget = () => matchCache.delete(matchId);
    p.then(
      (match) => match.finished || forget(),
      (err) => (err?.status === 404 && err.lobby?.finished) || forget()
    );
    return p;
  }

  // -------------------------------------------------------------- rendering

  /* parseCode() never throws. On a bad pattern or a failed checksum it returns its own
   * defaultSettings object *by reference*, and those defaults render as a perfectly
   * plausible green crosshair - i.e. someone else's. Identity is the only reliable failure
   * signal: a valid code always yields a fresh object, even one that happens to decode to
   * exactly the defaults. Should a future version of the vendored renderer return a copy
   * instead, this fails open to the old behaviour rather than breaking. */
  function parseShareCode(code) {
    if (!renderer.CODE_PATTERN.test(code)) return null;
    const settings = renderer.parseCode(code);
    return settings === renderer.defaultSettings ? null : settings;
  }

  function emptyXhair(text, title) {
    const wrap = document.createElement("div");
    wrap.className = "fcp-xhair fcp-xhair-empty";
    wrap.textContent = text;
    if (title) wrap.title = title;
    return wrap;
  }

  function crosshairNode(code) {
    if (!code) return emptyXhair("—");

    /* The vendored renderer only knows the original layout and never reads the version
     * byte. Pixel-era version 3/4 codes keep its CSGO-xxxxx shape and checksum, so it
     * would accept them and draw a plausible but wrong crosshair. Route by version first. */
    const decoded = PixelCrosshair.decode(code);
    if (!decoded) return emptyXhair("invalid code", `couldn't decode ${code}`);
    if (decoded.kind === "unsupported") {
      return emptyXhair("new format", "this crosshair code version isn't supported yet");
    }
    if (decoded.kind === "pixel") return pixelCrosshairNode(decoded.settings);

    const settings = parseShareCode(code);
    if (!settings) return emptyXhair("invalid code", `couldn't decode ${code}`);

    // Styles 0 and 1 are the legacy dynamic ones and can't be drawn statically. Check
    // before rendering, or every dynamic row builds a canvas just to throw it away.
    const style = Number(settings.cl_crosshairstyle);
    if (style < 2) {
      return emptyXhair("dynamic", `crosshairstyle ${style} is not previewable`);
    }

    try {
      return canvasNode(renderer.renderCrosshair(settings, REFERENCE_HEIGHT));
    } catch {
      return emptyXhair("?", "render failed");
    }
  }

  function pixelCrosshairNode(settings) {
    if (PixelCrosshair.isDynamic(settings)) {
      return emptyXhair("dynamic", `crosshairstyle ${settings.style} follows weapon spread`);
    }
    if (!PixelCrosshair.isPreviewable(settings)) {
      return emptyXhair("no preview", `crosshairstyle ${settings.style} is not previewable yet`);
    }
    try {
      return canvasNode(PixelCrosshair.render(settings, REFERENCE_HEIGHT));
    } catch {
      return emptyXhair("?", "render failed");
    }
  }

  function canvasNode(canvas) {
    canvas.style.width = `${canvas.width * RENDER_SCALE}px`;
    canvas.style.height = `${canvas.height * RENDER_SCALE}px`;
    const wrap = document.createElement("div");
    wrap.className = "fcp-xhair";
    wrap.appendChild(canvas);
    return wrap;
  }

  /** Copies `share` on click and confirms it in `label`, the button itself by default. */
  function copyOnClick(button, share, label = button) {
    // Read once, up front: two clicks inside the restore window would otherwise capture
    // "copied!" and strand it there.
    const text = label.textContent;
    let restoreTimer = null;
    button.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      navigator.clipboard
        .writeText(share)
        .then(() => {
          clearTimeout(restoreTimer);
          label.textContent = "copied!";
          button.classList.add("fcp-copied");
          restoreTimer = setTimeout(() => {
            label.textContent = text;
            button.classList.remove("fcp-copied");
          }, 900);
        })
        .catch(() => {}); // rejects when the document isn't focused
    });
  }

  function codeButton(share) {
    const code = document.createElement("button");
    code.className = "fcp-code";
    code.type = "button";
    code.textContent = share ?? "no code";
    code.disabled = !share;
    if (share) copyOnClick(code, share);
    return code;
  }

  function playerRow(player, isSelf) {
    const row = document.createElement("div");
    row.className = "fcp-player" + (isSelf ? " fcp-self" : "");

    const name = document.createElement("div");
    name.className = "fcp-name";
    name.textContent = player.nickname;
    name.title = player.nickname;

    const kd = document.createElement("div");
    kd.className = "fcp-kd";
    kd.textContent =
      player.kills != null && player.deaths != null
        ? `${player.kills}/${player.deaths}`
        : "";

    row.append(name, kd, crosshairNode(player.crosshair), codeButton(player.crosshair));
    return row;
  }

  function status(text) {
    const el = document.createElement("div");
    el.className = "fcp-status";
    el.textContent = text;
    return el;
  }

  // ----------------------------------------------------------------- popup

  let popup = null;
  let hoverTimer = null;
  let activeRow = null;
  let token = 0;

  function ensurePopup() {
    if (popup) return popup;
    popup = document.createElement("div");
    popup.className = "fcp-popup";
    popup.addEventListener("mouseenter", () => clearTimeout(hoverTimer));
    popup.addEventListener("mouseleave", hidePopup);
    document.body.appendChild(popup);
    return popup;
  }

  function position(el, anchor) {
    const r = anchor.getBoundingClientRect();
    el.style.visibility = "hidden";
    el.style.display = "block";
    const w = el.offsetWidth;
    const h = el.offsetHeight;

    let left = r.right + 12;
    if (left + w > window.innerWidth - 8) left = Math.max(8, r.left - w - 12);
    let top = r.top + r.height / 2 - h / 2;
    top = Math.min(Math.max(8, top), window.innerHeight - h - 8);

    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    el.style.visibility = "visible";
  }

  function hidePopup() {
    clearTimeout(hoverTimer);
    token++;
    activeRow = null;
    if (popup) popup.style.display = "none";
  }

  /** Leaves no node behind on pages that will never use one. */
  function destroyPopup() {
    hidePopup();
    popup?.remove();
    popup = null;
  }

  function failureText(err) {
    if (err?.status === 404) return "no advanced stats for this match";
    if (err?.status === 429) {
      const minutes = Math.ceil((err.retryAt - Date.now()) / 60_000);
      const wait = minutes > 1 ? `in ${minutes} min` : "in a moment";
      return `FACEIT rate limit reached - try again ${wait}`;
    }
    if (err?.challenged) return "FACEIT wants to check your browser - reload the page";
    if (err?.status === 401 || err?.status === 403) {
      return "FACEIT refused this match - check that you're logged in";
    }
    return "couldn't load crosshairs - try again";
  }

  async function showFor(anchor, matchId) {
    const my = ++token;
    const el = ensurePopup();
    el.textContent = "";
    el.classList.add("fcp-loading");
    el.append(status("loading crosshairs…"));
    position(el, anchor);

    let match, self;
    try {
      match = await getMatch(matchId);
      self = await findPlayer(match, nicknameIn(location.pathname));
    } catch (err) {
      if (my !== token) return;
      el.textContent = "";
      el.classList.remove("fcp-loading");
      el.append(status(failureText(err)));
      position(el, anchor);
      return;
    }
    view?.onMatchLoaded?.(matchId);
    if (my !== token) return;

    el.textContent = "";
    el.classList.remove("fcp-loading");

    if (!match.teams.length) {
      el.append(status("no advanced stats for this match"));
    } else {
      match.teams.forEach((team, i) => {
        const box = document.createElement("div");
        box.className = "fcp-team";
        const head = document.createElement("div");
        head.className = "fcp-team-head";
        head.textContent = `Team ${i + 1}${
          team.score != null ? ` - ${team.score}` : ""
        }`;
        box.appendChild(head);
        for (const p of team.players) box.appendChild(playerRow(p, p === self));
        el.appendChild(box);
      });
    }
    position(el, anchor);
  }

  // ------------------------------------------------------------ row wiring

  const MATCH_LINK = 'a[href*="/cs2/room/"]';

  function matchIdOf(a) {
    const m = a.getAttribute("href")?.match(/\/room\/([^/?#]+)/);
    return m ? m[1] : null;
  }

  function onOver(e) {
    // Cheapest check first, and a backstop in case the activation gate ever attaches on a
    // page it shouldn't (a cancelled navigation, say) - one regex beats an ancestor walk.
    if (!PROFILE_PATH.test(location.pathname)) return;
    const a = e.target.closest?.(MATCH_LINK);
    if (!a || a === activeRow) return;
    const id = matchIdOf(a);
    if (!id) return;

    clearTimeout(hoverTimer);
    activeRow = a;
    hoverTimer = setTimeout(() => showFor(a, id), HOVER_DELAY_MS);
  }

  function onOut(e) {
    const a = e.target.closest?.(MATCH_LINK);
    if (!a) return;
    const to = e.relatedTarget;
    if (to && (a.contains(to) || popup?.contains(to))) return;
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => {
      if (!popup?.matches(":hover")) hidePopup();
    }, 150);
  }

  function onScroll(e) {
    if (!popup || popup.contains(e.target)) return; // the popup scrolls itself now
    hidePopup();
  }

  // ----------------------------------------------------------------- views
  //
  // The two features that need no hover: the lineup in a match room and the latest
  // crosshair on a profile. At most one is active, chosen by the URL. React owns the page
  // around them and replaces parts of it at will, so a view keeps its node and update()
  // puts it back whenever it has gone missing.
  //
  // Both load on their own, so both ask FACEIT once per visit and take no for an answer.

  let view = null; // { key, path, node, stale, update(), onMatchLoaded?() }

  function closeView() {
    view?.node?.remove();
    view = null;
  }

  /** Elements whose own text is exactly `text`, in document order. */
  function* elementsWithText(text) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      if (walker.currentNode.data.trim() === text) yield walker.currentNode.parentElement;
    }
  }

  // ------------------------------------------------------------ match room

  /* The match banner, which is on every tab of the room: starting from a team name, the
   * largest block that doesn't also hold the link to the room's Overview tab. Only that
   * link will do, because the Stats tab has links of its own (/scoreboard/duels and so on)
   * next to a table that names both teams again. A name can turn up outside the room as
   * well, hence the preference for the innermost container. */
  function findBanner(matchId, teamName) {
    const roomLink = `a[href$="/cs2/room/${CSS.escape(matchId)}"]`;
    let best = null;
    for (const el of elementsWithText(teamName)) {
      let block = el;
      while (block.parentElement && !block.parentElement.querySelector(roomLink)) {
        block = block.parentElement;
      }
      const root = block.parentElement;
      if (root && (!best || (root !== best.root && best.root.contains(root)))) {
        best = { root, block };
      }
    }
    return best?.block ?? null;
  }

  function lineupTile(player) {
    const tile = document.createElement("button");
    tile.className = "fcp-tile";
    tile.type = "button";

    const name = document.createElement("span");
    name.className = "fcp-tile-name";
    name.textContent = player.nickname;

    tile.append(crosshairNode(player.crosshair), name);
    if (player.crosshair) {
      tile.title = `${player.nickname}: click to copy ${player.crosshair}`;
      copyOnClick(tile, player.crosshair, name);
    } else {
      tile.title = player.nickname;
      tile.disabled = true;
    }
    return tile;
  }

  function lineupNode(...children) {
    const node = document.createElement("div");
    node.className = "fcp-lineup";
    node.append(...children);
    return node;
  }

  function lineupTeam(team) {
    const box = document.createElement("div");
    box.className = "fcp-lineup-team";
    const head = document.createElement("div");
    head.className = "fcp-lineup-head";
    head.textContent = team.name;
    const tiles = document.createElement("div");
    tiles.className = "fcp-lineup-tiles";
    tiles.append(...team.players.map(lineupTile));
    box.append(head, tiles);
    return box;
  }

  function lineupFailure(err, matchId) {
    const message = status(failureText(err));
    if (err.status === 404) return lineupNode(message);
    const retry = document.createElement("button");
    retry.className = "fcp-retry";
    retry.type = "button";
    retry.textContent = "Try again";
    retry.addEventListener("click", () => openRoom(matchId, location.pathname));
    return lineupNode(message, retry);
  }

  async function openRoom(matchId, path) {
    closeView();
    let teamName = null;
    const mine = (view = {
      key: `room:${matchId}`,
      path,
      node: null,
      stale: false,
      update() {
        // Inside the banner's block rather than after it: that block carries the page
        // margins, which differ between screen widths.
        if (mine.node && teamName) findBanner(matchId, teamName)?.append(mine.node);
      },
    });

    // Before and during a match there are no stats yet and nothing to explain, so only a
    // finished match gets a message.
    let node = null;
    let lobby;
    try {
      const match = await getMatch(matchId);
      lobby = match;
      if (hasCrosshairs(match)) node = lineupNode(...match.teams.map(lineupTeam));
      else if (match.finished) node = lineupFailure({ status: 404 }, matchId);
    } catch (err) {
      lobby = err.lobby ?? (await getLobby(matchId));
      if (lobby?.finished) node = lineupFailure(err, matchId);
    }
    if (view !== mine) return;

    mine.stale = !lobby?.finished; // worth another look on the next tab change
    mine.node = node;
    teamName = lobby?.teams.find((t) => t.name)?.name.trim() ?? null;
    mine.update();
  }

  // -------------------------------------------------------- latest crosshair

  /** The profile's sidebar and the player card in it, found by the nickname heading. */
  function findPlayerCard(nick) {
    const wanted = nick.toLowerCase();
    for (const heading of document.querySelectorAll("aside h1")) {
      if (heading.textContent.trim().toLowerCase() !== wanted) continue;
      const aside = heading.closest("aside");
      let card = heading;
      while (card.parentElement !== aside) card = card.parentElement;
      return { aside, card };
    }
    return null;
  }

  function latestNode(share) {
    const node = document.createElement("div");
    node.className = "fcp-latest";
    const label = document.createElement("div");
    label.className = "fcp-latest-label";
    label.textContent = "Last match crosshair";
    const text = document.createElement("div");
    text.className = "fcp-latest-text";
    text.append(label, codeButton(share));
    node.append(crosshairNode(share), text);
    return node;
  }

  function openProfile(nick, path) {
    closeView();
    let tried = null;    // the match last looked up
    let settled = false; // that lookup was final, successful or not

    const mine = (view = {
      key: `profile:${nick}`,
      path,
      node: null,
      stale: false,
      update() {
        const found = findPlayerCard(nick);
        if (!found) return;
        if (mine.node) {
          found.card.after(mine.node);
          return;
        }
        if (settled || !LATEST_FIRST_PATH.test(location.pathname)) return;
        const row = found.aside.parentElement.querySelector(MATCH_LINK);
        const matchId = row && matchIdOf(row);
        if (matchId && matchId !== tried) load(matchId);
      },
      // A hover got through where the automatic lookup didn't, so use what it fetched.
      onMatchLoaded(matchId) {
        if (settled && !mine.node && matchId === tried) load(matchId);
      },
    });

    async function load(matchId) {
      tried = matchId;
      let player = null;
      try {
        player = await findPlayer(await getMatch(matchId), nick);
        // Not in their own latest match: the rows are still those of the profile we came
        // from. Stay unsettled, so this profile's rows get their turn.
        settled = player !== null;
      } catch {
        settled = true;
      }
      if (view !== mine || !player?.crosshair) return;
      mine.node = latestNode(player.crosshair);
      mine.update();
    }

    mine.update();
  }

  // ------------------------------------------------------------- activation
  //
  // The manifest has to match all of www.faceit.com: the site is an SPA, so a content script
  // scoped to the paths we care about would never inject when you reach one by clicking
  // through from anywhere else. Everything below keeps that from costing anything: off
  // profiles and match rooms the only thing alive is the single `navigate` listener below -
  // no hover or scroll handlers, no observer, no injected DOM, no timers. There is no
  // service worker and no polling either, so an idle FACEIT tab runs nothing at all.
  //
  // The hover gate deliberately covers a whole profile rather than just the match history:
  // the overview lists recent matches too, and both it and the history use the same row
  // links. A profile tab with no match rows costs a `closest()` miss per mouseover, which is
  // cheaper than trying to enumerate which subpages happen to list matches today.

  let listening = false;

  function attach() {
    if (listening) return;
    listening = true;
    document.addEventListener("mouseover", onOver, true);
    document.addEventListener("mouseout", onOut, true);
    window.addEventListener("scroll", onScroll, true);
  }

  function detach() {
    if (!listening) return;
    listening = false;
    document.removeEventListener("mouseover", onOver, true);
    document.removeEventListener("mouseout", onOut, true);
    window.removeEventListener("scroll", onScroll, true);
    destroyPopup();
  }

  /* React renders in bursts, so look once per burst rather than once per mutation. While
   * the view's node is in the page, which is nearly always, this is one property read. */
  let updateTimer = null;
  const observer = new MutationObserver(() => {
    if (updateTimer || view?.node?.isConnected) return;
    updateTimer = setTimeout(() => {
      updateTimer = null;
      if (!view?.node?.isConnected) view?.update();
    }, UPDATE_DELAY_MS);
  });

  function syncView(path) {
    const nick = nicknameIn(path);
    const matchId = ROOM_PATH.exec(path)?.[1];
    const key = nick ? `profile:${nick}` : matchId ? `room:${matchId}` : null;
    // Compare paths too: the site also replaces history entries without going anywhere, and
    // that must not turn a match in progress into a stream of requests.
    if (view?.key === key && !(view.stale && view.path !== path)) return;

    if (!key) {
      observer.disconnect();
      closeView();
      return;
    }
    observer.observe(document.body, { childList: true, subtree: true });
    if (nick) openProfile(nick, path);
    else openRoom(matchId, path);
  }

  function syncFor(path) {
    if (PROFILE_PATH.test(path)) attach();
    else detach();
    syncView(path);
  }

  if (typeof navigation !== "undefined") {
    // `navigate` fires before location updates, so read the destination rather than
    // location.pathname. A cancelled navigation can leave us attached early; onOver's own
    // path check covers that.
    navigation.addEventListener("navigate", (e) => {
      let path = location.pathname;
      try {
        const url = new URL(e.destination.url);
        // Demo downloads fire this too, and leave the page exactly where it was. Leaving
        // for another site unloads it, so there is nothing to clean up either.
        if (e.downloadRequest != null || url.origin !== location.origin) return;
        path = url.pathname;
      } catch {
        // Some navigation types carry a url we can't parse; falling back to the current
        // path is better than throwing out of the listener and stranding the gate.
      }
      syncFor(path);
    });
    syncFor(location.pathname);
  } else {
    // No Navigation API to tell us about SPA route changes, so stay attached and let the
    // per-event path check in onOver do the gating. Correctness first, cheapness second.
    // The views then only cover the page the tab was opened on.
    attach();
    syncView(location.pathname);
  }
})();
