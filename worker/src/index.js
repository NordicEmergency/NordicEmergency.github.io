// Status worker for nordicemergency.dk/status/ (Cloudflare Workers).
// Every few minutes (cron in wrangler.jsonc) it checks the services in docs/data/status.json from
// outside and keeps the state in KV; GET /status.json (and /) serves it to the status page and the footer dot.
// A probe passes on a 2xx answer within TIMEOUT_MS (redirects followed); a failed probe is retried once.
// A service is ok when all its probes pass, down when none does, degraded otherwise or when slow.
// A worse state needs two checks in a row before it is shown; a recovery shows at once.
// The data holds the current state, a count per day (90 days, Danish time) and the latest incidents.
// KV keeps incidents for 90 days; the page is served only those ended in the last INCIDENTS_SHOWN_DAYS
// (and any still ongoing), so the window can change later without losing history.
//
// KV is written only when something changes (a state, a pending check, an incident) and once an hour
// as a heartbeat, not on every check: the free plan allows 1,000 writes a day for the whole account.
// So the count per day is not stored check by check: the number of checks follows from the interval,
// and the degraded and down checks are added up from the periods a service spent in that state.

import config from '../../docs/data/status.json' with { type: 'json' }

const KEY = 'status.json'
const TIMEOUT_MS = 10_000
const SLOW_MS = 5_000
const RETRY_DELAY_MS = 5_000
const DAYS_KEPT = 90
const INCIDENTS_KEPT = 30
const INCIDENTS_SHOWN_DAYS = 14
const RANK = { ok: 0, degraded: 1, down: 2 }

async function probeOnce(url) {
  const started = Date.now()
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'User-Agent': 'NES status check (+https://nordicemergency.dk/status/)', 'Cache-Control': 'no-cache' },
      cf: { cacheTtl: 0 },
    })
    await res.arrayBuffer()
    return { ok: res.ok, ms: Date.now() - started, code: res.status }
  } catch (e) {
    return { ok: false, ms: Date.now() - started, error: e.name }
  }
}

async function probe(url) {
  const first = await probeOnce(url)
  if (first.ok) return first
  await new Promise((r) => setTimeout(r, RETRY_DELAY_MS))
  return probeOnce(url)
}

async function checkService(service) {
  const results = await Promise.all(service.probes.map(probe))
  const passed = results.filter((r) => r.ok)
  const ms = Math.max(...results.map((r) => r.ms))
  let status = 'degraded'
  if (passed.length === 0) status = 'down'
  else if (passed.length === results.length) status = ms > SLOW_MS ? 'degraded' : 'ok'
  for (const [i, r] of results.entries()) {
    console.log(`${service.id} ${service.probes[i]} ${r.ok ? 'ok' : 'FAIL'} ${r.code ?? r.error} ${r.ms} ms`)
  }
  return { status, ms }
}

const PERIOD_MS = config.interval_minutes * 60_000 // must match the cron in wrangler.jsonc
const HEARTBEAT_MS = 60 * 60_000
const DEGRADED = 0
const DOWN = 1

const dayFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Copenhagen', year: 'numeric', month: '2-digit', day: '2-digit' })
const offsetFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Copenhagen', timeZoneName: 'longOffset' })

/** The calendar day in Denmark, as YYYY-MM-DD. */
const danishDay = (t) => dayFmt.format(new Date(t))

/** The day n days after (or before, n < 0) YYYY-MM-DD. */
function addDays(day, n) {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
}

const midnights = new Map()
/** Midnight in Denmark at the start of YYYY-MM-DD, in ms since the epoch. */
function danishMidnight(day) {
  let t = midnights.get(day)
  if (t !== undefined) return t
  const [y, m, d] = day.split('-').map(Number)
  const utc = Date.UTC(y, m - 1, d)
  // Denmark changes its clocks at 01:00 UTC, so the offset at 00:00 UTC is the one at local midnight.
  const name = offsetFmt.formatToParts(utc).find((p) => p.type === 'timeZoneName').value // GMT+01:00
  const [, sign, hh, mm] = name.match(/GMT(?:([+-])(\d\d):(\d\d))?/) ?? []
  t = utc - (sign === '-' ? -1 : 1) * ((Number(hh) || 0) * 60 + (Number(mm) || 0)) * 60_000
  midnights.set(day, t)
  return t
}

