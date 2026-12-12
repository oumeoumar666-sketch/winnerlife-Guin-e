'use strict';

// Compétition de course 3D (F1 et MotoGP), arbitrée par le serveur.
//
// Principe : le joueur n'envoie que ses commandes (gauche/droite, gaz, frein).
// Le serveur calcule la vitesse, la position, les tours et l'ordre d'arrivée.
// Aucune position ni aucun résultat ne vient du téléphone.
//
// Format du tournoi (16 pilotes) : 16 → 8 → 4 → 2 → 1.
// Chaque manche est une course de 5 tours minimum. Les derniers de chaque
// manche sont éliminés ; le vainqueur de la finale est champion.
//
// Le module est volontairement testable sans Socket.IO : il expose `tick()`,
// accepte une horloge injectée et diffuse ses événements par un callback.

const { ApiError, newId } = require('./store');

const TICK_MS = 50;
const SNAPSHOT_MS = 100;
const COUNTDOWN_MS = 5_000;
const FINISH_GRACE_MS = 15_000;
const RACE_TIMEOUT_MS = 240_000;
const FIELD_SIZE = 16;
const MIN_LAPS = 5;
const MAX_LAPS = 10;
const MAX_INPUT_RATE = 40; // messages par seconde et par pilote

// ---------------------------------------------------------------------------
// Véhicules (modèles originaux, réglages équilibrés)
// ---------------------------------------------------------------------------

const VEHICLES = {
  // Formule 1
  f1_rossa: {
    id: 'f1_rossa', type: 'f1', name: 'Scuderia Rossa', short: 'Rossa',
    color: '#E10600', accent: '#FFD166', accel: 18.2, vmax: 57.0, grip: 1.02,
  },
  f1_silver: {
    id: 'f1_silver', type: 'f1', name: 'Flèche d’Argent', short: 'Flèche',
    color: '#C9CED6', accent: '#00D2BE', accel: 17.8, vmax: 58.0, grip: 1.0,
  },
  f1_bull: {
    id: 'f1_bull', type: 'f1', name: 'Taureau Bleu', short: 'Taureau',
    color: '#1E2A78', accent: '#FF3C3C', accel: 18.5, vmax: 56.4, grip: 1.01,
  },
  f1_papaya: {
    id: 'f1_papaya', type: 'f1', name: 'Papaye Racing', short: 'Papaye',
    color: '#FF8000', accent: '#47C7FC', accel: 17.6, vmax: 57.6, grip: 1.0,
  },
  f1_alpine: {
    id: 'f1_alpine', type: 'f1', name: 'Bleu Alpine', short: 'Alpine',
    color: '#2293D1', accent: '#FF87BC', accel: 17.2, vmax: 56.8, grip: 1.03,
  },
  f1_emeraude: {
    id: 'f1_emeraude', type: 'f1', name: 'Vert Émeraude', short: 'Émeraude',
    color: '#006F62', accent: '#CEDC00', accel: 16.9, vmax: 57.2, grip: 1.02,
  },
  f1_cyan: {
    id: 'f1_cyan', type: 'f1', name: 'Bleu Cyan', short: 'Cyan',
    color: '#00A0DE', accent: '#FFFFFF', accel: 16.7, vmax: 57.8, grip: 0.99,
  },
  f1_fauve: {
    id: 'f1_fauve', type: 'f1', name: 'Gris Fauve', short: 'Fauve',
    color: '#8C8C8C', accent: '#F2C14E', accel: 17.0, vmax: 56.2, grip: 1.0,
  },

  // MotoGP
  moto_borgo: {
    id: 'moto_borgo', type: 'moto', name: 'Rouge Borgo', short: 'Borgo',
    color: '#D40000', accent: '#FFFFFF', accel: 21.0, vmax: 52.0, grip: 1.04,
  },
  moto_nuit: {
    id: 'moto_nuit', type: 'moto', name: 'Bleu Nuit', short: 'Nuit',
    color: '#1E3FAE', accent: '#00E5FF', accel: 20.2, vmax: 52.8, grip: 1.02,
  },
  moto_repsol: {
    id: 'moto_repsol', type: 'moto', name: 'Aile Repsol', short: 'Repsol',
    color: '#FF6A00', accent: '#E10600', accel: 20.0, vmax: 53.0, grip: 1.01,
  },
  moto_orange: {
    id: 'moto_orange', type: 'moto', name: 'Orange Factory', short: 'Orange',
    color: '#FF6600', accent: '#111111', accel: 21.5, vmax: 51.4, grip: 1.03,
  },
  moto_noir: {
    id: 'moto_noir', type: 'moto', name: 'Noir Argent', short: 'Argent',
    color: '#2B2B2B', accent: '#C0C0C0', accel: 20.4, vmax: 52.2, grip: 1.0,
  },
  moto_ciel: {
    id: 'moto_ciel', type: 'moto', name: 'Bleu Ciel', short: 'Ciel',
    color: '#3D8BFF', accent: '#FFFFFF', accel: 19.8, vmax: 52.6, grip: 1.02,
  },
  moto_turquoise: {
    id: 'moto_turquoise', type: 'moto', name: 'Turquoise', short: 'Turquoise',
    color: '#00B8A9', accent: '#F6416C', accel: 20.8, vmax: 51.0, grip: 1.05,
  },
  moto_violet: {
    id: 'moto_violet', type: 'moto', name: 'Violet Pramac', short: 'Violet',
    color: '#7B2FF7', accent: '#FFD166', accel: 20.6, vmax: 51.2, grip: 1.03,
  },
};

const VEHICLE_LIST = Object.values(VEHICLES);

function vehiclesFor(discipline) {
  return VEHICLE_LIST.filter((vehicle) => vehicle.type === discipline);
}

// ---------------------------------------------------------------------------
// Circuits : boucles fermées, échantillonnées tous les 4 mètres
// ---------------------------------------------------------------------------

