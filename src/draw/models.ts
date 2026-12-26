/**
 * The 3D models of the units, and how they move.
 *
 * A model is built anew for every pose: joints are plain points, and a limb is
 * a bar between two of them. See mesh.ts for the axes and the scale.
 */
import type { Unit } from '../sim/world';
import { ball, bar, dome, small, tube, type Material, type Solid, type Vec } from './mesh';

/** Everything that has a model. A settler looks different for each job; the last three are loads on its back. */
export const LOOKS = ['woodcutter', 'miner', 'farmer', 'mason', 'warden', 'ranger', 'rider', 'breaker', 'wood', 'ore', 'food'] as const;
export type Look = (typeof LOOKS)[number];

/** No part of a figure or its shadow is further than this from the spot it stands on, in tiles on screen. */
export const FIGURE_REACH = 2.2;

/** `act` is a swing of the tool or the weapon. */
export type Motion = 'stand' | 'walk' | 'act';

/** How many times a unit that walks, works or stands has gone through its motion at `time`, in seconds. */
export function motionTurns(unit: Unit, time: number): number {
  const perSecond = unit.action === 'walk' ? (unit.type === 'breaker' ? 1.5 : 2) : unit.action === 'work' ? 1.1 : 0.5;
  // Units of a group do not move in step.
  return time * perSecond + unit.id * 0.37;
}

/** A value that goes from point to point: `keys` are pairs of a time from 0 to 1 and the value then. */
function along(keys: ReadonlyArray<readonly [number, number]>, t: number): number {
  for (let i = 1; i < keys.length; i += 1) {
    const [t1, v1] = keys[i]!;
    if (t <= t1) {
      const [t0, v0] = keys[i - 1]!;
      const share = (t - t0) / (t1 - t0);
      return v0 + (v1 - v0) * share * share * (3 - 2 * share);
    }
  }
  return keys[keys.length - 1]![1];
}

// ---------------------------------------------------------------------------
// People

interface Stance {
  /** The body is this much higher than at rest. */
  bob: number;
  /** How far forward the shoulders are. */
  lean: number;
  /** x and z of the feet. */
  rightFoot: readonly [number, number];
  leftFoot: readonly [number, number];
}

function stanceOf(motion: Motion, t: number, lean: number): Stance {
  const turn = t * 2 * Math.PI;
  if (motion === 'walk') {
    const swing = Math.sin(turn);
    const lift = Math.cos(turn);
    return {
      bob: 0.03 * Math.abs(lift),
      lean: 0.03,
      rightFoot: [0.13 * swing, 0.07 * Math.max(0, lift)],
      leftFoot: [-0.13 * swing, 0.07 * Math.max(0, -lift)],
    };
  }
  // Someone who stands breathes; someone who swings has one foot in front.
  if (motion === 'stand') return { bob: 0.008 * Math.sin(turn), lean: 0, rightFoot: [0, 0], leftFoot: [0, 0] };
  return { bob: 0, lean, rightFoot: [-0.08, 0], leftFoot: [0.1, 0] };
}

/** Legs, body, arms and face. What is on the head and in the hands is up to the caller. */
function person(stance: Stance, right: Vec, left: Vec, sleeves: Material): Solid[] {
  const { bob, lean } = stance;
  const solids: Solid[] = [];
  for (const [side, foot, hand] of [[1, stance.rightFoot, right], [-1, stance.leftFoot, left]] as const) {
    solids.push(
      tube('woodDark', [0, side * 0.075, 0.24 + bob], [foot[0], side * 0.08, 0.05 + foot[1]], 0.065, 0.05),
      ball('trunk', [foot[0] + 0.025, side * 0.08, 0.04 + foot[1]], 0.085, 0.055, 0.045, 6, 3),
      tube(sleeves, [lean, side * 0.125, 0.45 + bob], hand, 0.055, 0.045),
      ball('skin', hand, 0.047, 0.047, 0.047, 6, 4),
    );
  }
  const head: Vec = [lean * 1.4 + 0.01, 0, 0.64 + bob];
  solids.push(
    tube('main', [0, 0, 0.17 + bob], [lean * 0.4, 0, 0.32 + bob], 0.185, 0.145, 8),
    tube('woodDark', [lean * 0.4, 0, 0.29 + bob], [lean * 0.45, 0, 0.33 + bob], 0.158, 0.153, 8),
    tube('main', [lean * 0.45, 0, 0.33 + bob], [lean, 0, 0.51 + bob], 0.145, 0.1, 8),
    ball('skin', head, 0.145, 0.14, 0.14),
  );
  for (const side of [1, -1]) solids.push(small(ball('night', [head[0] + 0.135, side * 0.052, head[2] - 0.005], 0.018, 0.02, 0.028, 5, 3)));
  return solids;
}

