import { pool } from "@/lib/db";
import { orgId } from "@/lib/org";
import type { Vehicle } from "@/lib/vehicles";
import type { Job } from "@/lib/jobs";
import type { FleetState } from "@/lib/fleet-labels";
import { FLEET_STATE_LABELS, FLEET_STATE_STYLES, FLEET_ROW_STYLES } from "@/lib/fleet-labels";

// Reexportate pentru compatibilitate (fișierele client importă din fleet-labels).
export type { FleetState };
export { FLEET_STATE_LABELS, FLEET_STATE_STYLES, FLEET_ROW_STYLES };

/** True dacă pauza are oră de sfârșit care a trecut deja. */
function pauseEnded(v: Vehicle): boolean {
  const raw = (v as unknown as { rest_end_at?: string | Date | null }).rest_end_at;
  if (!raw) return false;
  const end = new Date(raw).getTime();
  if (Number.isNaN(end)) return false;
  return end <= Date.now();
}

/** True dacă vehiculul are o pauză săptămânală în curs (nesfârșită încă). */
function weeklyRestActive(v: Vehicle): boolean {
  const x = v as unknown as {
    weekly_rest?: boolean | null;
    weekly_rest_end_at?: string | Date | null;
  };
  if (!x.weekly_rest) return false;
  if (!x.weekly_rest_end_at) return true;
  const end = new Date(x.weekly_rest_end_at).getTime();
  if (Number.isNaN(end)) return true;
  return end > Date.now();
}

/**
 * Starea unui vehicul în Planificare, derivată din datele reale.
 *
 * Cât timp mașina are o cursă planificată (și nu e în Tranzit / Staționare /
 * Indisponibil), starea ei e "Viitor" — indiferent dacă era Pending, Disponibil
 * sau în Pauză. Pauza și programul își văd de drum în coloanele lor; se schimbă
 * doar starea. Când cursa pornește → Tranzit.
 */
export function fleetState(
  v: Vehicle,
  currentJob: Job | null,
  _tz?: string // păstrat pentru compatibilitate cu apelurile existente
): FleetState {
  void _tz;
  if (!v.active) return "stationare";
  if (v.state_override === "stationare") return "stationare";
  if (currentJob && currentJob.status === "activ") return "tranzit";
  if (v.state_override === "indisponibil") return "indisponibil";
  if (currentJob && currentJob.status === "planificare") return "alocat";
  // După finalizarea unei curse, vehiculul rămâne "pending" până îl mută dispecerul.
  if (v.state_override === "pending") return "pending";
  if (v.pause && !pauseEnded(v)) return "pauza";
  if (weeklyRestActive(v)) return "pauza";
  if (!v.driver_id) return "indisponibil";
  return "disponibil";
}

/**
 * Șterge pauzele (scurte și săptămânale) expirate și programele terminate, ca
 * vehiculul să apară curat.
 *
 * Regulă: când o pauză (9h, 11h, 24h sau 45h) s-a terminat și mașina nu are nicio
 * cursă (planificată sau activă), programul se resetează — chiar dacă mai avea
 * timp rămas din el. Un program care începe abia după sfârșitul pauzei e
 * programul nou și rămâne. Dacă mașina are cursă, programul nu se atinge.
 */