const TRACK_DEFS = {
  baie_conakry: {
    id: 'baie_conakry',
    name: 'Baie de Conakry',
    city: 'Conakry',
    discipline: 'f1',
    width: 15,
    description: 'Circuit urbain rapide en bord de mer, deux longues lignes droites.',
    control: [
      { x: -160, z: -100 }, { x: -60, z: -135 }, { x: 60, z: -130 },
      { x: 150, z: -85 }, { x: 190, z: 0 }, { x: 175, z: 85 },
      { x: 120, z: 130 }, { x: 55, z: 120 }, { x: 15, z: 80 },
      { x: -30, z: 120 }, { x: -110, z: 130 }, { x: -175, z: 90 },
      { x: -195, z: 10 }, { x: -185, z: -60 },
    ],
  },
  kaloum_night: {
    id: 'kaloum_night',
    name: 'Kaloum Night',
    city: 'Kaloum',
    discipline: 'f1',
    width: 14,
    description: 'Tracé technique de nuit, virages serrés et relance vers le port.',
    control: [
      { x: -140, z: -120 }, { x: 0, z: -150 }, { x: 130, z: -110 },
      { x: 190, z: -20 }, { x: 170, z: 80 }, { x: 100, z: 120 },
      { x: 40, z: 95 }, { x: -20, z: 130 }, { x: -100, z: 140 },
      { x: -170, z: 100 }, { x: -195, z: 10 }, { x: -180, z: -70 },
    ],
  },
  fouta_djallon: {
    id: 'fouta_djallon',
    name: 'Fouta Djallon',
    city: 'Labé',
    discipline: 'moto',
    width: 12,
    description: 'MotoGP technique : enchaînements rapides sur les hauteurs.',
    control: [
      { x: -120, z: -90 }, { x: -10, z: -130 }, { x: 100, z: -100 },
      { x: 150, z: -20 }, { x: 120, z: 60 }, { x: 60, z: 80 },
      { x: 30, z: 130 }, { x: -50, z: 140 }, { x: -110, z: 100 },
      { x: -150, z: 30 }, { x: -150, z: -40 },
    ],
  },
  sangareya: {
    id: 'sangareya',
    name: 'Sangaréya',
    city: 'Kankan',
    discipline: 'moto',
    width: 13,
    description: 'Grande courbe de vitesse et freinage tardif avant la ligne.',
    control: [
      { x: -160, z: -70 }, { x: -40, z: -125 }, { x: 90, z: -120 },
      { x: 180, z: -50 }, { x: 185, z: 50 }, { x: 110, z: 110 },
      { x: 30, z: 95 }, { x: -40, z: 130 }, { x: -140, z: 115 },
      { x: -190, z: 30 },
    ],
  },
};

function catmullRom(p0, p1, p2, p3, t) {
  const t2 = t * t;
  const t3 = t2 * t;
  const f = (a, b, c, d) =>
    0.5 *
    (2 * b +
      (-a + c) * t +
      (2 * a - 5 * b + 4 * c - d) * t2 +
      (-a + 3 * b - 3 * c + d) * t3);
  return { x: f(p0.x, p1.x, p2.x, p3.x), z: f(p0.z, p1.z, p2.z, p3.z) };
}

/** Échantillonne une boucle Catmull-Rom fermée à pas constant. */
function sampleClosedLoop(control, step = 4) {
  const n = control.length;
  if (n < 4) throw new Error('Un circuit exige au moins 4 points de contrôle.');
  const raw = [];
  const stepsPerSegment = 24;
  for (let i = 0; i < n; i += 1) {
    const p0 = control[(i - 1 + n) % n];
    const p1 = control[i];
    const p2 = control[(i + 1) % n];
    const p3 = control[(i + 2) % n];
    for (let s = 0; s < stepsPerSegment; s += 1) {
      raw.push(catmullRom(p0, p1, p2, p3, s / stepsPerSegment));
    }
  }

  const cumulative = [0];
  for (let i = 1; i <= raw.length; i += 1) {
    const a = raw[i - 1];
    const b = raw[i % raw.length];
    cumulative.push(cumulative[i - 1] + Math.hypot(b.x - a.x, b.z - a.z));
  }
  const rawLength = cumulative[raw.length];

  const count = Math.max(16, Math.round(rawLength / step));
  const actualStep = rawLength / count;
  const points = [];
  for (let i = 0; i < count; i += 1) {
    const target = i * actualStep;
    let low = 0;
    let high = raw.length;
    while (low + 1 < high) {
      const mid = (low + high) >> 1;
      if (cumulative[mid] <= target) low = mid;
      else high = mid;
    }
    const segment = cumulative[low + 1] - cumulative[low] || 1;
    const ratio = Math.min(1, Math.max(0, (target - cumulative[low]) / segment));
    const a = raw[low % raw.length];
    const b = raw[(low + 1) % raw.length];
    points.push({
      x: Math.round((a.x + (b.x - a.x) * ratio) * 10) / 10,
      z: Math.round((a.z + (b.z - a.z) * ratio) * 10) / 10,
    });
  }

  let length = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    length += Math.hypot(b.x - a.x, b.z - a.z);
  }
  return { points, length: Math.round(length * 10) / 10, step: actualStep };
}

function buildTracks() {
  const tracks = {};
  for (const def of Object.values(TRACK_DEFS)) {
    const sampled = sampleClosedLoop(def.control);
    const points = sampled.points;
    const n = points.length;
    const headings = points.map((point, index) => {
      const next = points[(index + 1) % n];
      return Math.atan2(next.x - point.x, next.z - point.z);
    });
    const curve = headings.map((heading, index) => {
      const next = headings[(index + 1) % n];
      let delta = next - heading;
      while (delta > Math.PI) delta -= Math.PI * 2;
      while (delta < -Math.PI) delta += Math.PI * 2;
      const a = points[index];
      const b = points[(index + 1) % n];
      const segment = Math.hypot(b.x - a.x, b.z - a.z) || 1;
      return delta / segment;
    });
    const cumulative = [0];
    for (let index = 0; index < n; index += 1) {
      const a = points[index];
      const b = points[(index + 1) % n];
      cumulative.push(
        cumulative[index] + Math.hypot(b.x - a.x, b.z - a.z),
      );
    }
    tracks[def.id] = {
      id: def.id,
      name: def.name,
      city: def.city,
      discipline: def.discipline,
      width: def.width,
      description: def.description,
      length: sampled.length,
      step: sampled.step,
      points,
      headings,
      curve,
      cumulative,
    };
  }
  return tracks;
}