/** A helmet with a crest in the clan's color, on a head at (x, 0, z). */
function helmet(x: number, z: number): Solid[] {
  return [
    dome('steel', [x, 0, z + 0.01], [-0.35, 0, 1], 0.17, 1.55, 10),
    { ...bar('main', [x - 0.19, 0, z + 0.14], [x - 0.05, 0, z + 0.21], 0.05, 0.1), nearer: 0.1 },
    { ...bar('main', [x - 0.05, 0, z + 0.21], [x + 0.1, 0, z + 0.18], 0.05, 0.1), nearer: 0.1 },
  ];
}

/** A round shield whose middle is at `at`, held toward the front and a little to the left. */
function shield(at: Vec, radius: number): Solid[] {
  const front = (distance: number): Vec => [at[0] + 0.9 * distance, at[1] - 0.44 * distance, at[2]];
  return [
    tube('woodDark', at, front(0.03), radius, radius, 10),
    tube('main', front(0.03), front(0.045), radius * 0.86, radius * 0.86, 10),
    tube('light', front(0.045), front(0.055), radius * 0.45, radius * 0.45, 8),
    small(ball('steel', front(0.06), 0.045, 0.045, 0.045, 6, 4)),
  ];
}

/**
 * A spear held at `hand` that points along `aim`: `back` and `front` are how far
 * it reaches from the hand. The shaft is in parts, so that each one can be in front of
 * the body or behind it.
 */
function spear(hand: Vec, aim: Vec, back: number, front: number): Solid[] {
  const at = (distance: number): Vec => [hand[0] + aim[0] * distance, hand[1] + aim[1] * distance, hand[2] + aim[2] * distance];
  const solids: Solid[] = [];
  const parts = 5;
  for (let i = 0; i < parts; i += 1) {
    solids.push(tube('woodLight', at(-back + ((front + back) * i) / parts), at(-back + ((front + back) * (i + 1)) / parts), 0.02, 0.02, 4));
  }
  solids.push(tube('main', at(front - 0.05), at(front), 0.035, 0.035, 6), tube('steel', at(front), at(front + 0.17), 0.05, 0, 4));
  return solids;
}

/** How far a thrust is out: 1 at the moment of the hit, less than 0 while drawing back. */
const thrust = (t: number): number => along([[0, 1], [0.3, 0], [0.6, 0], [0.88, -0.7], [1, 1]], t);

// ---------------------------------------------------------------------------
// Settlers

type Job = 'woodcutter' | 'miner' | 'farmer' | 'mason';

/** The working end of a tool. `end` is the top of the handle, `up` runs along it and `edge` is the way it strikes. */
function toolHead(job: Job, end: Vec, up: Vec, edge: Vec): Solid[] {
  const at = (a: number, b: number): Vec => [end[0] + up[0] * a + edge[0] * b, end[1], end[2] + up[2] * a + edge[2] * b];
  switch (job) {
    case 'woodcutter':
      return [bar('steel', at(-0.02, -0.04), at(-0.02, 0.07), 0.035, 0.08), bar('steel', at(-0.02, 0.07), at(-0.02, 0.13), 0.02, 0.15)];
    case 'miner':
      return [tube('steel', at(0, 0), at(-0.05, 0.19), 0.032, 0.008, 4), tube('steel', at(0, 0), at(-0.05, -0.19), 0.032, 0.008, 4)];
    case 'farmer':
      return [bar('steel', at(0, -0.02), at(-0.05, 0.14), 0.13, 0.025)];
    case 'mason':
      return [bar('iron', at(0, -0.09), at(0, 0.09), 0.09, 0.09)];
  }
}