export async function clearExpiredPauses() {
  const run = async (sql: string) => {
    try {
      await pool.query(sql);
    } catch {
      // se încearcă din nou la următoarea încărcare
    }
  };

  // 1) Resetarea programului după o pauză terminată, fără cursă între timp.
  //    Rulează ÎNAINTEA ștergerii pauzelor (are nevoie de ora lor de sfârșit).
  await run(
    `update vehicles v
        set program_start = null,
            program_end = null,
            program_start_at = null,
            program_end_at = null
      where (v.program_start is not null
             or v.program_end is not null
             or v.program_start_at is not null
             or v.program_end_at is not null)
        and (
              (v.pause = true
               and v.rest_end_at is not null
               and v.rest_end_at <= now()
               and (v.program_start_at is null or v.program_start_at < v.rest_end_at))
           or (v.weekly_rest = true
               and v.weekly_rest_end_at is not null
               and v.weekly_rest_end_at <= now()
               and (v.program_start_at is null or v.program_start_at < v.weekly_rest_end_at))
            )
        and not exists (
              select 1
                from jobs j
               where j.vehicle_id = v.id
                 and j.status in ('planificare', 'activ')
            )`
  );

  // 2) Cele trei curățări obișnuite rulează în paralel.
  await Promise.all([
    // pauza scurtă s-a terminat
    run(
      `update vehicles
          set pause = false,
              rest_dur_h = null,
              rest_start = null,
              rest_end = null,
              rest_start_at = null,
              rest_end_at = null
        where pause = true
          and rest_end_at is not null
          and rest_end_at <= now()`
    ),
    // programul zilei s-a terminat → dispare din tabel
    run(
      `update vehicles
          set program_start = null,
              program_end = null,
              program_start_at = null,
              program_end_at = null
        where program_end_at is not null
          and program_end_at <= now()`
    ),
    // pauza săptămânală s-a terminat → dispare din tabel (rămâne în istoric,
    // de unde aplicația recomandă pauza pentru săptămâna următoare)
    run(
      `update vehicles
          set weekly_rest = false,
              weekly_rest_type = null,
              weekly_rest_start = null,
              weekly_rest_end = null,
              weekly_rest_start_at = null,
              weekly_rest_end_at = null
        where weekly_rest = true
          and weekly_rest_end_at is not null
          and weekly_rest_end_at <= now()`
    ),
  ]);
}

/** Cursa curentă sau următoare (planificare / activ) pentru fiecare vehicul. */
export async function currentJobsByVehicle(
  vehicleIds: string[],
  opts?: { skipClear?: boolean }
): Promise<Map<string, Job>> {
  if (!opts?.skipClear) await clearExpiredPauses();
  if (vehicleIds.length === 0) return new Map();
  const { rows } = await pool.query<Job>(
    `select distinct on (vehicle_id) *
       from jobs
      where organization_id = $2
        and vehicle_id = any($1)
        and status in ('planificare', 'activ')
      order by vehicle_id, (status = 'activ') desc, start_at asc nulls last`,
    [vehicleIds, await orgId()]
  );
  const map = new Map<string, Job>();
  rows.forEach((j) => {
    if (j.vehicle_id) map.set(j.vehicle_id, j);
  });
  return map;
}

/** Toate cursele planificate (încă nepornite) ale fiecărui vehicul, în ordinea startului. */
export async function plannedJobsByVehicle(vehicleIds: string[]): Promise<Map<string, Job[]>> {
  const map = new Map<string, Job[]>();
  if (vehicleIds.length === 0) return map;
  const { rows } = await pool.query<Job>(
    `select *
       from jobs
      where organization_id = $2
        and vehicle_id = any($1)
        and status = 'planificare'
      order by vehicle_id, start_at asc nulls last, created_at asc`,
    [vehicleIds, await orgId()]
  );
  rows.forEach((j) => {
    if (!j.vehicle_id) return;
    const list = map.get(j.vehicle_id) ?? [];
    list.push(j);
    map.set(j.vehicle_id, list);
  });
  return map;
}

/** Ultima locație de descărcare (din ultima cursă finalizată) pentru fiecare vehicul. */
export async function lastUnloadPlaceByVehicle(vehicleIds: string[]): Promise<Map<string, string>> {
  if (vehicleIds.length === 0) return new Map();
  const { rows } = await pool.query<{ vehicle_id: string; unload_place: string | null }>(
    `select distinct on (vehicle_id) vehicle_id, unload_place
       from jobs
      where organization_id = $2
        and vehicle_id = any($1)
        and status = 'finalizat'
        and unload_place is not null
      order by vehicle_id, coalesce(end_at, start_at, created_at) desc`,
    [vehicleIds, await orgId()]
  );
  const map = new Map<string, string>();
  rows.forEach((r) => {
    if (r.unload_place) map.set(r.vehicle_id, r.unload_place);
  });
  return map;
}

/** Notița și tipul de echipaj (single / team) ale fiecărui vehicul. */
export async function vehicleExtrasByVehicle(
  vehicleIds: string[]
): Promise<Map<string, { note: string | null; crewType: string | null }>> {
  const map = new Map<string, { note: string | null; crewType: string | null }>();
  if (vehicleIds.length === 0) return map;
  const org = await orgId();
  try {
    const { rows } = await pool.query<{
      id: string;
      note: string | null;
      crew_type: string | null;
    }>(
      `select id, note, crew_type from vehicles where organization_id = $2 and id = any($1)`,
      [vehicleIds, org]
    );
    rows.forEach((r) => map.set(r.id, { note: r.note, crewType: r.crew_type }));
  } catch {
    // coloanele note / crew_type nu există încă
  }
  return map;
}

