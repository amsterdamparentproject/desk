'use server'

import {
  ISSUE_DATE_KEY,
  PERIOD_END_KEY,
  customPeriodEnd,
  amsterdamToday,
  isIsoDate,
  rollIssueDate,
} from '@/lib/issue-date'
import { createAdminClient } from '@/app/utils/supabase/server'
import {
  DeskActivity,
  EventActivity,
  Location,
  ResourceActivity,
  Service,
} from '@/app/types/activity'
import { ListId } from '@/app/types/list'
import { parseRrule, computeNextDate } from '@/app/utils/rrule'
import { normalizeOccurrences, rangeFromOccurrences } from '@/lib/occurrences'
import { postDesk } from '@/lib/PostToWebhook'
import { geocodeAddress } from '@/app/utils/geocode'
import { safeFileName } from '@/lib/parse/files'
import {
  sweepStuckCards,
  tableFor,
  updateWithParseColumns,
} from '@/lib/parse/server'
import { convertRow } from '@/lib/convert'
import { todayInAmsterdam } from '@/lib/parse/schema'

type WritableEvent = Omit<EventActivity, 'id' | 'created_at' | 'updated_at'>
type WritableResource = Omit<
  ResourceActivity,
  'id' | 'created_at' | 'updated_at'
>

export async function uploadActivityFile(
  id: string,
  file: File
): Promise<string> {
  const supabase = createAdminClient()
  const path = `${id}/${safeFileName(file.name)}`
  const { error } = await supabase.storage
    .from('activities')
    .upload(path, file, { contentType: file.type, upsert: true })
  if (error) throw new Error(error.message)
  return supabase.storage.from('activities').getPublicUrl(path).data.publicUrl
}

export async function captureFromShare(data: {
  title: string
  description: string
  url: string
  type: 'event' | 'resource'
  use_ai: boolean
  id?: string
  file_url?: string
}) {
  const supabase = createAdminClient()
  const now = new Date().toISOString()
  const today = now.split('T')[0]
  const id = data.id ?? crypto.randomUUID()
  const list_id: ListId = 'inbox'
  const status = data.use_ai ? 'processing' : 'new'
  const table = data.type === 'event' ? 'events' : 'resources'

  const insert: Record<string, unknown> = {
    id,
    title:
      data.title || data.url || data.description.trim() || '(Shared content)',
    description: data.description,
    newsletter_description: '',
    url: data.url || null,
    list_id,
    status,
    source: 'app_desk',
    created_at: now,
    updated_at: now,
    ...(data.file_url ? { file_url: data.file_url } : {}),
  }
  if (data.type === 'event') insert.start_date = today

  const { error } = await supabase.from(table).insert(insert)
  if (error) throw new Error(error.message)

  if (data.use_ai) {
    await postDesk({
      description: data.description,
      url: data.url || null,
      file_url: data.file_url ?? null,
      file: null,
      list_id,
      use_ai: true,
      type: data.type,
      id,
      action: 'add',
    }).catch((err) => console.error('Share webhook failed:', err))
  }

  return id
}

export async function createActivity(
  id: string,
  type: 'event' | 'resource',
  data: {
    description: string
    list_id: ListId
    status: string
    file_url?: string | null
    services?: Service[]
    title?: string
  }
) {
  const supabase = createAdminClient()
  const table = type === 'event' ? 'events' : 'resources'
  const now = new Date().toISOString()
  const today = now.split('T')[0]
  const description = data.description || ''
  const insert: Record<string, unknown> = {
    id,
    title: data.title || description || '(New activity)',
    description,
    newsletter_description: description,
    list_id: data.list_id,
    status: data.status,
    source: 'app_desk',
    ...(data.file_url ? { file_url: data.file_url } : {}),
    // Items seeded directly into Upcoming (bypassing the Refine promotion that
    // normally sets this) need services set up front, and postpartum_post kept
    // in sync since the separate Post repo reads that boolean directly. An
    // empty/omitted array here is a no-op — it must not clobber the DB's
    // default postpartum_post value for ordinary Capture/Review records.
    ...(data.services && data.services.length > 0
      ? {
          services: data.services,
          postpartum_post: data.services.includes('postpartum_post'),
        }
      : {}),
    created_at: now,
    updated_at: now,
  }
  if (type === 'event') insert.start_date = today
  const { error } = await supabase.from(table).insert(insert)
  if (error) throw new Error(error.message)
}