function settler(job: Job, motion: Motion, t: number): Solid[] {
  // The angle of the handle: 0 is straight ahead, a quarter turn is straight up.
  const angle = along([[0, -0.25], [0.15, -0.2], [0.6, 2.1], [0.78, 2.2], [1, -0.25]], t);
  const raised = (angle + 0.25) / 2.45;
  const stance = stanceOf(motion, t, 0.09 - 0.1 * raised);
  const { bob, lean } = stance;
  const swinging = motion === 'act';

  const tilt = swinging ? angle : 1.95;
  const up: Vec = [Math.cos(tilt), 0, Math.sin(tilt)];
  const grip: Vec = swinging ? [0.2 - 0.1 * raised, 0.05 + 0.14 * raised, 0.36 + 0.24 * raised] : [0.13, 0.17, 0.33 + bob];
  const at = (distance: number): Vec => [grip[0] + up[0] * distance, grip[1], grip[2] + up[2] * distance];
  const left: Vec = swinging ? at(0.1) : [0.03 + stance.rightFoot[0] * 0.9, -0.2, 0.27 + bob];

  const hat = lean * 1.4;
  const top = 0.72 + bob;
  return [
    ...person(stance, grip, left, 'light'),
    // A straw hat that sits on the back of the head, so that the face shows.
    tube('thatch', [hat - 0.02, 0, top], [hat - 0.035, 0, top + 0.035], 0.235, 0.2, 10),
    tube('main', [hat - 0.035, 0, top + 0.035], [hat - 0.045, 0, top + 0.07], 0.135, 0.125, 8),
    tube('thatch', [hat - 0.045, 0, top + 0.07], [hat - 0.065, 0, top + 0.15], 0.12, 0.06, 8),
    tube('woodLight', at(-0.07), at(0.14), 0.02, 0.02, 4),
    tube('woodLight', at(0.14), at(0.36), 0.02, 0.02, 4),
    ...toolHead(job, at(0.36), up, [up[2], 0, -up[0]]),
  ];
}

const BACK = -0.23;
const LOADS: Record<'wood' | 'ore' | 'food', () => Solid[]> = {
  wood: () =>
    ([[0, 0.4], [0, 0.52], [-0.09, 0.46]] as const).map(([x, z]) => tube('woodChip', [BACK + x + 0.02, -0.2, z], [BACK + x + 0.02, 0.2, z], 0.062, 0.062, 7)),
  ore: () => [
    tube('woodDark', [BACK, 0, 0.32], [BACK - 0.02, 0, 0.51], 0.1, 0.145, 8),
    ...([[0.04, 0.06], [-0.07, 0.02], [0.01, -0.07]] as const).map(([x, y]) => ball('ore', [BACK - 0.02 + x, y, 0.54], 0.075, 0.07, 0.065, 5, 3)),
  ],
  food: () => [
    tube('woodLight', [BACK, 0, 0.32], [BACK - 0.02, 0, 0.5], 0.1, 0.145, 8),
    ...([[0.05, 0.06], [-0.06, 0.05], [0.04, -0.07], [-0.07, -0.05]] as const).map(([x, y]) => ball('food', [BACK - 0.02 + x, y, 0.53], 0.065, 0.065, 0.065, 6, 4)),
  ],
};

// ---------------------------------------------------------------------------
// Fighters

/** Helmet, round shield and a long spear: upright on the march, level in a fight. */
function warden(motion: Motion, t: number): Solid[] {
  const out = thrust(t);
  const stance = stanceOf(motion, t, 0.05 + 0.05 * out);
  const { bob, lean } = stance;
  const fighting = motion === 'act';
  const hand: Vec = fighting ? [0.08 + 0.17 * out, 0.19, 0.42] : [0.13, 0.19, 0.36 + bob];
  const shieldAt: Vec = [0.17 + lean, -0.13, 0.34 + bob];
  return [
    ...person(stance, hand, [0.15 + lean, -0.15, 0.35 + bob], 'dark'),
    ...helmet(lean * 1.4 + 0.01, 0.64 + bob),
    // Shoulder plates and a short cape.
    ball('steel', [lean, 0.135, 0.475 + bob], 0.075, 0.07, 0.055, 6, 4),
    ball('steel', [lean, -0.135, 0.475 + bob], 0.075, 0.07, 0.055, 6, 4),
    bar('dark', [lean - 0.115, 0, 0.5 + bob], [-0.2, 0, 0.16 + bob], 0.25, 0.025),
    ...shield(shieldAt, 0.19),
    ...(fighting ? spear(hand, [1, 0, 0], 0.32, 0.5) : spear(hand, [0.08, 0, 0.997], 0.32, 0.58)),
  ];
}