/** Ultimul tip de pauză săptămânală (45 / 24) al fiecărui vehicul. */
async function lastWeeklyRestTypeByVehicle(vehicleIds: string[]): Promise<Map<string, string>> {
  if (vehicleIds.length === 0) return new Map();
  const { rows } = await pool.query<{ vehicle_id: string; type: string }>(
    `select distinct on (vehicle_id) vehicle_id, type
       from vehicle_weekly_rest_log
      where organization_id = $2
        and vehicle_id = any($1)
      order by vehicle_id, start_at desc`,
    [vehicleIds, await orgId()]
  );
  const map = new Map<string, string>();
  rows.forEach((r) => map.set(r.vehicle_id, r.type));
  return map;
}

/** Sugestia pentru pauza săptămânală următoare: după 24h urmează 45h, altfel alternează. */
export async function weeklyRestSuggestionByVehicle(
  vehicleIds: string[]
): Promise<Map<string, "45" | "24">> {
  const last = await lastWeeklyRestTypeByVehicle(vehicleIds);
  const map = new Map<string, "45" | "24">();
  for (const id of vehicleIds) {
    const lastType = last.get(id);
    map.set(id, lastType === "24" ? "45" : lastType === "45" ? "24" : "45");
  }
  return map;
}

/** Salvează în istoric o pauză săptămânală pornită. */
async function logWeeklyRestStart(
  vehicleId: string,
  type: string,
  startAt: string,
  endAt: string
) {
  await pool.query(
    `insert into vehicle_weekly_rest_log (vehicle_id, type, start_at, end_at, organization_id)
     select v.id, $2, $3::timestamptz, $4::timestamptz, v.organization_id
       from vehicles v
      where v.id = $1 and v.organization_id = $5`,
    [vehicleId, type, startAt, endAt, await orgId()]
  );
}

