// Job `coordinate`: sin secretos ni entorno. Lee las ejecuciones recientes del
// mismo workflow con GITHUB_TOKEN (actions: read), decide con decideRun y
// publica `proceed`, `upcoming_hours` y `reason` como salidas del job.
// Las entradas del despacho llegan por variables de entorno (nunca
// interpoladas en el script) y se validan en decideRun.
import { appendFileSync } from 'node:fs';
import { decideRun, WORKFLOWS, EXTERNAL_TITLE, SCHEDULE_TITLE } from './coordination.mjs';

const env = process.env;
const workflow = String(env.GITHUB_WORKFLOW_REF ?? '').split('@')[0].split('/').pop();

// La lectura debe abarcar la mayor ventana de cobertura del workflow: con 4 h
// fijas, el cron de descubrimiento (que llega con hasta 10 h de retraso) no veía
// la ejecución externa de las 11:17Z y repetía el ciclo.
export function lookbackMinutes(workflowFile) {
  const cycles = Object.values(WORKFLOWS[workflowFile]?.cycles ?? {});
  return Math.max(240, ...cycles.map((cycle) => cycle.coverMinutes ?? 0));
}

// Añade a cada ciclo (externo o de cron) su job productivo, para distinguir el trabajo real
// de un ensayo u omisión. Sin respuesta se deja sin anotar (se trata como antes).
export async function annotateExternalRuns({ fetchImpl = fetch, repo, token, runs, limit = 40 }) {
  if (!Array.isArray(runs)) return runs;
  const cycles = runs.filter((run) => [EXTERNAL_TITLE, SCHEDULE_TITLE].some((title) => String(run.display_title ?? '').startsWith(`${title} `))).slice(0, limit);
  await Promise.all(cycles.map(async (run) => {
    try {
      const response = await fetchImpl(`https://api.github.com/repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=20`, { headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' }, signal: AbortSignal.timeout(15_000) });
      if (!response.ok) return;
      const main = (await response.json())?.jobs?.find((job) => job.name !== 'Coordinar ciclo');
      if (main) run.mainJob = { name: main.name, conclusion: main.conclusion };
    } catch { /* sin anotación */ }
  }));
  return runs;
}

export async function fetchRecentRuns({ fetchImpl = fetch, repo, workflowFile, token, nowMs }) {
  const since = new Date(nowMs - lookbackMinutes(workflowFile) * 60_000).toISOString();
  const url = `https://api.github.com/repos/${repo}/actions/workflows/${workflowFile}/runs?created=%3E%3D${encodeURIComponent(since)}&per_page=100`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetchImpl(url, { headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' }, signal: AbortSignal.timeout(15_000) });
      if (response.ok) {
        const body = await response.json();
        return Array.isArray(body?.workflow_runs) ? body.workflow_runs : null;
      }
      if (response.status < 500 && response.status !== 429) return null;
    } catch { /* reintento acotado */ }
    await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
  }
  return null;
}

async function main() {
  const nowMs = Date.now();
  const runs = await fetchRecentRuns({ repo: env.GITHUB_REPOSITORY, workflowFile: workflow, token: env.GITHUB_TOKEN, nowMs });
  await annotateExternalRuns({ repo: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN, runs });
  const decision = decideRun({
    workflow,
    event: env.GITHUB_EVENT_NAME,
    ref: env.GITHUB_REF,
    actorId: env.GITHUB_ACTOR_ID,
    actor: env.GITHUB_ACTOR,
    triggeringActor: env.GITHUB_TRIGGERING_ACTOR,
    runAttempt: env.GITHUB_RUN_ATTEMPT,
    runId: Number(env.GITHUB_RUN_ID),
    nowMs,
    schedule: env.RADARRISAS_SCHEDULE,
    externalPrimary: env.RADARRISAS_EXTERNAL_PRIMARY === 'true',
    inputs: {
      trigger: env.INPUT_TRIGGER || 'manual',
      slot: env.INPUT_SLOT || '',
      upcoming_hours: env.INPUT_UPCOMING_HOURS ?? '',
      write_enabled: env.INPUT_WRITE_ENABLED === 'true',
    },
    runs,
  });
  const out = [`proceed=${decision.proceed}`, `upcoming_hours=${decision.upcomingHours}`, `reason=${decision.reason}`];
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${out.join('\n')}\n`);
  const line = `Coordinación: ${decision.proceed ? 'continúa' : 'se omite'} (${decision.reason}); horizonte ${decision.upcomingHours} h; ejecuciones leídas: ${runs ? runs.length : 'ninguna (API)'}.`;
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `### Coordinación\n\n- ${line}\n`);
  console.log(line);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    // Error inesperado: el respaldo programado continúa solo si es el único escritor.
    const proceed = process.env.GITHUB_EVENT_NAME === 'schedule' && process.env.RADARRISAS_EXTERNAL_PRIMARY !== 'true';
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `proceed=${proceed}\nupcoming_hours=0\nreason=coordinator_error\n`);
    console.log(`::warning::Error de coordinación (${String(error?.message).slice(0, 200)}); proceed=${proceed}.`);
  });
}