/** A hood, a quiver and a bow that bends as the arrow is drawn. */
function ranger(motion: Motion, t: number): Solid[] {
  // The arrow leaves at the start of the swing; then the next one is taken out and drawn.
  const drawn = along([[0, 0], [0.35, 0], [0.85, 1], [1, 1]], t);
  const stance = stanceOf(motion, t, 0);
  const { bob } = stance;
  const shooting = motion === 'act';
  const left: Vec = shooting ? [0.29, -0.04, 0.47] : [0.12, -0.2, 0.33 + bob];
  const right: Vec = shooting ? [0.23 - 0.22 * drawn, 0.05, 0.47] : [0.03 + stance.leftFoot[0] * 0.9, 0.2, 0.27 + bob];

  // The bow: a bent line through the left hand. At rest it leans forward.
  const slant = shooting ? 0 : 0.5;
  const bow = (part: number): Vec => {
    const bend = -(0.09 + (shooting ? 0.06 * drawn : 0)) * part * part;
    const length = 0.3 * part;
    return [left[0] + bend * Math.cos(slant) + length * Math.sin(slant), left[1], left[2] + length * Math.cos(slant) - bend * Math.sin(slant)];
  };
  const solids = person(stance, right, left, 'light');
  for (const [a, b] of [[-1, -0.5], [-0.5, 0], [0, 0.5], [0.5, 1]] as const) solids.push(tube('woodLight', bow(a), bow(b), 0.032 - 0.012 * Math.abs(a), 0.032 - 0.012 * Math.abs(b), 5));
  const nock: Vec = shooting && drawn > 0 ? right : [(bow(1)[0] + bow(-1)[0]) / 2, left[1], (bow(1)[2] + bow(-1)[2]) / 2];
  solids.push(small(tube('white', bow(1), nock, 0.006, 0.006, 3)), small(tube('white', nock, bow(-1), 0.006, 0.006, 3)));
  if (shooting && t > 0.35) {
    const tip: Vec = [right[0] + 0.36, left[1] + 0.02, 0.47];
    solids.push(tube('woodLight', right, tip, 0.012, 0.012, 4), tube('steel', tip, [tip[0] + 0.07, tip[1], tip[2]], 0.026, 0, 4));
  }

  const head = 0.64 + bob;
  solids.push(
    dome('dark', [-0.005, 0, head + 0.01], [-0.9, 0, 0.7], 0.175, 1.95, 10, 5),
    { ...tube('dark', [-0.12, 0, head + 0.09], [-0.3, 0, head + 0.08], 0.1, 0, 7), nearer: 0.1 },
    tube('dark', [0, 0, 0.42 + bob], [0, 0, 0.53 + bob], 0.175, 0.1, 8),
    tube('wood', [-0.15, -0.03, 0.27 + bob], [-0.23, 0.1, 0.55 + bob], 0.055, 0.06, 6),
  );
  for (const [x, y] of [[-0.21, 0.08], [-0.26, 0.11], [-0.22, 0.13]] as const) solids.push(tube('light', [x, y, 0.55 + bob], [x - 0.02, y + 0.03, 0.64 + bob], 0.018, 0.022, 4));
  return solids;
}