/** The cron slot a check at time t belongs to. */
const slot = (t) => Math.floor(t / PERIOD_MS) * PERIOD_MS
/** The number of cron slots in [a, b). */
const slotsIn = (a, b) => Math.max(0, Math.ceil(b / PERIOD_MS) - Math.ceil(a / PERIOD_MS))

/** Adds the checks in [a, b) to days[day][id][which], split by Danish day. */
function addChecks(days, id, which, a, b) {
  while (a < b) {
    const day = danishDay(a)
    const end = Math.min(b, danishMidnight(addDays(day, 1)))
    const row = ((days[day] ||= {})[id] ||= [0, 0])
    row[which] += slotsIn(a, end)
    a = end
  }
}

/**
 * The stored state, version 2:
 * - services: id → { status, since, pending? }
 * - first: id → when the service was first checked (its checks per day count from then)
 * - days: day → id → [degraded, down] checks, for the periods that have ended
 * - legacyDays: day → id → [checks, degraded, down], counted check by check before version 2
 * - incidents, and heartbeat: the last write.
 * Version 1 (the served format, written on every check) is converted on first read.
 */
function migrate(prev, now) {
  if (prev.v === 2) return prev
  const today = danishDay(now)
  const first = {}
  const days = {}
  const legacyDays = {}
  for (const day of Object.keys(prev.days || {}).sort()) {
    for (const [id, row] of Object.entries(prev.days[day])) {
      first[id] ??= new Date(danishMidnight(day)).toISOString()
      if (day === today) (days[day] ||= {})[id] = [row[1], row[2]]
      else (legacyDays[day] ||= {})[id] = row
    }
  }
  const services = {}
  for (const [id, { status, since, pending }] of Object.entries(prev.services || {})) {
    services[id] = pending ? { status, since, pending } : { status, since }
  }
  return { v: 2, heartbeat: prev.checkedAt ?? null, services, first, days, legacyDays, incidents: prev.incidents || [] }
}

/** Runs every check and folds the result into the stored state. Returns the new state and whether to write it. */
export async function update(prev, now = new Date()) {
  const state = migrate(prev, now)
  const nowIso = now.toISOString()
  const checked = await Promise.all(config.services.map(async (s) => [s.id, await checkService(s)]))

  const services = {}
  const first = { ...state.first }
  const days = structuredClone(state.days)
  const incidents = structuredClone(state.incidents)

  for (const [id, { status: seen }] of checked) {
    const before = state.services[id]
    first[id] ??= nowIso
    const shown = before?.status ?? seen
    // A worse state is shown only when two checks in a row agree: cron runs on whichever Cloudflare
    // machine is free, sometimes far away, and a single slow or failed check is often that machine.
    // A recovery is shown at once.
    let status = shown
    let pending
    if (seen === 'ok' || seen === shown) status = seen
    else if (before?.pending) status = seen
    else pending = { status: seen, since: nowIso }
    const since = status === shown && before ? before.since : (before?.pending?.since ?? nowIso)
    services[id] = pending ? { status, since, pending } : { status, since }

    // A degraded or down period that ends is added to the count per day.
    if (before && before.status !== 'ok' && status !== before.status) {
      addChecks(days, id, before.status === 'down' ? DOWN : DEGRADED, slot(Date.parse(before.since)), slot(Date.parse(since)))
    }

    const open = incidents.find((x) => x.id === id && !x.end)
    if (status === 'ok') {
      if (open) open.end = nowIso
    } else if (open) {
      if (RANK[status] > RANK[open.status]) open.status = status
    } else {
      incidents.unshift({ id, status, start: since })
    }
  }

  // Services no longer in the config drop out of the current state but keep their history.
  const oldest = addDays(danishDay(now), -(DAYS_KEPT - 1))
  const recent = (o) => Object.fromEntries(Object.entries(o).filter(([d]) => d >= oldest))
  const next = {
    v: 2,
    heartbeat: state.heartbeat,
    services,
    first,
    days: recent(days),
    legacyDays: recent(state.legacyDays),
    incidents: incidents.filter((x) => !x.end || danishDay(Date.parse(x.end)) >= oldest).slice(0, INCIDENTS_KEPT),
  }
  const changed = prev.v !== 2 || JSON.stringify({ ...next, heartbeat: 0 }) !== JSON.stringify({ ...state, heartbeat: 0 })
  const due = !state.heartbeat || now - Date.parse(state.heartbeat) >= HEARTBEAT_MS - PERIOD_MS / 2
  if (changed || due) next.heartbeat = nowIso
  return { state: next, write: changed || due }
}

