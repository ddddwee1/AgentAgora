// What the user sent stays here until the computer confirms it. The link may die or the page may reload in between.
// The computer runs a request once, however often it arrives, so sending it again is safe.
const KEY = 'agora.outbox', LIMIT = 30;
// Later than this the user may have moved on. Such a request waits for a decision.
const FRESH = 10 * 60_000;

export function createOutbox(storage = null, now = Date.now) {
  let entries = [];
  try {
    const saved = storage && JSON.parse(storage.getItem(KEY));
    if (Array.isArray(saved)) entries = saved.filter((e) => typeof e?.id === 'string' && e.body?.id === e.id);
  } catch { /* Nothing saved that can be read: the list starts empty. */ }
  const save = () => {
    if (!storage) return;
    try {
      if (entries.length) storage.setItem(KEY, JSON.stringify(entries));
      else storage.removeItem(KEY);
    } catch {} // without storage the list lasts until the page closes
  };
  const fresh = (e) => !e.refused && now() - e.at < FRESH;
  return {
    /** entry: { id, host, workspace, body, args, draft, refused }. `refused` tells why the computer ran nothing. */
    add(entry) {
      entries = [...entries.filter((e) => e.id !== entry.id), { ...entry, at: now() }].slice(-LIMIT);
      save();
    },
    has: (id) => entries.some((e) => e.id === id),
    remove(id) {
      const entry = entries.find((e) => e.id === id);
      if (entry) {
        entries = entries.filter((e) => e !== entry);
        save();
      }
      return entry;
    },
    /** Goes out again by itself once its session is back. */
    due: (host) => entries.filter((e) => e.host === host && fresh(e)),
    /** For other workspaces. An approval has expired by the time that its session is back. */
    elsewhere: (workspace) => entries.filter((e) => e.workspace !== workspace && !e.body.approvalId),
    /** Nothing but the user sends these. */
    held: (host, workspace) => entries.filter((e) => e.workspace === workspace && !e.body.approvalId && !(e.host === host && fresh(e))),
    clear() {
      entries = [];
      save();
    },
  };
}

// sessionStorage survives reloads and can be copied to a new tab. Validate
// its login scope before reading a draft, a recipient or any queued action.
export function setLoginScope(storage, scope) {
  try {
    if (scope && storage.getItem('agora.scope') === scope) return;
    for (const name of ['agora.scope', 'agora.view', 'agora.session', KEY]) storage.removeItem(name);
    if (scope) storage.setItem('agora.scope', scope);
  } catch { /* Browsers that disable storage keep state in memory. */ }
}