/** A horse under a cloth in the clan's color, and a rider with a lance. */
function rider(motion: Motion, t: number): Solid[] {
  const turn = t * 2 * Math.PI;
  const running = motion === 'walk';
  const out = motion === 'act' ? thrust(t) : 0;
  const bob = running ? 0.035 * Math.sin(turn) : motion === 'stand' ? 0.006 * Math.sin(turn) : 0;
  const nod = running ? 0.03 * Math.cos(turn) : 0;
  const push = 0.05 * out;
  const solids: Solid[] = [];

  // The horse. In a gallop the front legs and the back legs reach out in turns.
  for (const [x, side, phase] of [[0.22, 1, 0], [0.22, -1, 0.7], [-0.23, 1, 2.8], [-0.23, -1, 3.5]] as const) {
    const swing = running ? Math.sin(turn + phase) * 0.17 : 0;
    const lift = running ? Math.max(0, Math.cos(turn + phase)) * 0.1 : 0;
    const knee: Vec = [x + swing * 0.5 + push, side * 0.09, 0.2 + lift * 0.6 + bob * 0.5];
    solids.push(
      tube('mount', [x + push, side * 0.08, 0.4 + bob], knee, 0.07, 0.045),
      tube('mount', knee, [x + swing, side * 0.09, 0.05 + lift], 0.045, 0.038),
      tube('night', [x + swing, side * 0.09, 0.05 + lift], [x + swing + 0.01, side * 0.09, lift], 0.042, 0.05),
    );
  }
  const crown: Vec = [0.43 + push, 0, 0.74 + bob + nod];
  solids.push(
    ball('mount', [push, 0, 0.42 + bob], 0.37, 0.155, 0.16, 8, 6),
    tube('mount', [0.24 + push, 0, 0.46 + bob], crown, 0.115, 0.075, 7),
    ball('mount', crown, 0.085, 0.075, 0.08, 7, 4),
    tube('mount', crown, [crown[0] + 0.18, 0, crown[2] - 0.1], 0.075, 0.05, 7),
    ball('mountDark', [crown[0] + 0.185, 0, crown[2] - 0.105], 0.052, 0.05, 0.048, 6, 4),
    tube('mount', [crown[0] - 0.02, 0.045, crown[2] + 0.05], [crown[0] - 0.02, 0.055, crown[2] + 0.14], 0.03, 0, 4),
    tube('mount', [crown[0] - 0.02, -0.045, crown[2] + 0.05], [crown[0] - 0.02, -0.055, crown[2] + 0.14], 0.03, 0, 4),
    bar('mountDark', [0.17 + push, 0, 0.6 + bob], [crown[0] - 0.07, 0, crown[2] + 0.07], 0.045, 0.09),
    tube('mountDark', [-0.34 + push, 0, 0.47 + bob], [-0.45 + push, 0, 0.34 + bob - nod], 0.035, 0.05, 5),
    tube('mountDark', [-0.45 + push, 0, 0.34 + bob - nod], [-0.46 + push - nod, 0, 0.17 + bob], 0.05, 0.015, 5),
    tube('main', [-0.2 + push, 0, 0.415 + bob], [0.12 + push, 0, 0.415 + bob], 0.172, 0.176, 10),
    tube('light', [-0.225 + push, 0, 0.415 + bob], [-0.2 + push, 0, 0.415 + bob], 0.17, 0.174, 10),
    tube('light', [0.12 + push, 0, 0.415 + bob], [0.145 + push, 0, 0.415 + bob], 0.176, 0.17, 10),
  );
  for (const side of [1, -1]) solids.push(small(ball('night', [crown[0] + 0.07, side * 0.066, crown[2] + 0.005], 0.018, 0.014, 0.02, 5, 3)));

  // The rider.
  const seat = -0.04 + push;
  const chest = seat + 0.03 + 0.06 * out;
  const lift = bob * 1.3;
  const hand: Vec = [chest + 0.08 + 0.15 * out, 0.2, 0.68 + lift];
  const rein: Vec = [chest + 0.17, -0.1, 0.66 + lift];
  for (const [side, to] of [[1, hand], [-1, rein]] as const) {
    solids.push(
      tube('woodDark', [seat, side * 0.09, 0.58 + lift], [seat + 0.09, side * 0.185, 0.42 + bob], 0.065, 0.05),
      tube('trunk', [seat + 0.09, side * 0.185, 0.42 + bob], [seat + 0.05, side * 0.19, 0.27 + bob], 0.048, 0.045),
      ball('steel', [chest, side * 0.125, 0.8 + lift], 0.07, 0.065, 0.05, 6, 4),
      tube('dark', [chest, side * 0.12, 0.78 + lift], to, 0.05, 0.042),
      ball('skin', to, 0.045, 0.045, 0.045, 6, 4),
      small(ball('night', [chest + 0.155, side * 0.048, 0.94 + lift], 0.017, 0.019, 0.026, 5, 3)),
    );
  }
  solids.push(
    tube('main', [seat, 0, 0.55 + lift], [chest, 0, 0.84 + lift], 0.145, 0.1, 8),
    ball('skin', [chest + 0.03, 0, 0.945 + lift], 0.13, 0.125, 0.125),
    ...helmet(chest + 0.03, 0.94 + lift),
    bar('dark', [chest - 0.11, 0, 0.82 + lift], [seat - (running ? 0.27 : 0.17), 0, 0.52 + lift], 0.24, 0.025),
    ...(motion === 'act' ? spear(hand, [0.995, 0, -0.1], 0.3, 0.62) : spear(hand, [0.26, 0, 0.966], 0.3, 0.52)),
  );
  return solids;
}