const EVENT_FIELDS = [
  'list_id',
  'status',
  'in_next_issue',
  'source',
  'snooze_until',
  'last_triaged_at',
  'triage_notes',
  'file_url',
  'title',
  'description',
  'url',
  'organization',
  'age_range',
  'age_categories',
  'categories',
  'tagline',
  'newsletter_description',
  'newsletter_last',
  'newsletter_highlight',
  'postpartum_post',
  'services',
  'location',
  'neighborhood',
  'area',
  'latitude',
  'longitude',
  'start_date',
  'end_date',
  'start_time',
  'end_time',
  'day_of_week',
  'duration_minutes',
  'occurrences',
  'repeat_rrule',
  'repeat_frequency',
  'repeat_next_date',
] as const satisfies readonly (keyof WritableEvent)[]

const RESOURCE_FIELDS = [
  'list_id',
  'status',
  'in_next_issue',
  'source',
  'snooze_until',
  'last_triaged_at',
  'triage_notes',
  'file_url',
  'title',
  'description',
  'url',
  'organization',
  'age_range',
  'age_categories',
  'categories',
  'newsletter_description',
  'newsletter_last',
  'newsletter_highlight',
  'postpartum_post',
  'services',
  'location',
  'neighborhood',
  'area',
  'latitude',
  'longitude',
] as const satisfies readonly (keyof WritableResource)[]

// Only coerce '' → null for non-text DB columns (dates, times, enums, numbers).
// Text NOT NULL columns (title, description, newsletter_description, etc.) must keep ''.
const NULL_COERCE_FIELDS = new Set<
  keyof WritableEvent | keyof WritableResource
>([
  'snooze_until',
  'last_triaged_at',
  'newsletter_last',
  'end_date',
  'start_time',
  'end_time',
  'day_of_week',
  'duration_minutes',
  'repeat_frequency',
  'repeat_next_date',
])

// events.start_date is NOT NULL DEFAULT CURRENT_DATE — unlike the other date
// columns above, it can never be written as '' or null. If a caller sends an
// empty value (e.g. stale client state, or a cleared date field mid-edit),
// drop the field entirely rather than coercing it — leaves the existing DB
// value untouched instead of violating the not-null constraint.
const REQUIRED_NON_NULL_FIELDS = new Set<
  keyof WritableEvent | keyof WritableResource
>(['start_date'])

function pickFields(data: Partial<DeskActivity>, fields: readonly string[]) {
  return Object.fromEntries(
    fields
      .filter((f) => f in data)
      .filter(
        (f) =>
          !(
            REQUIRED_NON_NULL_FIELDS.has(f as keyof WritableEvent) &&
            !(data as Record<string, unknown>)[f]
          )
      )
      .map((f) => {
        const v = (data as Record<string, unknown>)[f]
        return [
          f,
          v === '' && NULL_COERCE_FIELDS.has(f as keyof WritableEvent)
            ? null
            : v,
        ]
      })
  )
}

