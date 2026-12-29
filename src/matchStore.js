/* FACEIT Crosshair Peek - persistent match cache
 *
 * A finished match never changes, so once its crosshairs have been fetched there is no
 * reason to ask FACEIT for them again - not after a reload, and not from another tab.
 * This keeps them in the extension's own storage, one key per match, so tabs writing at
 * the same time can't overwrite each other's entries.
 *
 * Every failure here is swallowed on purpose: storage only ever saves a request, and an
 * extension updated under an open tab loses access to it altogether.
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

  const PREFIX = "match:";
  const FORMAT = 1;         // bump when the stored shape changes; older entries are ignored
  const MAX_MATCHES = 500;  // roughly 1 MB of the 10 MB an extension gets

  let pruned = false;

  /** The stored match, or null when there isn't one. */
  async function read(matchId) {
    try {
      const key = PREFIX + matchId;
      const entry = (await chrome.storage.local.get(key))[key];
      return entry?.format === FORMAT ? entry.match : null;
    } catch {
      return null;
    }
  }

  async function write(matchId, match) {
    try {
      const entry = { format: FORMAT, savedAt: Date.now(), match };
      await chrome.storage.local.set({ [PREFIX + matchId]: entry });
      if (pruned) return;
      pruned = true; // reads the whole cache, so once per page is enough
      await prune();
    } catch {
      // Not saved; the next visit fetches it again.
    }
  }

  async function prune() {
    const entries = Object.entries(await chrome.storage.local.get(null)).filter(([key]) =>
      key.startsWith(PREFIX)
    );
    if (entries.length <= MAX_MATCHES) return;
    entries.sort(([, a], [, b]) => b.savedAt - a.savedAt);
    await chrome.storage.local.remove(entries.slice(MAX_MATCHES).map(([key]) => key));
  }

  globalThis.MatchStore = { read, write };
})();
