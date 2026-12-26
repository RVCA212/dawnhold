#!/usr/bin/env node
/**
 * Generates the music of Dawnhold and the noises its people make. The results
 * are committed; run this again only to change them. It needs ffmpeg:
 *
 *   node scripts/generate-music.mjs
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { wav } from './lib/raster.mjs';

const assets = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets');
const TAU = 2 * Math.PI;

/** Noise that is the same on every run, so that the files do not change when nothing else did. */
function steadyNoise(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2147483648 - 1;
  };
}

/** A filter that lets through what is around `frequency`; the higher `q`, the narrower. */
function bandPass(rate) {
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  return (x, frequency, q) => {
    const w = (TAU * frequency) / rate;
    const alpha = Math.sin(w) / (2 * q);
    const y = (alpha * (x - x2) + 2 * Math.cos(w) * y1 - (1 - alpha) * y2) / (1 + alpha);
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    return y;
  };
}

// ---------------------------------------------------------------------------
// The theme: a quiet morning in the forest. Held chords, a harp and a flute far
// away, wind in the leaves and birds. Nothing in it asks for attention.

const RATE = 44100;
/** Each chord is held for this many seconds, and melts into the next one. */
const HOLD = 10;

const STEPS = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
/** The frequency of a note such as 'D4' or 'Bb3'. */
function pitch(name) {
  const [, letter, flat, octave] = /^([A-G])(b?)(\d)$/.exec(name);
  return 440 * 2 ** ((STEPS[letter] - (flat ? 1 : 0) + 12 * (Number(octave) + 1) - 69) / 12);
}

/** Open chords that lean on D. The harp takes its notes from them too. */
const CHORDS = {
  home: ['D3', 'A3', 'D4', 'E4', 'A4'],
  dusk: ['D3', 'A3', 'C4', 'F4', 'A4'],
  glade: ['G3', 'B3', 'D4', 'A4'],
  sky: ['F3', 'C4', 'E4', 'G4'],
  mist: ['Bb3', 'D4', 'F4', 'A4'],
  brook: ['C3', 'G3', 'D4', 'E4'],
};
const SONG = ['home', 'home', 'sky', 'glade', 'home', 'mist', 'sky', 'brook', 'dusk', 'glade', 'home', 'mist', 'brook', 'home', 'home'];

/** Harp notes, as [seconds into the chord, which note of it, octaves up, volume]. Each chord takes the next line. */
const HARP = [
  [[1.2, 0, 0, 0.8], [2.9, 2, 0, 0.6], [6.1, 3, 0, 0.5]],
  [[2.4, 1, 0, 0.7], [5.3, 3, 0, 0.6], [6.6, 2, 1, 0.35]],
  [[0.9, 0, 0, 0.7], [4.2, 2, 0, 0.55]],
  [[1.8, 1, 0, 0.7], [3.1, 2, 0, 0.55], [4.9, 3, 0, 0.5], [8.2, 1, 1, 0.35]],
];

/** The flute, as [start, length, note]. The first notes are the ones the settlers hum. */
const FLUTE = [
  [22, 1.6, 'A4'], [23.7, 3.2, 'D5'],
  [42, 1.4, 'A4'], [43.5, 2, 'D5'], [45.6, 1.2, 'E5'], [46.9, 3.4, 'D5'],
  [73, 1.8, 'G4'], [74.9, 3.6, 'E4'],
  [102, 1.4, 'A4'], [103.5, 2, 'D5'], [105.6, 3.6, 'E5'],
  [124, 1.8, 'G4'], [126, 3.6, 'D4'],
];

