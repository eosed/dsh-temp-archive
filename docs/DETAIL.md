# Temporary Chat

The new-conversation option row gains a **Temporary chat** checkbox. Once ticked, the conversation shows a “Temp” badge in its header with the hours left; if nobody comes back, it archives itself when the time is up.

## What counts as “leaving”

Three things set the last-seen time to now:

- ticking **Temporary chat**;
- sending a message in that conversation (the host activity event);
- the badge heartbeat: once every 60 seconds while the page shows this conversation, plus one last beat when the page closes or moves away.

“Leaving this window for 24 hours” therefore means last heartbeat + 24 hours. Archiving is the host's job, so it still happens with the page closed.

## What archiving does

- Same semantics as archiving from the workspace list: an in-flight turn is stopped first, and the conversation and its messages are kept in the archive.
- An archived conversation can be unarchived from the workspace archive; once restored it is no longer temporary.
- To keep it: click the header badge to cancel the temporary mark — effective immediately.

## Changing the hours

The hours sit right beside the **Temporary chat** checkbox (1–720, default 24). Press Enter or click away to apply it, and every conversation already marked follows the new value immediately.

## Where the data lives

`$DSH_HOME/plugin-data/dsh-temp-archive/sessions.json`, holding only the conversation id, when it was marked, when it was last seen, and the global hours. The record is removed as soon as archiving succeeds.

## Known limits

- Presence is inferred from page heartbeats; a throttled background tab can delay them by a few minutes.
- If a marked conversation is deleted by hand, its record is dropped after three failed archive attempts.