// Used by the callback route for additional events returned by the AI (rest items).
// A single upsert replaces the create+save two-step, and ignoreDuplicates prevents
// re-runs from creating duplicate records.
export async function upsertEnrichedActivity(
  id: string,
  type: 'event' | 'resource',
  data: Partial<DeskActivity> & {
    description: string
    list_id: ListId
    status: string
  }
) {
  const supabase = createAdminClient()
  const table = type === 'event' ? 'events' : 'resources'
  const fields = type === 'event' ? EVENT_FIELDS : RESOURCE_FIELDS
  const now = new Date().toISOString()

  const normalized = data.repeat_frequency
    ? {
        ...data,
        repeat_frequency:
          data.repeat_frequency.toLowerCase() as DeskActivity['repeat_frequency'],
      }
    : data

  const insert: Record<string, unknown> = {
    id,
    title: normalized.title || normalized.description || '(New activity)',
    description: normalized.description,
    newsletter_description:
      normalized.newsletter_description ?? normalized.description,
    source: 'app_desk',
    created_at: now,
    updated_at: now,
    ...pickFields(normalized, fields as readonly string[]),
  }

  if (type === 'event') {
    const { frequency, days, untilDate } = parseRrule(normalized.repeat_rrule)
    insert.repeat_next_date = frequency
      ? computeNextDate(frequency, days, untilDate, normalized.start_date)
      : null
  }

  const { data: inserted, error } = await supabase
    .from(table)
    .upsert(insert, {
      onConflict: 'title,start_date,start_time,url',
      ignoreDuplicates: true,
    })
    .select('id')

  if (error) throw new Error(error.message)

  // ignoreDuplicates returns no row when the unique key already existed. Tell
  // the caller so a skipped duplicate can be surfaced instead of vanishing.
  if (!inserted || inserted.length === 0) return { inserted: false }

  if (data.location && data.latitude == null) {
    const coords = await geocodeAddress(data.location)
    if (coords) {
      await supabase
        .from(table)
        .update({ ...coords, updated_at: now })
        .eq('id', id)
    }
  }
  return { inserted: true }
}

/** Puts a visible reason on a card that could not be sent to / parsed by the AI. */
export async function flagParseError(
  id: string,
  type: 'event' | 'resource',
  message: string
) {
  await updateWithParseColumns(
    tableFor(type),
    id,
    {},
    {
      error: message.slice(0, 300),
      warnings: [],
    }
  )
}

/** Clears the parse error/warnings shown on a card once a human has dealt with them. */
export async function dismissParseNotice(
  id: string,
  type: 'event' | 'resource'
) {
  await updateWithParseColumns(
    tableFor(type),
    id,
    {},
    {
      error: null,
      warnings: [],
    }
  )
}

export async function deleteActivity(id: string, type: 'event' | 'resource') {
  const supabase = createAdminClient()
  const table = type === 'event' ? 'events' : 'resources'

  // Fetch file_url before deleting so we can clean up storage
  const { data: record } = await supabase
    .from(table)
    .select('file_url')
    .eq('id', id)
    .single()
  if (record?.file_url) {
    // Extract the storage path from the URL: everything after "/activities/"
    const match = record.file_url.match(/\/activities\/(.+?)(\?|$)/)
    if (match?.[1]) {
      await supabase.storage
        .from('activities')
        .remove([decodeURIComponent(match[1])])
    }
  }

  const { error } = await supabase.from(table).delete().eq('id', id)
  if (error) throw new Error(error.message)
}

// Moves a record between the events and resources tables, keeping its id,
// image and history. Insert first, delete second; if the delete fails the new
// row is removed again so we never end up with two copies.
export async function convertActivityType(
  id: string,
  from: 'event' | 'resource',
  to: 'event' | 'resource'
): Promise<Record<string, unknown>> {
  if (from === to) throw new Error('Already a ' + to)
  const supabase = createAdminClient()
  const { data: row, error: readError } = await supabase
    .from(tableFor(from))
    .select('*')
    .eq('id', id)
    .single()
  if (readError || !row) {
    throw new Error(readError?.message ?? 'Record not found')
  }

  const { insert, patch } = convertRow(row, to, todayInAmsterdam())
  const { error: insertError } = await supabase
    .from(tableFor(to))
    .insert(insert)
  if (insertError) throw new Error(insertError.message)

  const { error: deleteError } = await supabase
    .from(tableFor(from))
    .delete()
    .eq('id', id)
  if (deleteError) {
    await supabase.from(tableFor(to)).delete().eq('id', id)
    throw new Error(deleteError.message)
  }
  return patch
}