/** The birds, as [start, call, pitch, pan, volume]. They come at uneven times, from all sides. */
const BIRDS = [
  [7.3, 'whistle', 3400, -0.7, 0.8], [16.8, 'trill', 4300, 0.6, 0.5], [18.6, 'trill', 4300, 0.6, 0.35],
  [31.4, 'warble', 3000, 0.8, 0.7], [39.7, 'chirp', 4800, -0.4, 0.5], [54.2, 'whistle', 3100, 0.5, 0.7],
  [57.6, 'whistle', 3650, -0.8, 0.45], [68.9, 'trill', 4000, -0.6, 0.5], [83.5, 'warble', 3300, -0.3, 0.6],
  [91.2, 'chirp', 5100, 0.7, 0.5], [92.4, 'chirp', 4900, 0.7, 0.35], [111.8, 'whistle', 3400, 0.8, 0.7],
  [119.3, 'trill', 4500, -0.7, 0.45], [133.6, 'warble', 2900, 0.4, 0.6], [141, 'whistle', 3250, -0.5, 0.5],
];
/** What each bird sings, as [start, length, pitch at the start, pitch at the end]; 1 is the pitch of the bird. */
const CALLS = {
  whistle: [[0, 0.34, 1.02, 1], [0.44, 0.5, 0.84, 0.82]],
  trill: Array.from({ length: 9 }, (_, i) => [i * 0.075, 0.05, 1.08, 0.94]),
  warble: [[0, 0.12, 0.9, 1.1], [0.16, 0.16, 1.2, 0.95], [0.36, 0.1, 1, 1.25], [0.5, 0.24, 1.1, 0.8]],
  chirp: [[0, 0.07, 1.15, 0.9], [0.17, 0.07, 1.15, 0.9], [0.4, 0.09, 1.2, 0.85]],
};