/** The data the status page reads (unchanged since version 1): checkedAt, services, days, incidents. */
export function serve(stored, now = new Date()) {
  const state = migrate(stored, now)
  const t = now.getTime()
  const end = slot(t) + PERIOD_MS
  const today = danishDay(t)
  const open = {}
  for (const [id, s] of Object.entries(state.services)) {
    if (s.status !== 'ok') addChecks(open, id, s.status === 'down' ? DOWN : DEGRADED, slot(Date.parse(s.since)), end)
  }
  const days = {}
  for (let i = DAYS_KEPT - 1; i >= 0; i--) {
    const day = addDays(today, -i)
    const from = danishMidnight(day)
    const to = danishMidnight(addDays(day, 1))
    const out = {}
    for (const { id } of config.services) {
      const legacy = state.legacyDays[day]?.[id]
      if (legacy) { out[id] = legacy; continue }
      if (!state.first[id]) continue
      const checks = slotsIn(Math.max(from, slot(Date.parse(state.first[id]))), Math.min(to, end))
      if (!checks) continue
      const ended = state.days[day]?.[id] || [0, 0]
      const ongoing = open[day]?.[id] || [0, 0]
      const degraded = Math.min(checks, ended[0] + ongoing[0])
      const down = Math.min(checks - degraded, ended[1] + ongoing[1])
      out[id] = [checks, degraded, down]
    }
    if (Object.keys(out).length) days[day] = out
  }
  // Between heartbeats the latest check is the last cron slot (a minute's grace for it to finish).
  // With no heartbeat for a while the cron has stopped, and the page shows the data as stale.
  const heartbeat = Date.parse(state.heartbeat)
  const alive = t - heartbeat <= HEARTBEAT_MS + 2 * PERIOD_MS
  const checkedAt = new Date(alive ? Math.max(heartbeat, slot(t - 60_000)) : heartbeat).toISOString()
  const shownFrom = addDays(today, -(INCIDENTS_SHOWN_DAYS - 1))
  const incidents = state.incidents.filter((x) => !x.end || danishDay(Date.parse(x.end)) >= shownFrom)
  return { checkedAt, intervalMinutes: config.interval_minutes, services: state.services, days, incidents }
}

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS' }

export default {
  async scheduled(_event, env) {
    const prev = (await env.STATUS.get(KEY, 'json')) || {}
    const { state, write } = await update(prev)
    if (write) await env.STATUS.put(KEY, JSON.stringify(state))
    console.log(`checked: ${Object.entries(state.services).map(([id, s]) => `${id}=${s.status}`).join(', ')}${write ? ' (saved)' : ''}`)
  },

  async fetch(request, env) {
    const { pathname } = new URL(request.url)
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
    if (!['/', '/status.json'].includes(pathname) || !['GET', 'HEAD'].includes(request.method)) {
      return new Response('Not found', { status: 404, headers: CORS })
    }
    const stored = await env.STATUS.get(KEY, 'json')
    if (!stored) return new Response('{}', { status: 503, headers: { ...CORS, 'Content-Type': 'application/json' } })
    return new Response(JSON.stringify(serve(stored)), {
      headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=60' },
    })
  },
}