/** A ram that hangs under a roof on four wheels. */
function breaker(motion: Motion, t: number): Solid[] {
  const roll = motion === 'walk' ? (t * Math.PI) / 2 : 0;
  const push = motion === 'act' ? along([[0, 0.15], [0.25, 0], [0.6, -0.03], [0.88, -0.2], [1, 0.15]], t) : 0;
  const solids: Solid[] = [];
  for (const side of [1, -1]) {
    for (const x of [-0.28, 0.27]) {
      const y = side * 0.28;
      solids.push(tube('woodDark', [x, y, 0.15], [x, y + side * 0.07, 0.15], 0.15, 0.15, 12), tube('steel', [x, y + side * 0.07, 0.15], [x, y + side * 0.1, 0.15], 0.045, 0.04, 6));
      // Spokes show that the wheel turns.
      for (const spoke of [roll, roll + Math.PI / 2]) {
        const dx = Math.cos(spoke) * 0.12;
        const dz = -Math.sin(spoke) * 0.12;
        solids.push(small(tube('woodLight', [x - dx, y + side * 0.075, 0.15 - dz], [x + dx, y + side * 0.075, 0.15 + dz], 0.016, 0.016, 4)));
      }
    }
    solids.push(bar('wood', [-0.44, side * 0.22, 0.24], [0.42, side * 0.22, 0.24], 0.08, 0.09));
    for (const x of [-0.38, 0.36]) solids.push(tube('wood', [x, side * 0.22, 0.26], [x, side * 0.02, 0.72], 0.035, 0.035, 5));
    // One half of the roof in four strips: hides in the clan's two colors.
    for (let strip = 0; strip < 4; strip += 1) {
      const x = -0.33 + strip * 0.215;
      solids.push(bar(strip % 2 === 0 ? 'main' : 'dark', [x, side * 0.34, 0.42], [x, side * 0.01, 0.78], 0.215, 0.035));
    }
  }
  const log = (x: number): Vec => [x + push, 0, 0.34];
  solids.push(
    tube('woodLight', log(-0.42), log(0), 0.075, 0.075, 8),
    tube('woodLight', log(0), log(0.46), 0.075, 0.075, 8),
    tube('iron', log(0.4), log(0.46), 0.095, 0.095, 8),
    tube('steel', log(0.46), log(0.62), 0.115, 0.075, 8),
    tube('woodLight', [-0.46, 0, 0.79], [0.44, 0, 0.79], 0.035, 0.035, 6),
    tube('woodLight', [-0.4, 0, 0.8], [-0.4, 0, 1.12], 0.02, 0.02, 4),
    bar('light', [-0.4, 0, 1.04], [-0.64, 0, 1.04], 0.015, 0.14),
  );
  return solids;
}

/** The solids of a figure at time `t` (0 to 1) of a motion. */
export function modelOf(look: Look, motion: Motion, t: number): Solid[] {
  switch (look) {
    case 'warden':
      return warden(motion, t);
    case 'ranger':
      return ranger(motion, t);
    case 'rider':
      return rider(motion, t);
    case 'breaker':
      return breaker(motion, t);
    case 'wood':
    case 'ore':
    case 'food':
      return LOADS[look]();
    default:
      return settler(look, motion, t);
  }
}