function renderTheme() {
  const length = SONG.length * HOLD * RATE;
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  const hall = new Float32Array(length);
  const noise = steadyNoise(11);

  /** Adds one sound, `seconds` long, to the mix. `pan` is -1 to 1, `wet` how much of it goes to the hall. */
  function add(start, seconds, pan, dry, wet, voice) {
    const from = Math.round(start * RATE);
    const count = Math.min(Math.round(seconds * RATE), length - from);
    const l = Math.cos(((pan + 1) * Math.PI) / 4) * dry;
    const r = Math.sin(((pan + 1) * Math.PI) / 4) * dry;
    for (let i = 0; i < count; i += 1) {
      const sample = voice(i / RATE);
      left[from + i] += sample * l;
      right[from + i] += sample * r;
      hall[from + i] += sample * wet;
    }
  }

  /** A held note that swells and sinks, sung by two voices that drift against each other. */
  function pad(start, frequency, volume, pan) {
    const seconds = HOLD + 5;
    for (const side of [-1, 1]) {
      const own = frequency * 2 ** ((side * 3) / 1200);
      const drift = 0.13 + 0.05 * noise();
      let phase = Math.PI * noise();
      add(start, seconds, pan + side * 0.35, 1, 0.5, (t) => {
        phase += (TAU * own) / RATE;
        const swell = Math.sin((Math.PI * t) / seconds) ** 2 * (1 + 0.15 * Math.sin(TAU * drift * t));
        return (Math.sin(phase) + 0.22 * Math.sin(2 * phase) + 0.07 * Math.sin(3 * phase)) * swell * volume;
      });
    }
  }

  /** A plucked string: a soft burst of noise that goes round a delay as long as one wave. */
  function harp(start, frequency, volume, pan) {
    const period = RATE / frequency - 0.5;
    const size = Math.floor(period);
    const share = period - size;
    const line = new Float32Array(size + 1);
    let soft = 0;
    let softer = 0;
    for (let i = -200; i <= size; i += 1) {
      soft += (noise() - soft) * 0.16;
      softer += (soft - softer) * 0.16;
      if (i >= 0) line[i] = softer;
    }
    const average = line.reduce((sum, value) => sum + value, 0) / line.length;
    const loudest = line.reduce((most, value) => Math.max(most, Math.abs(value - average)), 0);
    for (let i = 0; i <= size; i += 1) line[i] = (line[i] - average) / loudest;
    const keep = 0.001 ** (1 / (frequency * 5));
    const seconds = 5;
    let at = 0;
    let before = 0;
    add(start, seconds, pan, 0.6, 0.7, (t) => {
      const next = (at + 1) % (size + 1);
      const out = line[at] * share + line[next] * (1 - share);
      line[at] = (out + before) * 0.5 * keep;
      before = out;
      at = next;
      return out * volume * Math.min(1, t / 0.006) * Math.min(1, (seconds - t) / 1.5);
    });
  }

  function flute(start, seconds, frequency, volume) {
    const breath = bandPass(RATE);
    const total = seconds + 0.6;
    let phase = 0;
    add(start, total, 0.3, 0.3, 0.9, (t) => {
      const vibrato = Math.min(1, Math.max(0, (t - 0.5) / 0.8)) * Math.sin(TAU * 4.6 * t);
      phase += (TAU * frequency * (1 + 0.003 * vibrato)) / RATE;
      const envelope = Math.min(1, t / 0.3) * Math.min(1, (total - t) / 0.8);
      return (Math.sin(phase) + 0.14 * Math.sin(2 * phase) + 0.05 * Math.sin(3 * phase) + breath(noise(), frequency * 2, 3) * 0.3) * envelope * volume;
    });
  }

  function bird(start, call, frequency, pan, volume) {
    for (const [at, seconds, from, to] of CALLS[call]) {
      let phase = 0;
      add(start + at, seconds, pan, 0.35, 0.65, (t) => {
        const share = t / seconds;
        phase += (TAU * frequency * (from + (to - from) * share) * (1 + 0.006 * Math.sin(TAU * 28 * t))) / RATE;
        return Math.sin(phase) * Math.sin(Math.PI * share) ** 2 * volume;
      });
    }
  }

  SONG.forEach((name, i) => {
    const start = i * HOLD;
    const notes = CHORDS[name];
    // The first chord is there from the start; the others come in under the one before.
    notes.forEach((note, n) => pad(Math.max(0, start - 2.5), pitch(note), 0.05 / (1 + n * 0.12), (n / (notes.length - 1) - 0.5) * 0.8));
    if (i === SONG.length - 1) return;
    for (const [at, n, up, volume] of HARP[i % HARP.length]) harp(start + at + 0.08 * noise(), pitch(notes[n]) * 2 ** up, 0.13 * volume, -0.35 + 0.2 * noise());
  });
  for (const [start, seconds, note] of FLUTE) flute(start, seconds, pitch(note), 0.045);
  for (const [start, call, frequency, pan, volume] of BIRDS) bird(start, call, frequency, pan, 0.045 * volume);

  // The hall: echoes that go round delays of different lengths, then are smeared out.
  for (const [out, spread] of [[left, 0], [right, 23]]) {
    const wet = new Float32Array(length);
    for (const size of [2491, 2587, 2386, 2275, 2043, 2170, 1901, 1786]) {
      const line = new Float32Array(size + spread);
      let dull = 0;
      for (let i = 0; i < length; i += 1) {
        const at = i % line.length;
        const echo = line[at];
        dull += (echo - dull) * 0.6;
        line[at] = hall[i] + dull * 0.89;
        wet[i] += echo;
      }
    }
    for (const size of [556, 441, 341, 225]) {
      const line = new Float32Array(size + spread);
      for (let i = 0; i < length; i += 1) {
        const at = i % line.length;
        const held = line[at];
        const value = wet[i];
        line[at] = value + held * 0.5;
        wet[i] = held - value;
      }
    }
    // Wind, in slow gusts that differ a little from ear to ear.
    const low = bandPass(RATE);
    const leaves = bandPass(RATE);
    for (let i = 0; i < length; i += 1) {
      const t = i / RATE + spread * 0.03;
      const gust = 0.55 + 0.25 * Math.sin(TAU * 0.061 * t) + 0.2 * Math.sin(TAU * 0.023 * t + 1);
      const air = noise();
      out[i] += wet[i] * 0.05 + (low(air, 420, 0.6) * 0.035 + leaves(air, 2600, 0.7) * 0.011 * gust) * gust;
    }
  }

  // It comes out of silence and goes back to it: players leave a short gap when they loop a file.
  let peak = 0;
  for (let i = 0; i < length; i += 1) {
    const fade = Math.sin((Math.PI / 2) * Math.min(1, i / (3 * RATE), (length - 1 - i) / (5 * RATE))) ** 2;
    left[i] *= fade;
    right[i] *= fade;
    peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
  }
  const pcm = Buffer.alloc(length * 8);
  for (let i = 0; i < length; i += 1) {
    pcm.writeFloatLE((left[i] / peak) * 0.6, i * 8);
    pcm.writeFloatLE((right[i] / peak) * 0.6, i * 8 + 4);
  }
  return pcm;
}

// ---------------------------------------------------------------------------
// The noises of the people

const NOISE_RATE = 22050;

