// Programador externo de RadarRisas. Desplegado en Cloudflare SIN Cron Triggers
// (2026-12-07). Escribe en producción solo si el repositorio tiene
// vars.RADARRISAS_EXTERNAL_WRITE_ENABLED=true (y RADARRISAS_WRITE_ENABLED=true);
// si no, sus despachos son ensayos. Pausa inmediata: SCHEDULER_PAUSED=true.
//
// Un Cloudflare Worker con Cron Triggers despacha los workflows productivos de
// GitHub Actions mediante una GitHub App propia, instalada solo en risas-rm con
// el permiso mínimo «Actions: read and write». GitHub Actions sigue siendo el
// motor de ejecución: el Worker no lee secretos de Supabase, no decide el modo
// de escritura (lo decide el workflow con las variables del repositorio) y
// nunca reintenta un workflow fallido.
//
// Variables del Worker (secretos de Cloudflare, nunca en el repositorio):
//   GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID, GITHUB_APP_PRIVATE_KEY (PKCS#8 PEM),
//   HEALTHCHECKS_DISPATCHER_URL (opcional; ping propio del programador).

import { cycleOfRun, isDryRunJob } from '../coordination.mjs';

export const REPO = 'SebaFloresFuentes/risas-rm-scheduler-lab';
export const REF = 'main';

// Cron (UTC) → ciclo. Cloudflare admite 5 Cron Triggers en el plan gratuito;
// se usan 3. El `schedule` de GitHub se conserva como respaldo.
export const CYCLES = {
  '17 11 * * *': { name: 'discovery', workflow: 'discover-events.yml', inputs: { trigger: 'external_schedule' }, minGapMinutes: 360 },
  // La completa (cada 3 h, :41) solo se omite si ya hubo una ejecución en los
  // últimos 20 min: la de próximas 36 h de las :13 (28 min antes) no la bloquea.
  '41 */3 * * *': { name: 'commercial', workflow: 'verify-commercial.yml', inputs: { trigger: 'external_schedule', upcoming_hours: '0' }, minGapMinutes: 20 },
  // La de próximas 36 h no corre en las horas de la completa (esta la cubre).
  '13 * * * *': { name: 'commercial_upcoming', workflow: 'verify-commercial.yml', inputs: { trigger: 'external_schedule', upcoming_hours: '36' }, minGapMinutes: 25, skipUtcHourMultipleOf: 3 },
};

// Ensayo dirigido a staging: solo despacho manual autenticado, nunca por cron.
// staging-discover-events.yml corre en la rama de fase 2 con el entorno
// `staging` (sin secretos de producción) y su ingesta queda en simulación.
export const STAGING_TEST_CYCLE = { name: 'discovery', workflow: 'staging-discover-events.yml', ref: 'codex/fase2-p0', inputs: { trigger: 'external_schedule' }, minGapMinutes: 10 };

const API = 'https://api.github.com';
const UA = 'radarrisas-scheduler';

function b64url(bytes) {
  const s = typeof bytes === 'string' ? bytes : String.fromCharCode(...new Uint8Array(bytes));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToDer(pem) {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '');
  if (!body || /RSA PRIVATE KEY/.test(pem)) throw new Error('La clave debe estar en PKCS#8 (BEGIN PRIVATE KEY)');
  return Uint8Array.from(atob(body), (c) => c.charCodeAt(0)).buffer;
}