/** Actualizare rapidă a unui vehicul din tabelul de Planificare. */
export async function patchVehicleQuick(
  id: string,
  fields: {
    driverId?: string | null;
    location?: string | null;
    pause?: boolean;
    programStart?: string | null;
    programEnd?: string | null;
    programStartAt?: string | null;
    programEndAt?: string | null;
    restDurH?: number | null;
    restStart?: string | null;
    restEnd?: string | null;
    restStartAt?: string | null;
    restEndAt?: string | null;
    weeklyRest?: boolean;
    weeklyRestType?: string | null;
    weeklyRestStart?: string | null;
    weeklyRestEnd?: string | null;
    weeklyRestStartAt?: string | null;
    weeklyRestEndAt?: string | null;
    stateOverride?: string | null;
    casesAdd?: string;
    casesRemove?: string;
    note?: string | null;
    crewType?: string | null;
  }
) {
  const sets: string[] = [];
  const vals: unknown[] = [id];
  if (fields.driverId !== undefined) {
    vals.push(fields.driverId || null);
    sets.push(`driver_id = $${vals.length}`);
  }
  if (fields.location !== undefined) {
    vals.push(fields.location || null);
    sets.push(`location = $${vals.length}`);
  }
  if (fields.pause !== undefined) {
    vals.push(fields.pause);
    sets.push(`pause = $${vals.length}`);
  }
  if (fields.programStart !== undefined) {
    vals.push(fields.programStart || null);
    sets.push(`program_start = $${vals.length}`);
  }
  if (fields.programEnd !== undefined) {
    vals.push(fields.programEnd || null);
    sets.push(`program_end = $${vals.length}`);
  }
  if (fields.programStartAt !== undefined) {
    vals.push(fields.programStartAt || null);
    sets.push(`program_start_at = $${vals.length}`);
  }
  if (fields.programEndAt !== undefined) {
    vals.push(fields.programEndAt || null);
    sets.push(`program_end_at = $${vals.length}`);
  }
  if (fields.restDurH !== undefined) {
    vals.push(fields.restDurH ?? null);
    sets.push(`rest_dur_h = $${vals.length}`);
  }
  if (fields.restStart !== undefined) {
    vals.push(fields.restStart || null);
    sets.push(`rest_start = $${vals.length}`);
  }
  if (fields.restEnd !== undefined) {
    vals.push(fields.restEnd || null);
    sets.push(`rest_end = $${vals.length}`);
  }
  if (fields.restStartAt !== undefined) {
    vals.push(fields.restStartAt || null);
    sets.push(`rest_start_at = $${vals.length}`);
  }
  if (fields.restEndAt !== undefined) {
    vals.push(fields.restEndAt || null);
    sets.push(`rest_end_at = $${vals.length}`);
  }
  if (fields.weeklyRest !== undefined) {
    vals.push(fields.weeklyRest);
    sets.push(`weekly_rest = $${vals.length}`);
  }
  if (fields.weeklyRestType !== undefined) {
    vals.push(fields.weeklyRestType || null);
    sets.push(`weekly_rest_type = $${vals.length}`);
  }
  if (fields.weeklyRestStart !== undefined) {
    vals.push(fields.weeklyRestStart || null);
    sets.push(`weekly_rest_start = $${vals.length}`);
  }
  if (fields.weeklyRestEnd !== undefined) {
    vals.push(fields.weeklyRestEnd || null);
    sets.push(`weekly_rest_end = $${vals.length}`);
  }
  if (fields.weeklyRestStartAt !== undefined) {
    vals.push(fields.weeklyRestStartAt || null);
    sets.push(`weekly_rest_start_at = $${vals.length}`);
  }
  if (fields.weeklyRestEndAt !== undefined) {
    vals.push(fields.weeklyRestEndAt || null);
    sets.push(`weekly_rest_end_at = $${vals.length}`);
  }
  if (fields.stateOverride !== undefined) {
    vals.push(fields.stateOverride || null);
    sets.push(`state_override = $${vals.length}`);
  }
  if (fields.casesAdd) {
    vals.push(fields.casesAdd);
    sets.push(`cases = array_append(coalesce(cases, '{}'), $${vals.length})`);
  }
  if (fields.casesRemove) {
    vals.push(fields.casesRemove);
    sets.push(`cases = array_remove(cases, $${vals.length})`);
  }
  if (fields.note !== undefined) {
    const text = typeof fields.note === "string" ? fields.note.trim() : "";
    vals.push(text || null);
    sets.push(`note = $${vals.length}`);
  }
  if (fields.crewType !== undefined) {
    const crew =
      fields.crewType === "team" || fields.crewType === "single" ? fields.crewType : null;
    vals.push(crew);
    sets.push(`crew_type = $${vals.length}`);
  }

  // Vehiculul e "pending" (după o cursă finalizată). Când dispecerul îi notează
  // o pauză, trece automat în Pauză; când îi notează un program, trece în
  // Disponibil (sau Alocat, dacă are o cursă planificată). La fel și pauza săptămânală. Dacă starea manuală
  // e trimisă explicit în același apel, aceasta rămâne cea care contează.
  const startsPause = fields.pause === true || fields.weeklyRest === true;
  const setsProgram = Boolean(
    fields.programStart || fields.programStartAt || fields.programEnd || fields.programEndAt
  );
  if (fields.stateOverride === undefined && (startsPause || setsProgram)) {
    sets.push(`state_override = case when state_override = 'pending' then null else state_override end`);
  }

  // Din meniul Stare, "Disponibil" / "Indisponibil" în timpul unei pauze
  // încheie pauza (pause = false + stare manuală). Dacă vehiculul era în Pauză
  // din cauza pauzei săptămânale, o încheiem și pe aceasta.
  if (
    fields.pause === false &&
    fields.stateOverride !== undefined &&
    fields.weeklyRest === undefined
  ) {
    sets.push(
      `weekly_rest = false`,
      `weekly_rest_type = null`,
      `weekly_rest_start = null`,
      `weekly_rest_end = null`,
      `weekly_rest_start_at = null`,
      `weekly_rest_end_at = null`
    );
  }

  if (
    fields.weeklyRest === true &&
    fields.weeklyRestType &&
    fields.weeklyRestStartAt &&
    fields.weeklyRestEndAt
  ) {
    await logWeeklyRestStart(
      id,
      fields.weeklyRestType,
      fields.weeklyRestStartAt,
      fields.weeklyRestEndAt
    );
  }

  if (sets.length === 0) return;
  vals.push(await orgId());
  await pool.query(
    `update vehicles set ${sets.join(", ")} where id = $1 and organization_id = $${vals.length}`,
    vals
  );
}