/** Writes a noise with its loudest moment at `level`. */
function saveNoise(name, seconds, voice, level = 0.7) {
  const samples = Array.from({ length: Math.floor(seconds * NOISE_RATE) }, (_, i) => voice(i / NOISE_RATE) * Math.min(1, (seconds - i / NOISE_RATE) / 0.02));
  const peak = samples.reduce((most, sample) => Math.max(most, Math.abs(sample)), 0);
  save(name, wav(seconds, (t) => (samples[Math.round(t * NOISE_RATE)] / peak) * level));
}

function save(name, buffer) {
  writeFileSync(path.join(assets, name), buffer);
  console.log(`assets/${name}  ${(buffer.length / 1024).toFixed(1)} KB`);
}

/** A tool that hits something: a click, and the tones that what it hits rings with, as [frequency, seconds, volume]. */
function knock(seed, tones, click, clickAt) {
  const noise = steadyNoise(seed);
  const filter = bandPass(NOISE_RATE);
  return (t) => tones.reduce((sum, [f, decay, volume]) => sum + Math.sin(TAU * f * t) * Math.exp(-t / decay) * volume, filter(noise(), clickAt, 0.9) * Math.exp(-t / 0.012) * click);
}

/** Hands in leaves, or a sickle in grain: short strokes of soft noise. */
function rustle(seed, strokes) {
  const noise = steadyNoise(seed);
  const filter = bandPass(NOISE_RATE);
  return (t) => {
    const loud = strokes.reduce((sum, [at, width, volume]) => sum + volume * Math.exp(-(((t - at) / width) ** 2)), 0);
    return filter(noise(), 3200 + 900 * Math.sin(TAU * 7 * t), 0.8) * loud * (0.75 + 0.25 * noise());
  };
}

/** Feet or hooves: dull steps at the given moments, as [time, frequency, volume]. */
function steps(seed, falls) {
  const noise = steadyNoise(seed);
  const filter = bandPass(NOISE_RATE);
  return (t) => {
    let tone = 0;
    let grit = 0;
    for (const [at, frequency, volume] of falls) {
      const local = t - at;
      if (local < 0) continue;
      tone += Math.sin(TAU * frequency * local) * Math.exp(-local / 0.028) * volume;
      grit += Math.exp(-local / 0.02) * volume;
    }
    return tone + filter(noise(), 1100, 0.7) * grit * 0.9;
  };
}

/** The three strongest resonances of the mouth for each vowel. `m` is a closed mouth. */
const VOWELS = {
  a: [730, 1150, 2500],
  e: [500, 1800, 2500],
  i: [310, 2150, 2850],
  o: [480, 880, 2450],
  u: [330, 800, 2300],
  m: [260, 1000, 2200],
};

/**
 * Someone who talks, hums or shouts, without words. A syllable is
 * [start, length, vowel, pitch at the start, pitch at the end, volume, breath].
 */
function speech(seed, syllables, mouth = 1) {
  const noise = steadyNoise(seed);
  const filters = [bandPass(NOISE_RATE), bandPass(NOISE_RATE), bandPass(NOISE_RATE)];
  const shape = [...VOWELS[syllables[0][2]]];
  let phase = 0;
  return (t) => {
    const now = syllables.findLast(([at]) => t >= at) ?? syllables[0];
    const [at, length, vowel, from, to, volume, breath = 0.1] = now;
    const share = Math.min(1, Math.max(0, (t - at) / length));
    const loud = t < at || share >= 1 ? 0 : Math.min(1, (share * length) / 0.025) * Math.min(1, ((1 - share) * length) / 0.05) * volume;
    // The mouth takes a moment to get from one vowel to the next.
    for (let i = 0; i < 3; i += 1) shape[i] += (VOWELS[vowel][i] * mouth - shape[i]) * 0.004;
    phase = (phase + (from + (to - from) * share) * (1 + 0.012 * Math.sin(TAU * 5.3 * t)) * (1 + 0.01 * noise()) / NOISE_RATE) % 1;
    // The voice opens slowly and closes at once.
    const throat = phase < 0.6 ? Math.sin((Math.PI * phase) / 1.2) ** 2 : Math.max(0, 1 - (phase - 0.6) / 0.12);
    const source = (throat - 0.4 + noise() * breath) * loud;
    return filters[0](source, shape[0], 6) + filters[1](source, shape[1], 9) * 0.6 + filters[2](source, shape[2], 11) * 0.3;
  };
}

