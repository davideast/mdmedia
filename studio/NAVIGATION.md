# Studio navigation

Variant A was selected after comparing Library navigation with document tabs.
The prototype and its measurements are preserved on branch
`prototype/studio-navigation` (stress-test commit `3f3df3f`). Production uses the
existing Studio components and authorization, with one active route and no tab strip.

- Drafts, Library, Activity, Storyboards, Prototypes, Productions, Playlists, Downloads, and Settings are stable destinations.
  Productions and their cuts are work items (Find work, pins, Recent); see `docs/studio-productions-api.md`.
- Create narration starts an independent draft. Drafts are saved per account on
  this browser, including narration settings; they do not sync between devices.
- Document header pins add shortcuts to the sidebar. Each sidebar section shows
  five shortcuts; Pinned has a paginated directory and Recent retains the last
  50 opened documents. Find work (Ctrl/Command K) shows at most 20 local matches
  and links to Library search for saved media not opened on this device.
- The existing v1 workspace storage remains compatible. Its historical `tabs`
  field is now a route-state cache. The cache retains 100 recent routes, pins,
  and unfinished form edits; draft records remain independent of that cache.
- Library keeps search and cursor in the URL, and scroll and previous-page
  cursors in the workspace. Returning through the sidebar restores that view.
- Library reads are scoped to the authenticated owner, with a stable timestamp
  and document-ID cursor and at most 50 displayed narrations. Text search scans
  at most 500 records per request; **Continue search** advances through older
  work, including batches with no matches. This is bounded scanning, not a
  full-text index. A dedicated search index is the next step if search volume
  or library size warrants it.

Future media types can share these destinations and add their own creation and
viewer controls without adding another navigation rail. Current production
only exposes supported narration and playlist operations.

Verification: workspace migration and cross-window pin/edit merging; directory
pagination with 10,000 documents; search with duplicate and Unicode titles;
server pagination across tied timestamps and past the old newest-100 limit;
bounded sparse searches. Browser acceptance checks independent drafts, pins,
refresh, Find work, Library authorization, and mobile navigation.

## Working storyboards

Storyboards is an independent destination at `/storyboards`. Each storyboard has
its own record and title. `/storyboards/{id}?view=board|script&beat={beatId}` uses
query state for presentation and selection. Both views are one work item in Recent
and Find work. Breadcrumbs return to Storyboards; the standard editor shell and
inspector remain in place. New storyboard lives in the list's page content.

Old `/productions/{id}/storyboard` URLs redirect with query state preserved.
Workspace recovery canonicalizes those routes without dropping unsaved fields or
pins. Productions remain separate; handoff from storyboards is a later feature.
See `docs/storyboards/README.md` for persistence, authorization, and migration.

## Live prototypes

Prototypes is an independent prompt-first destination at `/prototypes`. Each
prototype has its own record, title, prompt thread, and binary container snapshot.
`/prototypes/{id}` opens the prompt thread alongside the live preview stage by
default; `?view=code&file={path}` opens the tertiary code and container-logs
drawer without creating a second work item in Recent, Pinned, or Find work.