export async function archiveActivity(id: string, type: 'event' | 'resource') {
  const supabase = createAdminClient()
  const table = type === 'event' ? 'events' : 'resources'
  const { error } = await supabase
    .from(table)
    .update({
      status: 'archived',
      list_id: 'done',
      in_next_issue: false,
      updated_at: new Date().toISOString(),
    })
    .eq('id', id)
  if (error) throw new Error(error.message)
}

export async function moveActivity(
  id: string,
  type: 'event' | 'resource',
  list_id: ListId,
  status?: string,
  newsletter_last?: string | null
) {
  const supabase = createAdminClient()
  const table = type === 'event' ? 'events' : 'resources'
  const update: Record<string, unknown> = {
    list_id,
    updated_at: new Date().toISOString(),
  }
  if (status !== undefined) update.status = status
  if (newsletter_last !== undefined) update.newsletter_last = newsletter_last
  const { error } = await supabase.from(table).update(update).eq('id', id)
  if (error) throw new Error(error.message)
}

export async function saveActivity(
  id: string,
  type: 'event' | 'resource',
  data: Partial<DeskActivity>
) {
  const supabase = createAdminClient()
  const table = type === 'event' ? 'events' : 'resources'
  const fields = type === 'event' ? EVENT_FIELDS : RESOURCE_FIELDS
  const normalized = data.repeat_frequency
    ? {
        ...data,
        repeat_frequency:
          data.repeat_frequency.toLowerCase() as DeskActivity['repeat_frequency'],
      }
    : data
  const update: Record<string, unknown> = {
    ...pickFields(normalized, fields),
    updated_at: new Date().toISOString(),
  }

  // Specific dates: validate the list and keep the single-range columns in
  // sync (first date, last date, first date's times) for older consumers.
  if (type === 'event' && 'occurrences' in update) {
    const occ = normalizeOccurrences(update.occurrences)
    update.occurrences = occ
    Object.assign(update, rangeFromOccurrences(occ) ?? {})
  }

  // Keep postpartum_post synced with services — additive, since the separate
  // Post repo reads the boolean directly. Whichever one the caller wrote wins;
  // if only the boolean was written, derive services from the current row
  // rather than clobbering any 'newsletter' tag already sitting on it.
  if ('services' in update && Array.isArray(update.services)) {
    update.postpartum_post = update.services.includes('postpartum_post')
  } else if ('postpartum_post' in update) {
    const { data: current } = await supabase
      .from(table)
      .select('services')
      .eq('id', id)
      .single()
    const currentServices: string[] = current?.services ?? []
    update.services = update.postpartum_post
      ? Array.from(new Set([...currentServices, 'postpartum_post']))
      : currentServices.filter((s: string) => s !== 'postpartum_post')
  }

  const { error } = await supabase.from(table).update(update).eq('id', id)
  if (error) throw new Error(error.message)

  // Geocode if address is present but lat/lng is missing on this record
  if (data.location && data.latitude == null) {
    const { data: current } = await supabase
      .from(table)
      .select('latitude')
      .eq('id', id)
      .single()
    if (!current?.latitude) {
      const coords = await geocodeAddress(data.location)
      if (coords) {
        await supabase
          .from(table)
          .update({ ...coords, updated_at: new Date().toISOString() })
          .eq('id', id)
        // Also update the matching locations record if it has no lat/lng yet
        if (data.organization) {
          await supabase
            .from('locations')
            .update({ ...coords, updated_at: new Date().toISOString() })
            .eq('name', data.organization)
            .is('latitude', null)
        }
      }
    }
  }
}