const TRACKS = buildTracks();

function getTrack(trackId) {
  const track = TRACKS[trackId];
  if (!track) {
    throw new ApiError('track_not_found', 'Circuit inconnu', 404);
  }
  return track;
}

function publicTrack(track, laps) {
  return {
    id: track.id,
    name: track.name,
    city: track.city,
    discipline: track.discipline,
    width: track.width,
    description: track.description,
    length: track.length,
    points: track.points,
    laps,
  };
}

/** Index du point de circuit le plus proche d'une distance parcourue. */
function trackIndexAt(track, distance) {
  const length = track.length;
  let target = distance % length;
  if (target < 0) target += length;
  const cumulative = track.cumulative;
  let low = 0;
  let high = cumulative.length - 1;
  while (low + 1 < high) {
    const mid = (low + high) >> 1;
    if (cumulative[mid] <= target) low = mid;
    else high = mid;
  }
  return low;
}

/** Courbure signée (rad/m) au point visé. */
function curveAt(track, distance) {
  if (!track.curve?.length) return 0;
  return track.curve[trackIndexAt(track, distance)] ?? 0;
}

/** Données publiques d'un pilote, y compris les réglages utiles à la prédiction. */
function rosterEntry(car) {
  const stats = vehicleStats(car.vehicleId);
  return {
    racerId: car.racerId,
    userId: car.userId,
    bot: car.bot,
    name: car.name,
    vehicleId: car.vehicleId,
    color: car.color,
    accent: car.accent,
    type: car.type,
    slot: car.slot,
    startOffset: car.startOffset,
    stats: { accel: stats.accel, vmax: stats.vmax, grip: stats.grip },
  };
}

// ---------------------------------------------------------------------------
// Physique d'une voiture / moto
// ---------------------------------------------------------------------------

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function vehicleStats(vehicleId) {
  return VEHICLES[vehicleId] ?? VEHICLES.f1_rossa;
}

function gridSlot(slot) {
  const row = Math.floor(slot / 2);
  const column = slot % 2;
  return {
    startOffset: -(6 + row * 7.5),
    lateral: column === 0 ? -2.4 : 2.4,
  };
}

function createCar({ racer, slot, track }) {
  const stats = vehicleStats(racer.vehicleId);
  const grid = gridSlot(slot);
  return {
    racerId: racer.racerId,
    userId: racer.userId,
    bot: Boolean(racer.bot),
    name: racer.name,
    vehicleId: stats.id,
    color: stats.color,
    accent: stats.accent,
    type: stats.type,
    slot,
    startOffset: grid.startOffset,
    lateral: clamp(grid.lateral, -(track.width / 2 - 1.2), track.width / 2 - 1.2),
    speed: 0,
    traveled: 0,
    lap: 1,
    finished: false,
    finishTime: null,
    dnf: false,
    disconnected: false,
    lastInputAt: 0,
    input: { steer: 0, throttle: 0, brake: 0 },
  };
}

function neutralInput() {
  return { steer: 0, throttle: 0, brake: 0 };
}

function sanitizeInput(input) {
  const steer = Number(input?.steer);
  const throttle = Number(input?.throttle);
  const brake = Number(input?.brake);
  return {
    steer: clamp(Number.isFinite(steer) ? steer : 0, -1, 1),
    throttle: clamp(Number.isFinite(throttle) ? throttle : 0, 0, 1),
    brake: clamp(Number.isFinite(brake) ? brake : 0, 0, 1),
  };
}

function botInput(car, race, elapsedSeconds) {
  const stats = vehicleStats(car.vehicleId);
  const desired =
    Math.sin(elapsedSeconds * 0.55 + car.slot * 1.7) * (race.track.width * 0.22);
  const ahead =
    car.startOffset + car.traveled + Math.max(8, car.speed * 0.9);
  const curvature = curveAt(race.track, ahead);
  const counterSteer = clamp(
    (curvature * car.speed * car.speed * 0.045) / 8.4,
    -0.95,
    0.95,
  );
  const steer = clamp(
    (desired - car.lateral) * 0.55 + counterSteer,
    -1,
    1,
  );
  const safeSpeed =
    stats.vmax * clamp(1.08 - Math.abs(curvature) * 6.5, 0.45, 1);
  const throttle = car.speed < safeSpeed * 0.99 ? 1 : 0;
  const brake = car.speed > safeSpeed + 3 ? 0.6 : 0;
  return { steer, throttle, brake };
}

/**
 * Avance une voiture d'un pas de temps. Fonction pure vis-à-vis du serveur :
 * seules les commandes du pilote et l'état précédent comptent.
 */
