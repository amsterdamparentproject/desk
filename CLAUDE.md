# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

## Commands

```bash
yarn dev          # start dev server (port 3002)
yarn build        # production build
yarn test         # run all tests (vitest)
yarn lint         # eslint

# Run a single test file
npx vitest run test/activities.test.ts

# Run tests matching a name pattern
npx vitest run --reporter=verbose -t "creates event"
```

## Architecture

**Desk** is a single-page internal triage tool for managing newsletter content (events + resources). The core loop: capture raw input → AI enrichment via n8n → human triage → publish to newsletter.

### Data model

Two Supabase tables in the `activities` schema: `events` and `resources`. Both share a `DeskActivity` union type (`app/types/activity.ts`). The `type` discriminator (`'event' | 'resource'`) is added client-side — it is not stored in the DB.

Stage and health are separate fields. `list_id` (`ListId`) is the stage: `inbox` (triage) → `refined` (ready for Newsletter/Post) → `done` (exited the pipeline). `status` is health only: `new` → `processing` (AI in-flight) → `processed`, or `failed` (parse error / stuck sweep), plus `published` and `archived`. `in_next_issue` flags refined items queued for the next newsletter issue; `newsletter_last` records the issue an item was published in. Locations and playgrounds use the same stages.

### Triage tab: Desk table

The Triage tab is a single sortable table (`app/components/DeskTable.tsx`, logic in `lib/desk-table.ts`), not kanban columns. It shows every `inbox` row. Capture is one bar at the top; rows sort by Added, Date (resources always last) or Title. Refinement happens in the table: the "Use for" column toggles Newsletter / Post, and "Done refining" (shown only once at least one service is selected) moves the row to `list_id: 'refined'`. Newsletter and Post tabs therefore only hold refined items; `isPostEligible` excludes inbox rows. The Date column shows the next occurrence for recurring events (`effectiveStart` recomputes it when the stored `repeat_next_date` is missing or stale). The Newsletter tab uses the same component in `mode="newsletter"`: rows are refined items tagged Newsletter. "Selected" rows (`in_next_issue`) are blue with a "Next issue" badge; "Potential" rows (not selected, not past, inside the issue window, per `inIssueWindow`: publish date + 14 days unless a custom end date is set in the newsletter preview, see `lib/issue-date.ts`) are green. The Potential / Selected chips filter the table (Potential is the default) and the x clears the filter to show every refined newsletter item. The row action "Add to next" / "Remove" toggles selection (`handleToggleNextIssue` in Board). The Post tab is the same table in `mode="post"` (refined events tagged Post, chips for This match / Future match / Recurring). The Done tab is `mode="done"`: Published (status published) and Archived (list_id done, not published) filters replace the old Published / Included / Archived tabs; live refined items stay in Newsletter / Post, with per-row Restore and two-click Delete.

### Page → Board → Card

`app/page.tsx` is a server component that verifies the `app_desk_session` cookie (checked against `DESK_PASSWORD` env var, see Auth below), fetches all activities from Supabase using the admin client, and passes them to `<Board>` as `initialActivities`.

The Triage and Newsletter tabs are `DeskTable` tables. `Board.tsx` owns all client state (`activities`, `selectedActivity`) and all mutation handlers. It renders `ActivityDrawer` as a slide-over when `selectedActivity` is set.

### Server actions (`app/actions/activities.ts`)

All DB writes go through server actions using `createAdminClient()` (service role key, `activities` schema). The key detail: `saveActivity` is the general-purpose update — it picks only the allowed fields per type (`EVENT_FIELDS` / `RESOURCE_FIELDS`), coerces empty strings to `null` for non-text columns, and recomputes `repeat_next_date` from the RRULE.

### n8n webhook integration (`lib/PostToWebhook.tsx`)

`postDesk()` is a server action that POSTs to an n8n webhook. In `NODE_ENV === 'development'` it uses `TEST_N8N_DESK_WEBHOOK_URL` (requires the workflow to be open and listening in n8n); in production it uses `N8N_DESK_WEBHOOK_URL`. Auth is via `X-N8N-WEBHOOK-SECRET` header.

The AI capture flow in `Board.handleAddEvent`:

1. Create optimistic card (status: `processing`) + 2-min timeout fallback to `error`
2. Upload file to Supabase storage if present
3. Seed DB record via `createActivity`
4. POST to n8n; await enriched data back
5. Update card + persist via `saveActivity`

If the webhook call times out or fails, the card moves to the `error` list.

### Parse callback & resilience (`app/api/desk/callback/route.ts`, `lib/parse/`)