const WOMAN = 1.15;

saveNoise('chop1.wav', 0.22, knock(21, [[210, 0.03, 0.9], [430, 0.022, 0.5], [890, 0.012, 0.25]], 1.6, 1700));
saveNoise('chop2.wav', 0.22, knock(22, [[188, 0.032, 0.9], [395, 0.024, 0.5], [815, 0.012, 0.25]], 1.6, 1450));
saveNoise('pick1.wav', 0.4, knock(23, [[2350, 0.07, 0.4], [3710, 0.045, 0.25], [5260, 0.03, 0.15], [260, 0.02, 0.5]], 1.3, 2800), 0.6);
saveNoise('pick2.wav', 0.4, knock(24, [[2130, 0.07, 0.4], [3420, 0.045, 0.25], [4890, 0.03, 0.15], [240, 0.02, 0.5]], 1.3, 2500), 0.6);
saveNoise('hammer1.wav', 0.2, knock(25, [[330, 0.028, 0.8], [720, 0.02, 0.5], [1480, 0.012, 0.3]], 1.1, 2300));
saveNoise('hammer2.wav', 0.2, knock(26, [[365, 0.028, 0.8], [790, 0.02, 0.5], [1610, 0.012, 0.3]], 1.1, 2500));
saveNoise('forage.wav', 0.42, rustle(27, [[0.08, 0.035, 1], [0.21, 0.05, 0.7], [0.31, 0.03, 0.45]]), 0.5);
saveNoise('march.wav', 0.5, steps(28, [[0, 95, 1], [0.03, 110, 0.5], [0.25, 88, 0.9], [0.29, 104, 0.45]]), 0.6);
saveNoise('hooves.wav', 0.5, steps(29, [[0, 170, 0.8], [0.09, 205, 0.7], [0.18, 150, 1], [0.34, 180, 0.5]]), 0.6);
saveNoise('talk1.wav', 1.15, speech(31, [[0, 0.16, 'e', 128, 138, 0.8], [0.19, 0.12, 'o', 140, 132, 0.7], [0.34, 0.2, 'a', 134, 150, 1], [0.62, 0.13, 'i', 126, 122, 0.7], [0.78, 0.3, 'o', 122, 98, 0.8]]));
saveNoise('talk2.wav', 1.05, speech(32, [[0, 0.14, 'a', 215, 228, 0.9], [0.17, 0.11, 'i', 232, 224, 0.7], [0.31, 0.13, 'e', 220, 210, 0.8], [0.52, 0.14, 'u', 205, 218, 0.7], [0.7, 0.3, 'a', 222, 262, 0.9]], WOMAN));
saveNoise('laugh.wav', 1, speech(33, [0, 1, 2, 3, 4].map((n) => [0.17 * n, 0.12, 'a', 185 - 14 * n, 165 - 14 * n, 1 - 0.14 * n, 0.35])));
// What the flute plays in the theme, two octaves down.
saveNoise('hum.wav', 2.7, speech(34, [['A3', 0, 0.6], ['D4', 0.65, 0.92], ['E4', 1.6, 0.3], ['D4', 1.95, 0.7]].map(([note, at, length]) => [at, length, 'm', pitch(note) / 2, pitch(note) / 2, 0.9, 0.03])));
saveNoise('shout1.wav', 0.42, speech(35, [[0, 0.09, 'e', 170, 215, 0.8, 0.2], [0.09, 0.3, 'a', 220, 150, 1, 0.3]]));
saveNoise('shout2.wav', 0.34, speech(36, [[0, 0.31, 'o', 205, 128, 1, 0.35]]));

const work = mkdtempSync(path.join(tmpdir(), 'dawnhold-music-'));
try {
  const raw = path.join(work, 'theme.f32');
  const file = path.join(assets, 'theme.m4a');
  writeFileSync(raw, renderTheme());
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'f32le', '-ar', String(RATE), '-ac', '2', '-i', raw, '-c:a', 'aac', '-b:a', '112k', '-fflags', '+bitexact', '-flags:a', '+bitexact', '-movflags', '+faststart', file]);
  console.log(`assets/theme.m4a  ${(statSync(file).size / 1024).toFixed(1)} KB`);
} finally {
  rmSync(work, { recursive: true });
}