function stepCar(car, dt, race) {
  const stats = vehicleStats(car.vehicleId);
  const track = race.track;
  const half = track.width / 2;
  const edge = half - 0.9;
  const input = car.bot
    ? botInput(car, race, Math.max(0, (race.elapsedMs ?? 0) / 1000))
    : car.input;

  const speedFactor = clamp(car.speed / 16, 0.32, 1);
  car.lateral += input.steer * 8.4 * stats.grip * speedFactor * dt;

  // Les virages exigent de ralentir : au-delà de la vitesse d'adhérence, la
  // voiture glisse vers l'extérieur et perd de la vitesse. Sans freinage, le
  // pilote sort de la piste.
  const ahead = car.startOffset + car.traveled + Math.max(8, car.speed * 0.9);
  const curvature = curveAt(track, ahead);
  const safeSpeed =
    stats.vmax * clamp(1.08 - Math.abs(curvature) * 6.5, 0.45, 1);
  car.lateral -= curvature * car.speed * car.speed * 0.045 * dt;
  if (car.speed > safeSpeed) {
    car.speed -= (car.speed - safeSpeed) * 1.4 * dt;
  }

  if (car.lateral < -edge) {
    car.lateral = -edge;
    car.speed *= 0.985;
  } else if (car.lateral > edge) {
    car.lateral = edge;
    car.speed *= 0.985;
  }

  const offTrack = Math.abs(car.lateral) > half - 2;
  const vmax = stats.vmax * (offTrack ? 0.45 : 1);

  if (input.throttle > 0) car.speed += stats.accel * input.throttle * dt;
  if (input.brake > 0) car.speed -= 25 * input.brake * dt;
  if (input.throttle <= 0 && input.brake <= 0) car.speed -= 4.5 * dt;
  if (offTrack) car.speed -= 9 * dt;

  car.speed = clamp(car.speed, 0, vmax);
  car.traveled += car.speed * dt;

  const distance = car.startOffset + car.traveled;
  car.lap = clamp(Math.floor(Math.max(0, distance) / track.length) + 1, 1, race.laps);

  const finishDistance = race.laps * track.length;
  if (!car.finished && distance >= finishDistance) {
    car.finished = true;
    car.lap = race.laps;
    car.finishTime = race.elapsedMs;
    car.speed = Math.min(car.speed, stats.vmax * 0.6);
    race.finishOrder.push(car.racerId);
    if (!race.firstFinishAt) race.firstFinishAt = race.elapsedMs;
  }
}

/** Classement courant : arrivés d'abord, puis distance parcourue. */
function rankCars(cars) {
  return [...cars].sort((a, b) => {
    if (a.finished && b.finished) {
      return (a.finishTime ?? 0) - (b.finishTime ?? 0);
    }
    if (a.finished) return -1;
    if (b.finished) return 1;
    return b.traveled - a.traveled;
  });
}

function carDistance(car) {
  return Math.round((car.startOffset + car.traveled) * 10) / 10;
}

/** Nombre de pilotes conservés à la manche `stage` pour `participants` partants. */
function survivorTarget(stage, participants) {
  if (stage >= 3) return 1;
  const target = [8, 4, 2][stage] ?? 1;
  return Math.max(2, Math.min(target, participants));
}

const ROUND_NAMES = [
  'Manche 1 · Top 8',
  'Manche 2 · Top 4',
  'Demi-finale · Top 2',
  'Finale',
];

function roundName(stage) {
  return ROUND_NAMES[stage] ?? `Manche ${stage + 1}`;
}

// ---------------------------------------------------------------------------
// Persistance du tournoi de course (indépendante du stockage des soldes)
// ---------------------------------------------------------------------------

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function createRacingPersistence(store) {
  if (store && store.pool) {
    return {
      async loadAll() {
        const result = await store.pool.query(
          'select data from racing_tournaments order by updated_at asc',
        );
        return result.rows.map((row) => row.data);
      },
      async save(state) {
        const data = cloneJson(state);
        await store.pool.query(
          `insert into racing_tournaments (id, data, updated_at)
           values ($1, $2::jsonb, now())
           on conflict (id) do update set data = excluded.data, updated_at = now()`,
          [state.id, JSON.stringify(data)],
        );
      },
    };
  }

  const memory = new Map();
  return {
    async loadAll() {
      return [...memory.values()].map(cloneJson);
    },
    async save(state) {
      memory.set(state.id, cloneJson(state));
    },
  };
}

// Le `race.track` contient les points du circuit : inutile de le persister à
// chaque manche, il est reconstruit depuis `trackId` au chargement.
function persistable(state) {
  const copy = cloneJson(state);
  if (copy.race) {
    delete copy.race.track;
    delete copy.race.finishOrderLocked;
  }
  return copy;
}

// ---------------------------------------------------------------------------
// Gestionnaire de compétition
// ---------------------------------------------------------------------------

function racingRoom(tournamentId) {
  return `racing:${tournamentId}`;
}

class RacingManager {
  constructor({
    store,
    broadcast = () => {},
    clock = () => Date.now(),
    persistence = null,
    tickMs = TICK_MS,
    snapshotMs = SNAPSHOT_MS,
    countdownMs = COUNTDOWN_MS,
    finishGraceMs = FINISH_GRACE_MS,
    raceTimeoutMs = RACE_TIMEOUT_MS,
    manualTicks = false,
  }) {
    this.store = store;
    this.broadcast = broadcast;
    this.clock = clock;
    this.persistence = persistence ?? createRacingPersistence(store);
    this.tickMs = tickMs;
    this.snapshotMs = snapshotMs;
    this.countdownMs = countdownMs;
    this.finishGraceMs = finishGraceMs;
    this.raceTimeoutMs = raceTimeoutMs;
    this.manualTicks = manualTicks;
    this.states = new Map();
    this.timers = new Map();
    this.inputWindows = new Map(); // userId -> { startedAt, count }
  }

  async init() {
    const saved = await this.persistence.loadAll();
    for (const raw of saved) {
      const state = raw;
      if (!state?.id || !state.tournamentId) continue;
      if (state.race) {
        // Un redémarrage au milieu d'une course ne peut pas préserver la
        // physique : la manche est annulée, l'admin la relance.
        const active =
          state.race.status === 'countdown' || state.race.status === 'racing';
        if (active) {
          const round = state.rounds?.[state.rounds.length - 1];
          if (round && round.status === 'racing') {
            round.status = 'interrupted';
            round.interruptedReason =
              'Le serveur a redémarré pendant la course. Relancez la manche.';
          }
        }
        state.race = null;
        await this.persistence.save(persistable(state));
      }
      this.states.set(state.id, state);
    }
    return this;
  }

  list() {
    return [...this.states.values()].sort(
      (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0),
    );
  }

  get(id) {
    const state = this.states.get(String(id));
    if (!state) {
      throw new ApiError('racing_not_found', 'Compétition introuvable', 404);
    }
    return state;
  }

  async detail(id) {
    const state = this.get(id);
    const tournament = await this.store.getTournament(state.tournamentId);
    const entries = await this.store.listTournamentEntries(state.tournamentId);
    return {
      ...state,
      entryFeeGnf: tournament.entryFeeGnf,
      prizePoolGnf: tournament.prizePoolGnf,
      moneyStatus: tournament.status,
      entries: entries.map((entry) => ({
        userId: entry.userId,
        displayName: entry.displayName,
        phone: entry.phone,
        joinedAt: entry.joinedAt,
      })),
    };
  }