// Used by the n8n callback route when enrichment finishes for the *first* item
// in a payload (the seed record the user actually captured/resent). Updates the
// content fields and clears "processing". The stage (list_id) is never touched:
// a stray re-processing callback on an already-refined card must not yank it
// back to Triage.
export async function saveEnrichedCallback(
  id: string,
  type: 'event' | 'resource',
  data: Partial<DeskActivity>
) {
  await saveActivity(id, type, { ...data, status: 'processed' as const })
}

// Drops a single service from an activity's services tag (e.g. "not this
// newsletter issue", without touching status — it wasn't published or
// rejected, just no longer a candidate for that service). Only moves to
// 'done' once no services remain; postpartum_post stays synced throughout.
export async function dropService(
  id: string,
  type: 'event' | 'resource',
  service: Service
) {
  const supabase = createAdminClient()
  const table = type === 'event' ? 'events' : 'resources'
  const { data: row } = await supabase
    .from(table)
    .select('services')
    .eq('id', id)
    .single()
  const nextServices = ((row?.services ?? []) as string[]).filter(
    (s) => s !== service
  )
  const becameEmpty = nextServices.length === 0
  const update: Record<string, unknown> = {
    services: nextServices,
    postpartum_post: nextServices.includes('postpartum_post'),
    updated_at: new Date().toISOString(),
  }
  if (becameEmpty) {
    update.list_id = 'done'
    update.in_next_issue = false
  }
  const { error } = await supabase.from(table).update(update).eq('id', id)
  if (error) throw new Error(error.message)
}

export async function finishNewsletterIssue(
  eventIds: string[],
  resourceIds: string[],
  publishDate: string
) {
  const supabase = createAdminClient()
  const now = new Date().toISOString()

  // A service's edition running an item drops 'newsletter' from services (like
  // any other service exit) — status: 'published' always gets stamped since it
  // *did* go out, and it leaves the next issue. If no services remain, list_id
  // moves to 'done'; otherwise it stays 'refined' (still alive for Post).
  const applyToTable = async (table: 'events' | 'resources', ids: string[]) => {
    if (!ids.length) return
    const { data: rows } = await supabase
      .from(table)
      .select('id, services')
      .in('id', ids)
    await Promise.all(
      (rows ?? []).map((row) => {
        const nextServices = ((row.services ?? []) as string[]).filter(
          (s) => s !== 'newsletter'
        )
        const becameEmpty = nextServices.length === 0
        return supabase
          .from(table)
          .update({
            newsletter_last: publishDate,
            status: 'published',
            services: nextServices,
            postpartum_post: nextServices.includes('postpartum_post'),
            in_next_issue: false,
            list_id: becameEmpty ? 'done' : 'refined',
            updated_at: now,
          })
          .eq('id', row.id)
      })
    )
  }

  await Promise.all([
    applyToTable('events', eventIds),
    applyToTable('resources', resourceIds),
  ])
}

// Non-recurring refined events whose date has already passed by the time an
// issue is finished — they were never queued for the issue and the event
// already happened. Drops 'newsletter' from
// services (status untouched — they weren't rejected or published, just aged
// out); only moves to 'done' if no services remain.
export async function sweepStaleUpcoming(ids: string[]) {
  if (!ids.length) return
  const supabase = createAdminClient()
  const { data: rows } = await supabase
    .from('events')
    .select('id, services')
    .in('id', ids)
  await Promise.all(
    (rows ?? []).map((row) => {
      const nextServices = ((row.services ?? []) as string[]).filter(
        (s) => s !== 'newsletter'
      )
      const becameEmpty = nextServices.length === 0
      return supabase
        .from('events')
        .update({
          services: nextServices,
          postpartum_post: nextServices.includes('postpartum_post'),
          ...(becameEmpty ? { list_id: 'done', in_next_issue: false } : {}),
          updated_at: new Date().toISOString(),
        })
        .eq('id', row.id)
    })
  )
}