/** JWT RS256 de la App, válido 9 min (GitHub admite hasta 10) y fechado 60 s atrás por desfase de reloj. */
export async function appJwt(appId, privateKeyPem, nowMs = Date.now()) {
  const iat = Math.floor(nowMs / 1000) - 60;
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat, exp: iat + 540, iss: String(appId) }));
  const key = await crypto.subtle.importKey('pkcs8', pemToDer(privateKeyPem), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(signature)}`;
}

async function gh(fetchImpl, path, { method = 'GET', token, body } = {}) {
  const response = await fetchImpl(`${API}${path}`, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'user-agent': UA,
      'x-github-api-version': '2022-11-28',
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  const error = response.ok ? null : Object.assign(new Error(`GitHub ${method} ${path.split('?')[0]}: HTTP ${response.status}`), { status: response.status });
  if (error) throw error;
  return text ? JSON.parse(text) : null;
}

/** Token de instalación (1 h), restringido al repositorio y a actions. */
export async function installationToken(env, fetchImpl, nowMs) {
  const jwt = await appJwt(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY, nowMs);
  const result = await gh(fetchImpl, `/app/installations/${encodeURIComponent(env.GITHUB_APP_INSTALLATION_ID)}/access_tokens`, {
    method: 'POST', token: jwt, body: { repositories: [REPO.split('/')[1]], permissions: { actions: 'write' } },
  });
  if (!result?.token) throw new Error('GitHub no devolvió un token de instalación');
  return result.token;
}

// Debe coincidir con `jobs.coordinate.name` de ambos workflows (lo comprueba external-scheduler-workflows.test.mjs).
export const COORDINATE_JOB = 'Coordinar ciclo';
const ACTIVE = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested']);
const FAILED = new Set(['failure', 'timed_out', 'startup_failure', 'action_required']);

// Qué ciclo puede cubrir a cuál: el completo (horizonte 0) cubre también al de
// próximas 36 h; este último nunca cubre al completo. Una ejecución cuyo ciclo
// no se reconoce (manual) conserva la cautela anterior: cuenta como cubierta.
function compatibleCycle(runCycle, cycleName) {
  if (!runCycle) return true;
  return runCycle === cycleName || (runCycle === 'commercial' && cycleName === 'commercial_upcoming');
}

/**
 * Estado de cobertura de UNA ejecución respecto del ciclo que el Worker iba a
 * despachar. Solo cubre una ejecución que realmente hizo (o está haciendo) el
 * trabajo del ciclo: una omitida por `coordinate`, cancelada, fallida, de otro
 * horizonte o cuyo trabajo empezó fuera del intervalo no cubre nada. Si no se
 * puede comprobar (API caída), se conserva la cautela: cubre, marcada `unverified`.
 * Estados: covers | skipped | cancelled | failed | incompatible | stale.
 */
export async function runCoverage(fetchImpl, token, run, cycle, nowMs) {
  if (run.status === 'completed' && run.conclusion === 'cancelled') return { state: 'cancelled' };
  if (!compatibleCycle(cycleOfRun(run, cycle.workflow), cycle.name)) return { state: 'incompatible' };
  if (run.status === 'completed' && FAILED.has(run.conclusion)) return { state: 'failed' };
  let jobs;
  try { jobs = (await gh(fetchImpl, `/repos/${REPO}/actions/runs/${encodeURIComponent(run.id)}/jobs?filter=latest&per_page=20`, { token }))?.jobs; } catch { jobs = null; }
  if (!Array.isArray(jobs)) return { state: 'covers', unverified: true };
  const main = jobs.find((job) => job.name !== COORDINATE_JOB);
  // Sin job productivo todavía y sin ciclo reconocible (despacho manual): puede ser
  // un ensayo, así que no bloquea; si escribiera, `concurrency` la serializa.
  if (!main) {
    if (!ACTIVE.has(run.status)) return { state: 'covers', unverified: true };
    return cycleOfRun(run, cycle.workflow) ? { state: 'covers', pending: true } : { state: 'unknown_pending' };
  }
  if (main.conclusion === 'skipped') return { state: 'skipped' };
  if (isDryRunJob(main)) return { state: 'dry_run' };
  if (main.conclusion === 'cancelled') return { state: 'cancelled' };
  if (FAILED.has(main.conclusion)) return { state: 'failed' };
  const startedMs = Date.parse(main.started_at ?? '');
  if (Number.isFinite(startedMs) && startedMs < nowMs - cycle.minGapMinutes * 60_000) return { state: 'stale' };
  return { state: 'covers' };
}

// Presupuesto del plan gratuito (50 subpeticiones por invocación). El disparo `:13`
// hace ciclo y recuperación a la vez; con estos topes su peor caso es 32:
// token 1 + ciclo (ping 2, lista 1, trabajos 6, despacho 5) + recuperación (lista 1, trabajos 10, despacho 5, ping 1).
export const MAX_JOB_LOOKUPS = { cycle: 6, recovery: 10 };

/** ¿Hace falta leer los trabajos? Cancelada, fallida o de otro horizonte se descartan solo con la lista. */
const needsJobs = (run, cycle) => !(run.status === 'completed' && (run.conclusion === 'cancelled' || FAILED.has(run.conclusion)))
  && compatibleCycle(cycleOfRun(run, cycle.workflow), cycle.name);

async function listRuns(fetchImpl, token, path) {
  const runs = (await gh(fetchImpl, path, { token }))?.workflow_runs;
  // Sin la lista no hay evidencia: no se despacha a ciegas (el cron de GitHub respalda).
  if (!Array.isArray(runs)) throw new Error('GitHub devolvió una respuesta incompleta');
  return runs;
}

/**
 * Evita duplicados sin perder franjas: busca ejecuciones recientes del mismo
 * workflow y solo las que cubrieron de verdad el ciclo detienen el despacho.
 * Una ejecución fallida reciente tampoco se reintenta (el Worker nunca
 * relanza un fallo) pero se informa aparte: no es cobertura.
 */
export async function findCoverage(fetchImpl, token, cycle, nowMs) {
  const since = new Date(nowMs - cycle.minGapMinutes * 60_000).toISOString();
  const runs = await listRuns(fetchImpl, token, `/repos/${REPO}/actions/workflows/${cycle.workflow}/runs?branch=${cycle.ref ?? REF}&created=%3E%3D${encodeURIComponent(since)}&per_page=10`);
  const result = { covering: null, failed: null, ignored: {} };
  let lookups = 0;
  for (const run of runs) {
    // Agotado el tope, lo no revisado no cubre: se despacha (serializado por `concurrency`) y queda anotado.
    if (needsJobs(run, cycle) && ++lookups > MAX_JOB_LOOKUPS.cycle) { result.ignored.unchecked = (result.ignored.unchecked ?? 0) + 1; continue; }
    const coverage = await runCoverage(fetchImpl, token, run, cycle, nowMs);
    if (coverage.state === 'covers') { result.covering = { run, ...coverage }; break; }
    if (coverage.state === 'failed') result.failed ??= run;
    else result.ignored[coverage.state] = (result.ignored[coverage.state] ?? 0) + 1;
  }
  return result;
}

/**
 * Franja del disparo: `<ciclo>@<minuto UTC>`. Viaja como entrada `slot` y el
 * workflow la muestra en su `run-name` («external_schedule <slot>»), así que
 * una ejecución se puede reconocer por su título aunque la respuesta del
 * despacho se haya perdido.
 */
export function slotKey(cycle, nowMs) {
  return `${cycle.name}@${new Date(nowMs).toISOString().slice(0, 16)}Z`;
}

export async function findRunBySlot(fetchImpl, token, cycle, slot, nowMs) {
  const since = new Date(nowMs - 30 * 60_000).toISOString();
  const runs = await gh(fetchImpl, `/repos/${REPO}/actions/workflows/${cycle.workflow}/runs?branch=${cycle.ref ?? REF}&event=workflow_dispatch&created=%3E%3D${encodeURIComponent(since)}&per_page=20`, { token });
  return (runs?.workflow_runs ?? []).find((run) => String(run.display_title ?? '').includes(slot)) ?? null;
}

/**
 * Reintenta solo el despacho, ante 429/5xx o error de red; nunca ante 4xx de
 * autorización. Un 5xx o un corte de red pueden ocurrir DESPUÉS de que GitHub
 * creara la ejecución: antes de cada reintento se busca la franja y, si ya
 * existe, no se despacha otra (reintento sin duplicados).
 */
export async function dispatchWithRetry(fetchImpl, token, cycle, { retries = 2, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), slot, nowMs = Date.now() } = {}) {
  const inputs = slot ? { ...cycle.inputs, slot } : cycle.inputs;
  for (let attempt = 0; ; attempt += 1) {
    if (attempt > 0 && slot) {
      const existing = await findRunBySlot(fetchImpl, token, cycle, slot, nowMs);
      if (existing) return { workflow_run_id: existing.id, recovered: true };
    }
    try {
      return await gh(fetchImpl, `/repos/${REPO}/actions/workflows/${cycle.workflow}/dispatches`, {
        method: 'POST', token, body: { ref: cycle.ref ?? REF, inputs, return_run_details: true },
      });
    } catch (error) {
      const retriable = !error.status || error.status === 429 || error.status >= 500;
      if (!retriable || attempt >= retries) throw error;
      await sleep(1000 * 2 ** attempt);
    }
  }
}

// Recuperación de ciclos omitidos. La verificación comercial se recupera sola (el
// horizonte se amplía si falta una completa); el descubrimiento, que es diario, no.
export const DISCOVERY_RECOVERY = { cycle: { name: 'discovery', workflow: 'discover-events.yml', inputs: { trigger: 'external_schedule' }, minGapMinutes: 1560 }, attemptGapMinutes: 360 };

/**
 * Despacha un descubrimiento solo si en 26 h no hubo ninguno real (con escritura)
 * correcto o en curso, y como mucho un intento propio cada 6 h. Los ensayos no
 * cuentan como ciclo cubierto. El modo de escritura lo sigue decidiendo el workflow.
 */
export async function recoverDiscovery(env, { fetchImpl = fetch, nowMs = Date.now(), sleep, getToken } = {}) {
  const { cycle, attemptGapMinutes } = DISCOVERY_RECOVERY;
  if (env.SCHEDULER_PAUSED === 'true') return { cycle: 'discovery_recovery', status: 'paused' };
  try {
    const token = await (getToken ? getToken() : installationToken(env, fetchImpl, nowMs));
    const since = new Date(nowMs - cycle.minGapMinutes * 60_000).toISOString();
    const runs = await listRuns(fetchImpl, token, `/repos/${REPO}/actions/workflows/${cycle.workflow}/runs?branch=${REF}&created=%3E%3D${encodeURIComponent(since)}&per_page=30`);
    const recentAttempt = runs.find((run) => cycleOfRun(run, cycle.workflow) === 'discovery' && String(run.display_title ?? '').startsWith('external_schedule ')
      && run.conclusion !== 'cancelled' && Date.parse(run.created_at) >= nowMs - attemptGapMinutes * 60_000);
    if (recentAttempt) return { cycle: 'discovery_recovery', status: 'skipped_recent_attempt', runId: recentAttempt.id };
    let lookups = 0;
    let unchecked = 0;
    for (const run of runs) {
      if (needsJobs(run, cycle) && ++lookups > MAX_JOB_LOOKUPS.recovery) { unchecked += 1; continue; }
      const coverage = await runCoverage(fetchImpl, token, run, cycle, nowMs);
      if (coverage.state === 'covers') return { cycle: 'discovery_recovery', status: 'not_needed', runId: run.id };
    }
    const slot = slotKey(cycle, nowMs);
    const outcome = { cycle: 'discovery_recovery', status: 'dispatched', slot, run: await dispatchWithRetry(fetchImpl, token, cycle, { sleep, slot, nowMs }), ...(unchecked ? { unchecked } : {}) };
    await ping(fetchImpl, env.HEALTHCHECKS_DISPATCHER_URL, '', JSON.stringify(outcome));
    return outcome;
  } catch (error) {
    await ping(fetchImpl, env.HEALTHCHECKS_DISPATCHER_URL, '/fail', `discovery_recovery: ${error.message}`);
    throw error;
  }
}

async function ping(fetchImpl, url, suffix, body) {
  if (!url) return;
  try { await fetchImpl(`${url}${suffix}`, { method: 'POST', body: String(body ?? '').slice(0, 1000) }); } catch { /* la vigilancia nunca bloquea el despacho */ }
}

export async function runCycle(cron, env, { fetchImpl = fetch, nowMs = Date.now(), sleep, cycleOverride, getToken } = {}) {
  const cycle = cycleOverride ?? CYCLES[cron];
  if (!cycle) throw new Error(`Cron no reconocido: ${cron}`);
  if (cycle.skipUtcHourMultipleOf && new Date(nowMs).getUTCHours() % cycle.skipUtcHourMultipleOf === 0) {
    return { cycle: cycle.name, status: 'skipped_covered_by_full_cycle' };
  }
  // Interruptor de emergencia del Worker (variable de Cloudflare): no despacha
  // nada y lo deja dicho en Healthchecks. El cron de GitHub sigue de respaldo.
  if (env.SCHEDULER_PAUSED === 'true') {
    const outcome = { cycle: cycle.name, status: 'paused' };
    await ping(fetchImpl, env.HEALTHCHECKS_DISPATCHER_URL, '', JSON.stringify(outcome));
    return outcome;
  }
  await ping(fetchImpl, env.HEALTHCHECKS_DISPATCHER_URL, '/start');
  try {
    const token = await (getToken ? getToken() : installationToken(env, fetchImpl, nowMs));
    const coverage = await findCoverage(fetchImpl, token, cycle, nowMs);
    const ignored = Object.keys(coverage.ignored).length ? { ignored: coverage.ignored } : {};
    const outcome = coverage.covering
      ? { cycle: cycle.name, status: 'skipped_recent_run', runId: coverage.covering.run.id, event: coverage.covering.run.event, ...(coverage.covering.unverified ? { unverified: true } : {}), ...ignored }
      : coverage.failed
        ? { cycle: cycle.name, status: 'skipped_recent_failed', runId: coverage.failed.id, event: coverage.failed.event, ...ignored }
        : { ...ignored, cycle: cycle.name, status: 'dispatched', slot: slotKey(cycle, nowMs), run: await dispatchWithRetry(fetchImpl, token, cycle, { sleep, slot: slotKey(cycle, nowMs), nowMs }) };
    await ping(fetchImpl, env.HEALTHCHECKS_DISPATCHER_URL, '', JSON.stringify(outcome));
    return outcome;
  } catch (error) {
    await ping(fetchImpl, env.HEALTHCHECKS_DISPATCHER_URL, '/fail', `${cycle.name}: ${error.message}`);
    throw error;
  }
}

/**
 * Autoprueba de SOLO LECTURA (primera configuración). Comprueba la
 * autenticación de la App y su alcance efectivo sin despachar nada:
 * - con el JWT: la App y sus instalaciones (permisos y selección de repositorios);
 * - con un token de instalación pedido solo con metadata/actions de lectura:
 *   los repositorios visibles y los workflows y la última ejecución de cada
 *   ciclo. Nunca llama a /dispatches, /rerun, /cancel ni a ningún método de escritura.
 * Devuelve solo nombres, identificadores públicos y estados; nunca tokens ni claves.
 */
export async function readOnlySelfTest(env, fetchImpl = fetch, nowMs = Date.now()) {
  const get = (path, token) => gh(fetchImpl, path, { token });
  const jwt = await appJwt(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY, nowMs);
  const app = await get('/app', jwt);
  const installations = await get('/app/installations', jwt);
  const issued = await gh(fetchImpl, `/app/installations/${encodeURIComponent(env.GITHUB_APP_INSTALLATION_ID)}/access_tokens`, {
    method: 'POST', token: jwt, body: { permissions: { metadata: 'read', actions: 'read' } },
  });
  if (!issued?.token) throw new Error('GitHub no devolvió un token de instalación');
  const repos = await get('/installation/repositories?per_page=100', issued.token);
  const workflows = await get(`/repos/${REPO}/actions/workflows?per_page=100`, issued.token);
  const latest = {};
  for (const file of [...new Set(Object.values(CYCLES).map((c) => c.workflow))]) {
    const runs = await get(`/repos/${REPO}/actions/workflows/${file}/runs?branch=${REF}&per_page=1`, issued.token);
    const run = runs?.workflow_runs?.[0];
    latest[file] = run ? { id: run.id, event: run.event, status: run.status, conclusion: run.conclusion, created_at: run.created_at } : null;
  }
  return {
    app: { id: app.id, slug: app.slug, owner: app.owner?.login, permissions: app.permissions, events: app.events },
    installations: (installations ?? []).map((i) => ({ id: i.id, account: i.account?.login, repository_selection: i.repository_selection, permissions: i.permissions, suspended: Boolean(i.suspended_at) })),
    token: { permissions: issued.permissions, repository_selection: issued.repository_selection, expires_at: issued.expires_at },
    repositories: (repos?.repositories ?? []).map((r) => r.full_name),
    workflows: (workflows?.workflows ?? []).map((w) => ({ path: w.path, state: w.state })),
    latest_runs: latest,
  };
}

async function constantTimeEqual(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map((v) => crypto.subtle.digest('SHA-256', enc.encode(String(v)))));
  const ax = new Uint8Array(x); const ay = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < ax.length; i += 1) diff |= ax[i] ^ ay[i];
  return diff === 0;
}

const worker = {
  async scheduled(controller, env, ctx) {
    // Un solo token de instalación por invocación, compartido entre ciclo y recuperación.
    let token;
    const getToken = () => (token ??= installationToken(env, fetch, Date.now()));
    ctx.waitUntil(runCycle(controller.cron, env, { getToken }));
    // El disparo horario comprueba además si se perdió el descubrimiento del día.
    if (controller.cron === '13 * * * *') ctx.waitUntil(recoverDiscovery(env, { getToken }));
  },
  // Ninguna ruta HTTP despacha workflows. La única ruta es la autoprueba de
  // lectura, que solo existe si se carga el secreto SELFTEST_TOKEN (≥ 32
  // caracteres) y exige POST con ese token. Sin él, todo responde 404.
  async fetch(request, env = {}, _ctx, { fetchImpl = fetch } = {}) {
    const url = new URL(request.url);
    const expected = env.SELFTEST_TOKEN;
    if (!expected || String(expected).length < 32 || !['/selftest', '/staging-dispatch-test'].includes(url.pathname) || request.method !== 'POST') {
      return new Response('Not found', { status: 404 });
    }
    const provided = (request.headers.get('authorization') ?? '').replace(/^Bearer /, '');
    if (!(await constantTimeEqual(provided, expected))) return new Response('Not found', { status: 404 });
    try {
      if (url.pathname === '/staging-dispatch-test') {
        // Doble llave: token y variable explícita. Solo staging, sin escritura.
        // Sin ping al check del programador: un ensayo aislado lo activaría y,
        // sin Cron Triggers, acabaría en una alerta falsa por ausencia.
        if (env.STAGING_TEST_ENABLED !== 'true') return new Response('Not found', { status: 404 });
        const stagingEnv = { ...env, HEALTHCHECKS_DISPATCHER_URL: undefined };
        return Response.json({ ok: true, result: await runCycle(null, stagingEnv, { fetchImpl, cycleOverride: STAGING_TEST_CYCLE }) });
      }
      return Response.json({ ok: true, result: await readOnlySelfTest(env, fetchImpl) });
    } catch (error) {
      return Response.json({ ok: false, error: String(error.message).slice(0, 300) }, { status: 502 });
    }
  },
};

export default worker;