  async listWithMoney() {
    const rows = [];
    for (const state of this.list()) {
      try {
        const tournament = await this.store.getTournament(state.tournamentId);
        const entries = await this.store.listTournamentEntries(state.tournamentId);
        rows.push({
          ...state,
          entryFeeGnf: tournament.entryFeeGnf,
          prizePoolGnf: tournament.prizePoolGnf,
          moneyStatus: tournament.status,
          players: entries.length,
        });
      } catch (error) {
        // Une compétition orpheline (tournoi supprimé manuellement) ne doit
        // jamais casser la liste publique.
        rows.push({ ...state, players: 0 });
      }
    }
    return rows;
  }

  _assertAdminInput(input) {
    const name = String(input?.name ?? '').trim();
    if (name.length < 3 || name.length > 120) {
      throw new ApiError('invalid_name', 'Nom de la compétition invalide (3 à 120 caractères)');
    }
    const discipline = String(input?.discipline ?? '').trim();
    if (discipline !== 'f1' && discipline !== 'moto') {
      throw new ApiError('invalid_discipline', 'Discipline inconnue (f1 ou moto)');
    }
    const track = getTrack(String(input?.trackId ?? ''));
    if (track.discipline !== discipline) {
      throw new ApiError('invalid_track', 'Ce circuit ne correspond pas à la discipline');
    }
    const laps = Number(input?.laps ?? MIN_LAPS);
    if (!Number.isInteger(laps) || laps < MIN_LAPS || laps > MAX_LAPS) {
      throw new ApiError('invalid_laps', `Nombre de tours invalide (${MIN_LAPS} à ${MAX_LAPS})`);
    }
    const entryFeeGnf = Number(input?.entryFeeGnf ?? 0);
    if (!Number.isSafeInteger(entryFeeGnf) || entryFeeGnf < 0 || entryFeeGnf > 100_000_000) {
      throw new ApiError('invalid_entry_fee', 'Frais d’entrée invalides');
    }
    let prizeSplit = input?.prizeSplit ?? [60, 25, 15];
    if (!Array.isArray(prizeSplit) || prizeSplit.length !== 3) {
      throw new ApiError('invalid_prize_split', 'Répartition des prix invalide');
    }
    prizeSplit = prizeSplit.map((value) => Number(value));
    if (
      prizeSplit.some((value) => !Number.isInteger(value) || value < 0 || value > 100) ||
      prizeSplit.reduce((sum, value) => sum + value, 0) > 100
    ) {
      throw new ApiError('invalid_prize_split', 'La répartition doit totaliser 100 % au maximum');
    }
    return {
      name,
      discipline,
      trackId: track.id,
      laps,
      entryFeeGnf,
      prizeSplit,
      fillWithBots: input?.fillWithBots !== false,
      botSkill: clamp(Number(input?.botSkill ?? 0.94) || 0.94, 0.7, 1),
    };
  }

  async create(input, { actor = 'admin' } = {}) {
    const fields = this._assertAdminInput(input);
    const track = getTrack(fields.trackId);
    const tournament = await this.store.createTournament({
      name: fields.name,
      game: fields.discipline === 'f1' ? 'racing_f1' : 'racing_moto',
      format: 'knockout',
      entryFeeGnf: fields.entryFeeGnf,
      maxPlayers: FIELD_SIZE,
      rounds: 4,
      moveTimeMs: 60_000,
      prizePoolGnf: Number(input?.prizePoolGnf ?? 0),
    });
    const now = this.clock();
    const state = {
      id: newId('racing'),
      tournamentId: tournament.id,
      name: fields.name,
      discipline: fields.discipline,
      trackId: fields.trackId,
      laps: fields.laps,
      maxPlayers: FIELD_SIZE,
      entryFeeGnf: fields.entryFeeGnf,
      prizeSplit: fields.prizeSplit,
      fillWithBots: fields.fillWithBots,
      botSkill: fields.botSkill,
      status: 'open',
      stage: 0,
      selectedUserIds: [],
      vehicles: {},
      racers: [],
      rounds: [],
      eliminated: [],
      champion: null,
      race: null,
      payouts: null,
      settled: false,
      settlementError: null,
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
      trackName: track.name,
      trackCity: track.city,
    };
    this.states.set(state.id, state);
    await this.persistence.save(persistable(state));
    this.broadcast(state.id, 'racing_tournament_created', this.publicState(state));
    return this.detail(state.id);
  }

  publicState(state) {
    return {
      id: state.id,
      tournamentId: state.tournamentId,
      name: state.name,
      discipline: state.discipline,
      trackId: state.trackId,
      trackName: state.trackName,
      trackCity: state.trackCity,
      laps: state.laps,
      maxPlayers: state.maxPlayers,
      entryFeeGnf: state.entryFeeGnf,
      prizeSplit: state.prizeSplit,
      fillWithBots: state.fillWithBots,
      status: state.status,
      stage: state.stage,
      selectedUserIds: state.selectedUserIds,
      vehicles: state.vehicles,
      rounds: state.rounds.map((round) => ({
        index: round.index,
        name: round.name,
        status: round.status,
        participantIds: round.participantIds ?? [],
        results: round.results ?? null,
        startedAt: round.startedAt ?? null,
        finishedAt: round.finishedAt ?? null,
      })),
      champion: state.champion,
      payouts: state.payouts,
      settled: state.settled,
      settlementError: state.settlementError,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
    };
  }