export async function stampNewsletterLast(
  eventIds: string[],
  resourceIds: string[],
  date: string
) {
  const supabase = createAdminClient()
  const update = { newsletter_last: date, updated_at: new Date().toISOString() }
  await Promise.all([
    eventIds.length
      ? supabase.from('events').update(update).in('id', eventIds)
      : Promise.resolve(),
    resourceIds.length
      ? supabase.from('resources').update(update).in('id', resourceIds)
      : Promise.resolve(),
  ])
}

export async function pollForUpdates(
  processing: { id: string; type: 'event' | 'resource'; created_at: string }[]
): Promise<DeskActivity[]> {
  if (processing.length === 0) return []
  const supabase = createAdminClient()
  // Same rescue as page load: a card stuck in processing is marked failed with
  // a reason, so the poll below picks up the new state.
  await sweepStuckCards(5, supabase).catch((err) =>
    console.error('Stuck-card sweep failed:', err)
  )

  const eventIds = processing.filter((p) => p.type === 'event').map((p) => p.id)
  const resourceIds = processing
    .filter((p) => p.type === 'resource')
    .map((p) => p.id)
  const since = processing.reduce(
    (min, p) => (p.created_at < min ? p.created_at : min),
    processing[0].created_at
  )

  const [eventsById, resourcesById, recentEvents, recentResources] =
    await Promise.all([
      eventIds.length
        ? supabase.from('events').select('*').in('id', eventIds)
        : Promise.resolve({ data: [] as Record<string, unknown>[] }),
      resourceIds.length
        ? supabase.from('resources').select('*').in('id', resourceIds)
        : Promise.resolve({ data: [] as Record<string, unknown>[] }),
      supabase
        .from('events')
        .select('*')
        .eq('list_id', 'inbox')
        .gte('created_at', since),
      supabase
        .from('resources')
        .select('*')
        .eq('list_id', 'inbox')
        .gte('created_at', since),
    ])

  const seen = new Set<string>()
  const results: DeskActivity[] = []

  for (const row of [
    ...(eventsById.data ?? []),
    ...(recentEvents.data ?? []),
  ]) {
    if (!seen.has(row.id)) {
      seen.add(row.id)
      results.push({
        ...row,
        type: 'event' as const,
        file: null,
        preview_url: null,
      })
    }
  }
  for (const row of [
    ...(resourcesById.data ?? []),
    ...(recentResources.data ?? []),
  ]) {
    if (!seen.has(row.id)) {
      seen.add(row.id)
      results.push({
        ...row,
        type: 'resource' as const,
        file: null,
        preview_url: null,
      })
    }
  }
  return results
}

export async function getLocations(): Promise<Location[]> {
  const supabase = createAdminClient()
  const { data, error } = await supabase
    .from('locations')
    .select('*')
    .order('name')
  if (error) throw new Error(error.message)
  return data ?? []
}

export async function createLocation(data: {
  name: string
  address: string
  area?: string | null
  neighborhood?: string | null
}): Promise<Location> {
  const supabase = createAdminClient()
  const coords = await geocodeAddress(data.address)
  // Locations skip the events/resources Capture inbox entirely (no AI processing —
  // they're typed straight in) and land directly in Review. postpartum_post
  // defaults true: unlike events/resources, a location has no 'services' array or
  // expiry — it's a single-service, evergreen record, so "in Post" is the default
  // assumption until Refine decides otherwise.
  const { data: row, error } = await supabase
    .from('locations')
    .insert({
      ...data,
      ...(coords ?? {}),
      list_id: 'inbox',
      status: 'new',
      postpartum_post: true,
    })
    .select()
    .single()
  if (error) throw new Error(error.message)
  return row
}

export async function updateLocation(
  id: string,
  data: Partial<Omit<Location, 'id'>>
): Promise<void> {
  const supabase = createAdminClient()
  const { error } = await supabase
    .from('locations')
    .update({ ...data, updated_at: new Date().toISOString() })
    .eq('id', id)
  if (error) throw new Error(error.message)
}

// Locations have their own, simpler lifecycle than events/resources — no
// 'services' array, no expiry, and no archived state at all: a location is
// either accepted (settled, one way or the other) or hard-deleted.
//   Inbox -> Refined (in Post) or Done (not in Post)