n8n posts AI results to the callback. It resolves the record's real table by id (never trusting the AI's `type`), validates output with Zod (`lib/parse/schema.ts` — the AI may only set content fields; `file_url`/`list_id`/`status`/`services` are ignored), and records `parse_error` / `parse_warnings` / `parse_raw` on the card (migration `015`; writes degrade gracefully if it hasn't been run). Failure payloads (`{ id, failed: true, error }`) move the card to Errors with a reason. Extra events the AI splits out get deterministic ids (`childActivityId`) so retries don't duplicate, and inherit the parent's `file_url`. `POST /api/cron/sweep-stuck` (n8n secret header) moves cards stuck in `processing` to Errors. See `__claude__/n8n-parse-resilience.md` for the matching n8n changes.

### Recurrence (`app/utils/rrule.ts`)

Custom RRULE parser/builder — no external library. Supported frequencies: `daily`, `weekly`, `biweekly` (`FREQ=WEEKLY;INTERVAL=2`), `monthly` (positional weekday only, e.g. `BYDAY=1MO`). `computeNextDate` calculates the next occurrence from `start_date` and is called server-side in `saveActivity` to persist `repeat_next_date`.

### Auth

Single shared-password login, not per-user accounts, and no Supabase Auth involved — the admin client bypasses RLS entirely.

- `/login` (`app/login/page.tsx`) renders a password form that posts to `POST /api/login` (a route handler, not a Server Action: `proxy.ts` 401s any Server Action without a valid session, so a login action could never work for a signed-out user).
- `/api/login` compares the submitted password to `DESK_PASSWORD` and, on success, sets the `app_desk_session` cookie to that same secret value with `maxAge` = 10 years (`COOKIE_MAX_AGE` in `app/utils/auth-gate.ts`) — sessions are meant to rarely expire.
- `verifyDeskSession` (`app/utils/auth-gate.ts`) just checks that cookie value against `DESK_PASSWORD`; every protected page/layout (`app/page.tsx`, `app/finances/layout.tsx`, `app/customers/layout.tsx`, `app/sources/page.tsx`, `app/share/page.tsx`) calls it directly and `redirect('/login')`s if it fails. Page loads have no centralized gate; Server Actions do (see `proxy.ts` below).
- `logout` (`app/actions/auth.ts`) clears the cookie and redirects to `/login`; wired up as a "Log out" button in `DeskNav`.
- `proxy.ts` (Next 16's replacement for `middleware.ts`) gates Server Actions: any POST carrying a `next-action` header gets a 401 unless the `app_desk_session` cookie matches `DESK_PASSWORD`. Without it, only page loads would be protected, since Server Actions are independently invocable POST endpoints. API routes (no `next-action` header) do their own auth (`verifyDeskSession` or the n8n webhook secret). The old `?token=` magic-link flow is gone, replaced by the login page.

### Post feed (`app/api/post/activities/route.ts`)

`GET /api/post/activities?from=&to=[&member1_days=&member2_days=&available_only=true]` feeds Postpartum Post's match page. Auth is a bearer token, `POST_DESK_SECRET` (`lib/auth/post-auth.ts`). Desk owns eligibility (event, `refined`, `postpartum_post`, status not new/processing/failed/archived, not past) and `lib/post-feed.ts` expands recurring and multi-date events into one row per occurrence (`date`, `weekday`, times, `both_available`). Locations are included. Post caches the response for ~5 minutes and serves the last good copy if Desk is down.

### Theme (Arcade)

Dark charcoal base with neon-lit surfaces and a lava lamp motif. The theme lives in `app/globals.css`: the standard Tailwind palettes (`slate`, `blue`, `green`, `red`, `violet`, `orange`, `amber`) are remapped, so existing utility classes pick it up. Convention: `50-200` are dark tints, `300` is the light accent used for **text** (use `text-*-300`, never `text-*-600`), `400-500` vivid, `600-700` deep fills that carry cream `text-white` labels. Extra tokens: `bg-base` (page), `bg-surface` (cards), `text-ink` (dark text on bright fills), `bg-lamp-glow` (magenta). Fonts: `font-display` (Unbounded, headings/buttons/tabs), DM Sans body, DM Mono (`font-mono`).

`app/components/Lava.tsx` holds the motif, all pure SVG/SMIL (no JS timers; `.lamp-anim` in globals.css disables it under `prefers-reduced-motion`): `LavaLamp` (nav logo), `LavaSpinner` (processing rows, drawers, buttons), `LavaLoader` (route loading, fades in after 1s via `app/loading.tsx`), `GooPill` (tab banners). Capture has an AI toggle: AI on = magenta lit form + "Capture with AI", off = grey + "Add as typed".

### Database schema source files

`lib/supabase/` contains the canonical schema definitions and migrations. Schema changes go in `lib/supabase/migrations/` as `YYYYMMDD_description.sql` files and are run manually in the Supabase SQL editor. Update the relevant `.sql` definition file alongside any migration.

## Environment variables

| Variable                        | Purpose                                                                                        |
| ------------------------------- | ---------------------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_SUPABASE_URL`      | Supabase project URL                                                                           |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Public anon key                                                                                |
| `SUPABASE_SERVICE_ROLE_KEY`     | Admin key (server only)                                                                        |
| `DESK_HMAC_KEY`                 | Key for HMAC-signed Desk<->n8n requests (`lib/auth/`); same value as the n8n Crypto credential |
| `N8N_DESK_WEBHOOK_URL`          | Production n8n webhook                                                                         |
| `TEST_N8N_DESK_WEBHOOK_URL`     | Dev/test n8n webhook (workflow must be listening)                                              |
| `POST_DESK_SECRET`              | Bearer token Postpartum Post sends to `/api/post/activities`                  |
| `DESK_PASSWORD`                 | Shared login password; also the value stored in the `app_desk_session` cookie                  |

### Multiple dates per event

Events can have specific dates, each with its own start/end time: `events.occurrences` (jsonb, migration `018_event_occurrences.sql`), edited with the calendar picker (`OccurrencePicker`), which is the default date editor for every one-off event in the drawer (recurring events keep a single anchor start date). A day can have several sessions: the same date appears more than once with different start times ("Add time" in the picker); an identical date + start time is a duplicate. Helpers live in `lib/occurrences.ts`. When the list is non-empty, `saveActivity` keeps `start_date` / `end_date` / `start_time` / `end_time` in sync (first date, last date, first date's times) so single-range consumers keep working; an empty list means the legacy start/end range. A legacy multi-day range is shown as a list of dates in the picker and converted when saved. The table Date column, the next-issue window check, the newsletter text and `effectiveStart` all read the individual dates.