  async update(id, input) {
    const state = this.get(id);
    if (state.status === 'finished' || state.status === 'cancelled') {
      throw new ApiError('racing_closed', 'Cette compétition est terminée', 409);
    }
    if (state.status === 'running') {
      throw new ApiError(
        'racing_started',
        'La compétition a commencé : seules les manches suivantes peuvent être lancées',
        409,
      );
    }
    if (input?.name !== undefined) {
      const name = String(input.name).trim();
      if (name.length < 3 || name.length > 120) {
        throw new ApiError('invalid_name', 'Nom de la compétition invalide');
      }
      state.name = name;
      await this.store.updateTournament(state.tournamentId, { name });
    }
    if (input?.fillWithBots !== undefined) state.fillWithBots = Boolean(input.fillWithBots);
    if (input?.botSkill !== undefined) {
      state.botSkill = clamp(Number(input.botSkill) || 0.94, 0.7, 1);
    }
    state.updatedAt = this.clock();
    await this.persistence.save(persistable(state));
    return this.detail(id);
  }

  async setGrid(id, userIds) {
    const state = this.get(id);
    if (state.status !== 'open') {
      throw new ApiError('racing_started', 'La grille ne peut plus être modifiée', 409);
    }
    if (!Array.isArray(userIds)) {
      throw new ApiError('invalid_grid', 'Liste de pilotes invalide');
    }
    const entries = await this.store.listTournamentEntries(state.tournamentId);
    const registered = new Set(entries.map((entry) => entry.userId));
    const unique = [...new Set(userIds.map(String))];
    for (const userId of unique) {
      if (!registered.has(userId)) {
        throw new ApiError('player_not_registered', 'Un pilote choisi n’est pas inscrit');
      }
    }
    if (unique.length > FIELD_SIZE) {
      throw new ApiError('invalid_grid', `La grille accepte au maximum ${FIELD_SIZE} pilotes`);
    }
    state.selectedUserIds = unique;
    state.updatedAt = this.clock();
    await this.persistence.save(persistable(state));
    return this.detail(id);
  }

  async setVehicle(id, userId, vehicleId) {
    const state = this.get(id);
    if (state.status !== 'open') {
      throw new ApiError('racing_started', 'Le modèle est verrouillé : la course a commencé', 409);
    }
    const vehicle = VEHICLES[String(vehicleId)];
    if (!vehicle || vehicle.type !== state.discipline) {
      throw new ApiError('invalid_vehicle', 'Modèle de véhicule inconnu');
    }
    state.vehicles[userId] = vehicle.id;
    state.updatedAt = this.clock();
    await this.persistence.save(persistable(state));
    return { vehicleId: vehicle.id };
  }

  async _resolveGrid(state) {
    const entries = await this.store.listTournamentEntries(state.tournamentId);
    const entryById = new Map(entries.map((entry) => [entry.userId, entry]));
    let selected = state.selectedUserIds.length
      ? state.selectedUserIds.filter((userId) => entryById.has(userId))
      : entries.map((entry) => entry.userId);
    if (selected.length < 2 && !state.fillWithBots) {
      throw new ApiError(
        'not_enough_players',
        'Sélectionnez au moins 2 pilotes ou activez les pilotes IA',
        409,
      );
    }

    // Les joueurs inscrits mais non retenus sont remboursés : ils ne doivent
    // jamais payer une course à laquelle ils ne participent pas.
    const selectedSet = new Set(selected);
    for (const entry of entries) {
      if (selectedSet.has(entry.userId)) continue;
      if (state.entryFeeGnf > 0) {
        await this.store.refundTournamentEntry(state.tournamentId, entry.userId);
      }
    }

    if (state.fillWithBots) {
      let botIndex = 0;
      while (selected.length < FIELD_SIZE) {
        botIndex += 1;
        selected.push({ bot: true, name: `Pilote IA ${botIndex}` });
      }
    }

    const vehicles = vehiclesFor(state.discipline);
    const used = new Set();
    const racers = selected.map((value, index) => {
      if (typeof value === 'object' && value?.bot) {
        const vehicle =
          vehicles.find((candidate) => !used.has(candidate.id)) ??
          vehicles[index % vehicles.length];
        used.add(vehicle.id);
        return {
          racerId: `bot:${index}`,
          userId: null,
          bot: true,
          name: value.name,
          vehicleId: vehicle.id,
        };
      }
      const userId = String(value);
      const entry = entryById.get(userId);
      let vehicleId = state.vehicles[userId];
      if (!vehicleId || VEHICLES[vehicleId]?.type !== state.discipline) {
        vehicleId = vehicles.find((vehicle) => !used.has(vehicle.id))?.id ?? vehicles[index % vehicles.length].id;
      }
      used.add(vehicleId);
      return {
        racerId: `user:${userId}`,
        userId,
        bot: false,
        name: entry?.displayName ?? 'Pilote',
        vehicleId,
      };
    });

    // La grille respecte l'ordre choisi par l'administrateur.
    state.racers = racers;
    return racers;
  }

  async launch(id) {
    const state = this.get(id);
    if (state.status === 'finished' || state.status === 'cancelled') {
      throw new ApiError('racing_closed', 'Cette compétition est terminée', 409);
    }
    if (state.race && (state.race.status === 'countdown' || state.race.status === 'racing')) {
      throw new ApiError('race_running', 'Une course est déjà en cours', 409);
    }

    // Reprise après interruption : on remplace la manche annulée.
    let lastRound = state.rounds[state.rounds.length - 1];
    if (lastRound && lastRound.status === 'interrupted') {
      state.rounds.pop();
      lastRound = state.rounds[state.rounds.length - 1] ?? null;
    }

    let participants;
    if (state.stage === 0) {
      const racers = await this._resolveGrid(state);
      participants = racers;
      await this.store.updateTournament(state.tournamentId, { status: 'running' });
    } else {
      const qualified = lastRound?.qualified ?? [];
      const byId = new Map(state.racers.map((racer) => [racer.racerId, racer]));
      participants = qualified.map((racerId) => byId.get(racerId)).filter(Boolean);
      if (participants.length < 2) {
        throw new ApiError('not_enough_players', 'Pas assez de pilotes qualifiés', 409);
      }
    }

    const track = getTrack(state.trackId);
    const now = this.clock();
    const race = {
      number: state.stage + 1,
      name: roundName(state.stage),
      status: 'countdown',
      createdAt: now,
      startAt: now + this.countdownMs,
      startedAt: now + this.countdownMs,
      elapsedMs: 0,
      track,
      trackId: track.id,
      laps: state.laps,
      totalDistance: state.laps * track.length,
      cars: participants.map((racer, slot) => createCar({ racer, slot, track })),
      finishOrder: [],
      firstFinishAt: null,
      lastSnapshotAt: 0,
    };
    state.race = race;
    state.status = 'running';
    state.updatedAt = now;
    state.rounds.push({
      index: state.stage,
      name: race.name,
      status: 'racing',
      participantIds: participants.map((racer) => racer.racerId),
      startedAt: now,
      results: null,
      qualified: [],
    });

    await this.persistence.save(persistable(state));
    this._emitRace(state);
    if (!this.manualTicks) this._startTimer(state.id);
    return this.publicRace(state);
  }