// Inbox -> Refined (in Post) or Done (not in Post): the one decision a
// location needs.
export async function decideLocationPost(
  id: string,
  inPost: boolean
): Promise<void> {
  const supabase = createAdminClient()
  const { error } = await supabase
    .from('locations')
    .update({
      list_id: inPost ? 'refined' : 'done',
      status: 'processed',
      postpartum_post: inPost,
      updated_at: new Date().toISOString(),
    })
    .eq('id', id)
  if (error) throw new Error(error.message)
}

// No archived state for locations — rejecting one means deleting it outright.
export async function deleteLocation(id: string): Promise<void> {
  const supabase = createAdminClient()
  const { error } = await supabase.from('locations').delete().eq('id', id)
  if (error) throw new Error(error.message)
}

export async function upsertLocation(data: {
  name: string
  address: string
  area: string | null
  neighborhood: string | null
  url?: string | null
  description?: string | null
  categories?: string[]
  postpartum_post?: boolean
}): Promise<Location> {
  const supabase = createAdminClient()
  const coords = await geocodeAddress(data.address)
  const { data: row, error } = await supabase
    .from('locations')
    .upsert(
      { ...data, ...(coords ?? {}), updated_at: new Date().toISOString() },
      { onConflict: 'name' }
    )
    .select()
    .single()
  if (error) throw new Error(error.message)
  return row
}

// --- Newsletter issue date (shared across devices) --------------------------

// Reads the stored issue date, rolling it forward (and persisting the roll)
// when it has passed. Falls back to the default cadence if the settings table
// isn't available yet.
export async function getIssueDate(): Promise<string> {
  const supabase = createAdminClient()
  const { data } = await supabase
    .from('desk_settings')
    .select('key, value')
    .in('key', [ISSUE_DATE_KEY, PERIOD_END_KEY])
  const read = (key: string): string | null =>
    data?.find((row) => row.key === key)?.value ?? null
  const stored = read(ISSUE_DATE_KEY)
  const rolled = rollIssueDate(stored, amsterdamToday(), read(PERIOD_END_KEY))
  if (rolled !== stored) {
    await supabase.from('desk_settings').upsert({
      key: ISSUE_DATE_KEY,
      value: rolled,
      updated_at: new Date().toISOString(),
    })
  }
  return rolled
}

export async function saveIssueDate(date: string): Promise<void> {
  if (!isIsoDate(date)) throw new Error('Invalid issue date')
  const supabase = createAdminClient()
  const { error } = await supabase.from('desk_settings').upsert({
    key: ISSUE_DATE_KEY,
    value: date,
    updated_at: new Date().toISOString(),
  })
  if (error) throw new Error(error.message)
}
// The raw `issueDate/endDate` override for an irregular issue (see
// lib/issue-date), or null when none is stored.
export async function getCustomPeriod(): Promise<string | null> {
  const supabase = createAdminClient()
  const { data } = await supabase
    .from('desk_settings')
    .select('value')
    .eq('key', PERIOD_END_KEY)
    .maybeSingle()
  return data?.value ?? null
}

// Sets this issue's end date, or clears the override when `end` is null.
export async function saveCustomPeriod(
  issueDate: string,
  end: string | null
): Promise<void> {
  const supabase = createAdminClient()
  if (end === null) {
    const { error } = await supabase
      .from('desk_settings')
      .delete()
      .eq('key', PERIOD_END_KEY)
    if (error) throw new Error(error.message)
    return
  }
  const value = `${issueDate}/${end}`
  if (!isIsoDate(issueDate) || !customPeriodEnd(value, issueDate))
    throw new Error('Invalid period end date')
  const { error } = await supabase.from('desk_settings').upsert({
    key: PERIOD_END_KEY,
    value,
    updated_at: new Date().toISOString(),
  })
  if (error) throw new Error(error.message)
}