  _startTimer(id) {
    this._clearTimer(id);
    const timer = setInterval(() => {
      this.tick(id).catch((error) => {
        console.error('[racing] tick impossible :', error);
      });
    }, this.tickMs);
    if (typeof timer.unref === 'function') timer.unref();
    this.timers.set(id, timer);
  }

  _clearTimer(id) {
    const timer = this.timers.get(id);
    if (timer) clearInterval(timer);
    this.timers.delete(id);
  }

  _emitRace(state) {
    const race = state.race;
    this.broadcast(state.id, 'racing_race', {
      tournamentId: state.id,
      race: {
        number: race.number,
        name: race.name,
        status: race.status,
        startAt: race.startAt,
        serverTime: this.clock(),
        countdownMs: Math.max(0, race.startAt - this.clock()),
        laps: race.laps,
        track: publicTrack(race.track, race.laps),
        roster: race.cars.map((car) => rosterEntry(car)),
      },
    });
  }

  publicRace(state = this.get(state?.id)) {
    const race = state?.race;
    if (!race) return null;
    return {
      tournamentId: state.id,
      number: race.number,
      name: race.name,
      status: race.status,
      startAt: race.startAt,
      serverTime: this.clock(),
      countdownMs: Math.max(0, race.startAt - this.clock()),
      laps: race.laps,
      track: publicTrack(race.track, race.laps),
      roster: race.cars.map((car) => rosterEntry(car)),
    };
  }

  snapshot(id) {
    const state = this.get(id);
    const race = state.race;
    if (!race) return null;
    const ranked = rankCars(race.cars);
    const positionByRacer = new Map(ranked.map((car, index) => [car.racerId, index + 1]));
    const now = this.clock();
    return {
      tournamentId: state.id,
      raceNumber: race.number,
      roundName: race.name,
      status: race.status,
      startAt: race.startAt,
      serverTime: now,
      countdownMs: Math.max(0, race.startAt - now),
      elapsedMs: race.elapsedMs,
      laps: race.laps,
      trackLength: race.track.length,
      cars: ranked.map((car) => ({
        racerId: car.racerId,
        userId: car.userId,
        bot: car.bot,
        name: car.name,
        vehicleId: car.vehicleId,
        color: car.color,
        accent: car.accent,
        type: car.type,
        slot: car.slot,
        distance: carDistance(car),
        lateral: Math.round(car.lateral * 100) / 100,
        speed: Math.round(car.speed * 10) / 10,
        lap: car.lap,
        position: positionByRacer.get(car.racerId),
        finished: car.finished,
        finishTime: car.finishTime,
        dnf: car.dnf,
        disconnected: car.disconnected,
      })),
      finishedCount: race.cars.filter((car) => car.finished).length,
      totalCars: race.cars.length,
    };
  }

  /** Applique une commande de pilotage. Les messages trop fréquents sont ignorés. */
  setInput(id, userId, input) {
    const state = this.get(id);
    const race = state.race;
    if (!race || race.status !== 'racing') {
      throw new ApiError('race_not_running', 'Aucune course en cours', 409);
    }
    const car = race.cars.find((candidate) => candidate.userId === userId && !candidate.bot);
    if (!car) {
      throw new ApiError('not_a_driver', 'Vous ne pilotez pas dans cette manche', 403);
    }
    const now = this.clock();
    const window = this.inputWindows.get(userId);
    if (!window || now - window.startedAt > 1_000) {
      this.inputWindows.set(userId, { startedAt: now, count: 1 });
    } else {
      window.count += 1;
      if (window.count > MAX_INPUT_RATE) return false;
    }
    car.input = sanitizeInput(input);
    car.lastInputAt = now;
    car.disconnected = false;
    return true;
  }

  markDisconnected(id, userId) {
    const state = this.states.get(String(id));
    const race = state?.race;
    if (!race) return;
    const car = race.cars.find((candidate) => candidate.userId === userId);
    if (car) car.disconnected = true;
  }

  async tick(id) {
    const state = this.get(id);
    const race = state.race;
    if (!race) {
      this._clearTimer(id);
      return;
    }
    const now = this.clock();

    if (race.status === 'countdown') {
      if (now < race.startAt) {
        if (now - race.lastSnapshotAt >= 200) {
          race.lastSnapshotAt = now;
          this._broadcastSnapshot(state);
        }
        return;
      }
      race.status = 'racing';
      race.startedAt = now;
      race.lastSnapshotAt = now;
      this.broadcast(state.id, 'racing_event', {
        type: 'start',
        tournamentId: state.id,
        serverTime: now,
      });
    }

    if (race.status !== 'racing') return;
    race.elapsedMs = now - race.startedAt;
    const dt = this.tickMs / 1000;

    for (const car of race.cars) {
      if (car.finished) continue;
      if (!car.bot && now - car.lastInputAt > 1_500) {
        car.input = neutralInput();
        car.disconnected = true;
      }
      stepCar(car, dt, race);
    }

    const allFinished = race.cars.every((car) => car.finished);
    const graceOver =
      race.firstFinishAt !== null && race.elapsedMs >= race.firstFinishAt + this.finishGraceMs;
    const timeout = race.elapsedMs >= this.raceTimeoutMs;
    if (allFinished || graceOver || timeout) {
      await this._endRace(state);
      return;
    }

    if (now - race.lastSnapshotAt >= this.snapshotMs) {
      race.lastSnapshotAt = now;
      this._broadcastSnapshot(state);
    }
  }

  _broadcastSnapshot(state) {
    const snap = this.snapshot(state.id);
    if (snap) this.broadcast(state.id, 'racing_snapshot', snap);
  }

  async _endRace(state) {
    const race = state.race;
    if (!race || race.status === 'finished') return;
    race.status = 'finished';
    this._clearTimer(state.id);

    const ranked = rankCars(race.cars);
    for (const car of ranked) {
      if (!car.finished) car.dnf = true;
    }
    const participants = race.cars.length;
    const target = survivorTarget(state.stage, participants);
    const survivors = ranked.slice(0, target);
    const eliminated = ranked.slice(target);
    const qualifiedIds = survivors.map((car) => car.racerId);

    const results = ranked.map((car, index) => ({
      position: index + 1,
      racerId: car.racerId,
      userId: car.userId,
      bot: car.bot,
      name: car.name,
      vehicleId: car.vehicleId,
      color: car.color,
      lap: car.lap,
      finished: car.finished,
      finishTimeMs: car.finishTime,
      bestDistance: carDistance(car),
      qualified: qualifiedIds.includes(car.racerId),
    }));

    const round = state.rounds[state.rounds.length - 1];
    if (round) {
      round.status = 'finished';
      round.results = results;
      round.qualified = qualifiedIds;
      round.finishedAt = this.clock();
    }
    state.eliminated.push(...eliminated.map((car) => car.racerId));
    state.stage += 1;
    const champion = target === 1 ? survivors[0] : null;
    if (champion) {
      state.champion = {
        racerId: champion.racerId,
        userId: champion.userId,
        bot: champion.bot,
        name: champion.name,
        vehicleId: champion.vehicleId,
        color: champion.color,
      };
      state.status = 'finished';
      await this._settle(state);
    }

    state.updatedAt = this.clock();

    this.broadcast(state.id, 'racing_round_result', {
      tournamentId: state.id,
      round: round
        ? {
            index: round.index,
            name: round.name,
            results,
            qualified: qualifiedIds,
            finishedAt: round.finishedAt,
          }
        : null,
      stage: state.stage,
      status: state.status,
      champion: state.champion,
      eliminated: eliminated.map((car) => ({
        racerId: car.racerId,
        userId: car.userId,
        bot: car.bot,
        name: car.name,
      })),
    });
    this._broadcastSnapshot(state);
    if (state.status === 'finished') {
      this.broadcast(state.id, 'racing_finished', this.publicState(state));
    }
    state.race = null;
    await this.persistence.save(persistable(state));
  }

  _humanRanking(state) {
    const byId = new Map(state.racers.map((racer) => [racer.racerId, racer]));
    const ordered = [];
    if (state.champion) ordered.push(state.champion.racerId);
    for (let i = state.eliminated.length - 1; i >= 0; i -= 1) {
      ordered.push(state.eliminated[i]);
    }
    return ordered
      .map((racerId) => byId.get(racerId))
      .filter((racer) => racer && !racer.bot);
  }

  async _settle(state) {
    if (state.settled) return;
    try {
      const tournament = await this.store.getTournament(state.tournamentId);
      const humans = this._humanRanking(state);
      const pool = tournament.prizePoolGnf;
      const winners = [];
      if (pool > 0 && humans.length > 0) {
        const splits = state.prizeSplit.slice(0, humans.length);
        for (let index = 0; index < splits.length; index += 1) {
          const amountGNF = Math.floor((pool * splits[index]) / 100);
          if (amountGNF > 0) {
            winners.push({ userId: humans[index].userId, amountGNF });
          }
        }
      }
      if (winners.length > 0) {
        const result = await this.store.settleTournament(state.tournamentId, { winners });
        state.payouts = result.payouts;
        state.settled = true;
        state.settlementError = null;
      } else {
        await this.store.closeTournament(state.tournamentId);
        state.payouts = [];
        state.settled = true;
        state.settlementError = null;
      }
    } catch (error) {
      state.settlementError = error.message;
      console.error('[racing] règlement des prix impossible :', error.message);
    }
  }

  async finalize(id) {
    const state = this.get(id);
    if (state.status !== 'finished') {
      throw new ApiError('race_not_finished', 'La compétition n’est pas terminée', 409);
    }
    if (state.settled) return this.detail(id);
    await this._settle(state);
    await this.persistence.save(persistable(state));
    return this.detail(id);
  }

  async cancel(id) {
    const state = this.get(id);
    if (state.status === 'finished') {
      throw new ApiError('racing_closed', 'Cette compétition est déjà terminée', 409);
    }
    this._clearTimer(id);
    state.race = null;
    state.status = 'cancelled';
    state.updatedAt = this.clock();
    try {
      await this.store.cancelTournament(state.tournamentId);
    } catch (error) {
      // Une annulation partielle ne doit pas laisser une course active.
      console.error('[racing] remboursement impossible :', error.message);
    }
    await this.persistence.save(persistable(state));
    this.broadcast(id, 'racing_cancelled', { tournamentId: id });
    return this.detail(id);
  }

  /** Réglage de la difficulté des IA (tests / équilibrage). */
  setBotSkill(id, value) {
    const state = this.get(id);
    state.botSkill = clamp(Number(value) || 0.94, 0.7, 1);
    return state.botSkill;
  }

  dispose() {
    for (const timer of this.timers.values()) clearInterval(timer);
    this.timers.clear();
    this.inputWindows.clear();
  }
}

function createRacingManager(options) {
  return new RacingManager(options);
}

module.exports = {
  TICK_MS,
  SNAPSHOT_MS,
  COUNTDOWN_MS,
  FINISH_GRACE_MS,
  FIELD_SIZE,
  MIN_LAPS,
  MAX_LAPS,
  VEHICLES,
  vehiclesFor,
  TRACKS,
  getTrack,
  publicTrack,
  createRacingManager,
  racingRoom,
  rankCars,
  survivorTarget,
  roundName,
  stepCar,
  createCar,
  vehicleStats,
  createRacingPersistence,
};
