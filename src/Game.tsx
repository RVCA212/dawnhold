import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PixelRatio, StyleSheet, View, useWindowDimensions, type GestureResponderEvent, type LayoutChangeEvent } from 'react-native';
import { Canvas, Picture, createPicture, type SkImage, type SkPicture } from '@shopify/react-native-skia';
import { audio, haptics, onPause, storage, useGameLoop, usePersistentState, useSafeAreaInsets, type Insets } from '@wylnn/sdk';
import alarmSound from '../assets/alarm.wav';
import attackSound from '../assets/attack.wav';
import builtSound from '../assets/built.wav';
import denySound from '../assets/deny.wav';
import eraSound from '../assets/era.wav';
import fallSound from '../assets/fall.wav';
import hitSound from '../assets/hit.wav';
import loseSound from '../assets/lose.wav';
import orderSound from '../assets/order.wav';
import placeSound from '../assets/place.wav';
import readySound from '../assets/ready.wav';
import selectSound from '../assets/select.wav';
import shotSound from '../assets/shot.wav';
import upgradeSound from '../assets/upgrade.wav';
import winSound from '../assets/win.wav';
import { createBrushes, type Brushes } from './draw/brushes';
import { drawFrame, makeFogImage, makeMapImage } from './draw/scene';
import { createSprites, type Sprites } from './draw/sprites';
import { createTerrainCache, invalidateTile } from './draw/terrain';
import { createAi, type AiLevel } from './sim/ai';
import { loadMatch, saveMatch } from './sim/save';
import { createWorld, type World } from './sim/world';
import { createRecognizer, type Touch } from './ui/gestures';
import { Hud } from './ui/Hud';
import { buildHud, type HudModel } from './ui/hudModel';
import { act, advance, createSession, handleGesture, layout, type Action, type Cue, type Rect, type Session } from './ui/session';
import { Result, Title, type Opponents } from './ui/Title';

/** Save data key of the match in progress. */
const MATCH_KEY = 'match';
const SAVE_EVERY_SECONDS = 30;
/** The panels are brought up to date this often, and at once when the player does something. */
const HUD_EVERY_SECONDS = 0.25;
const MINIMAP_EVERY_SECONDS = 0.5;

/** What the player hears and feels for each cue of a match. */
const CUES: Record<Cue, { sound: number; volume: number; feel?: () => void }> = {
  select: { sound: selectSound, volume: 0.35, feel: () => haptics.selection() },
  order: { sound: orderSound, volume: 0.5, feel: () => haptics.impact('light') },
  attack: { sound: attackSound, volume: 0.55, feel: () => haptics.impact('medium') },
  place: { sound: placeSound, volume: 0.6, feel: () => haptics.impact('medium') },
  deny: { sound: denySound, volume: 0.5, feel: () => haptics.notify('error') },
  ready: { sound: readySound, volume: 0.45 },
  built: { sound: builtSound, volume: 0.55, feel: () => haptics.impact('light') },
  upgrade: { sound: upgradeSound, volume: 0.55 },
  era: { sound: eraSound, volume: 0.7, feel: () => haptics.notify('success') },
  alarm: { sound: alarmSound, volume: 0.7, feel: () => haptics.notify('warning') },
  hit: { sound: hitSound, volume: 0.3 },
  shot: { sound: shotSound, volume: 0.25 },
  fall: { sound: fallSound, volume: 0.5 },
  win: { sound: winSound, volume: 0.8, feel: () => haptics.notify('success') },
  lose: { sound: loseSound, volume: 0.8, feel: () => haptics.notify('error') },
};

function playCue(cue: Cue): void {
  const entry = CUES[cue];
  audio.play(entry.sound, { volume: entry.volume });
  entry.feel?.();
}

const silent = (): void => {};

function randomSeed(): number {
  return Math.floor(Math.random() * 0x7fffffff);
}

/** The match that plays by itself behind the title screen: the computer on both sides. */
function createDemo(): Session {
  return createSession(createWorld({ seed: randomSeed(), ai: ['normal', 'normal'] }, createAi), null, silent);
}

function minimapRect(height: number, insets: Insets): Rect {
  const size = Math.min(112, Math.round(height * 0.3));
  return { x: insets.left + 12, y: height - insets.bottom - 12 - size, width: size, height: size };
}

// ---------------------------------------------------------------------------
// The map

/**
 * The canvas. It keeps the picture of the current frame in its own state, so
 * that a new frame does not render the panels over it again.
 */
const Scene = memo(function Scene({ register }: { register: (show: (picture: SkPicture) => void) => void }) {
  const [picture, setPicture] = useState<SkPicture | null>(null);
  useEffect(() => register(setPicture), [register]);
  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="none">
      <Canvas style={StyleSheet.absoluteFill}>{picture ? <Picture picture={picture} /> : null}</Canvas>
    </View>
  );
});

interface BoardProps {
  session: Session;
  brushes: Brushes;
  sprites: Sprites;
  /** False behind the title and result screens: no panels, and touches do nothing. */
  live: boolean;
  width: number;
  height: number;
  insets: Insets;
  onOver: () => void;
  /** The player has held a button down for the first time. */
  onHeld: () => void;
}

/** A match on screen: the map, the touches on it and the panels over it. */
function Board({ session, brushes, sprites, live, width, height, insets, onOver, onHeld }: BoardProps) {
  const art = useMemo(() => ({ brushes, sprites, terrain: createTerrainCache(session.world.size) }), [brushes, sprites, session]);
  const recognizer = useMemo(createRecognizer, []);
  const minimap = useMemo(() => minimapRect(height, insets), [height, insets]);
  const [hud, setHud] = useState<HudModel>(() => buildHud(session));

  const show = useRef<(picture: SkPicture) => void>(silent);
  const register = useCallback((next: (picture: SkPicture) => void) => {
    show.current = next;
  }, []);

  const images = useRef<{ fog: SkImage | null; map: SkImage | null; fogPixels: Uint8Array; mapPixels: Uint8Array }>(null);
  if (images.current === null) {
    const bytes = session.world.size * session.world.size * 4;
    images.current = { fog: null, map: null, fogPixels: new Uint8Array(bytes), mapPixels: new Uint8Array(bytes) };
  }
  const clock = useRef({ hud: 0, map: -1, save: 0, over: false });

  const save = useCallback(() => {
    if (!live || session.world.winner !== -1) return;
    storage.set(MATCH_KEY, saveMatch(session.world, session.vision)).catch(() => {
      // The match goes on; the next save may work.
    });
  }, [live, session]);

  // Wylnn pauses the game when the player opens its menu or leaves the app: a good moment to save.
  useEffect(() => onPause(save), [save]);

  useGameLoop((dt) => {
    const held = images.current!;
    const times = clock.current;
    layout(session, width, height, live ? minimap : { x: 0, y: 0, width: 0, height: 0 });
    advance(session, dt);
    for (const gesture of recognizer.tick(session.time)) handleGesture(session, gesture);

    for (const tile of session.changedTiles) invalidateTile(art.terrain, tile);
    session.changedTiles.length = 0;

    if (session.staleFog) {
      session.staleFog = false;
      held.fog?.dispose();
      held.fog = makeFogImage(session, held.fogPixels);
    }
    if (session.staleMap && session.time - times.map >= MINIMAP_EVERY_SECONDS) {
      session.staleMap = false;
      times.map = session.time;
      held.map?.dispose();
      held.map = makeMapImage(session, held.mapPixels);
    }

    show.current(createPicture((canvas) => drawFrame(canvas, art, session, held.fog, held.map), { width, height }));

    if (!live) return;
    if (session.dirty || session.time - times.hud >= HUD_EVERY_SECONDS) {
      session.dirty = false;
      times.hud = session.time;
      setHud(buildHud(session));
    }
    if (session.time - times.save >= SAVE_EVERY_SECONDS) {
      times.save = session.time;
      save();
    }
    if (session.world.winner !== -1 && !times.over) {
      times.over = true;
      onOver();
    }
  });

  /**
   * Passes the fingers on the map to the gesture recognizer. A finger on a
   * button is on another view, and is left out.
   */
  const view = useRef<unknown>(undefined);
  const touch = useCallback(
    (event: GestureResponderEvent, phase: 'grant' | 'change' | 'release') => {
      const native = event.nativeEvent;
      if (phase === 'grant') view.current = native.touches.find((entry) => entry.identifier === native.identifier)?.target;
      const fingers: Touch[] = [];
      if (phase !== 'release') {
        for (const entry of native.touches) {
          if (view.current === undefined || entry.target === view.current) fingers.push({ id: Number(entry.identifier), x: entry.pageX, y: entry.pageY });
        }
      }
      const pencil = session.pencil && session.touch === 'map';
      for (const gesture of recognizer.touches(fingers, session.time, pencil)) handleGesture(session, gesture);
    },
    [recognizer, session],
  );

  const onAction = useCallback(
    (action: Action) => {
      if (action.type === 'read') onHeld();
      act(session, action);
      session.dirty = false;
      setHud(buildHud(session));
    },
    [session, onHeld],
  );

  // The same tree with and without the panels, so that the canvas stays in place when a match ends.
  return (
    <View style={StyleSheet.absoluteFill}>
      <View
        testID="map"
        style={StyleSheet.absoluteFill}
        onStartShouldSetResponder={() => live}
        onResponderGrant={(event) => touch(event, 'grant')}
        onResponderStart={(event) => touch(event, 'change')}
        onResponderMove={(event) => touch(event, 'change')}
        onResponderEnd={(event) => touch(event, 'change')}
        onResponderRelease={(event) => touch(event, 'release')}
        onResponderTerminate={() => {
          for (const gesture of recognizer.cancel()) handleGesture(session, gesture);
        }}
      >
        <Scene register={register} />
      </View>
      {live ? <Hud model={hud} insets={insets} minimap={minimap} onAction={onAction} /> : null}
    </View>
  );
}

// ---------------------------------------------------------------------------
// The game

type Phase = 'title' | 'match' | 'over';

export function Game() {
  // The size of the game's own view. The window is only a first guess: Wylnn
  // turns the screen for a sideways game, and the view is laid out after that.
  const window = useWindowDimensions();
  const [laidOut, setLaidOut] = useState<{ width: number; height: number } | null>(null);
  const { width, height } = laidOut ?? window;
  const measure = useCallback((event: LayoutChangeEvent) => {
    const { width: nextWidth, height: nextHeight } = event.nativeEvent.layout;
    setLaidOut((current) => (current && current.width === nextWidth && current.height === nextHeight ? current : { width: nextWidth, height: nextHeight }));
  }, []);
  const insets = useSafeAreaInsets();
  const brushes = useMemo(createBrushes, []);
  const sprites = useMemo(() => createSprites(PixelRatio.get()), []);

  const [level, setLevel] = usePersistentState<AiLevel>('level', 'normal');
  const [opponents, setOpponents] = usePersistentState<Opponents>('opponents', 1);
  /** The player knows that a button can be held down to learn more. */
  const [knowsHold, setKnowsHold] = usePersistentState('knowsHold', false);
  const [phase, setPhase] = useState<Phase>('title');
  /** `round` goes up with every new session, so that each one gets a fresh board. */
  const [{ session, round }, setCurrent] = useState(() => ({ session: createDemo(), round: 0 }));
  /** A match from an earlier visit that can be continued. */
  const [resume, setResume] = useState<{ world: World; explored: Uint8Array } | null>(null);

  useEffect(() => {
    let cancelled = false;
    storage
      .get(MATCH_KEY)
      .then((data) => {
        const loaded = data === null ? null : loadMatch(data);
        if (!cancelled && loaded) setResume(loaded);
      })
      .catch(() => {
        // Save data that cannot be read is treated as no save data.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const begin = useCallback(
    (next: Session, nextPhase: Phase) => {
      next.teachHold = !knowsHold;
      setCurrent((current) => ({ session: next, round: current.round + 1 }));
      setPhase(nextPhase);
    },
    [knowsHold],
  );
  const held = useCallback(() => setKnowsHold(true), [setKnowsHold]);

  const start = useCallback(() => {
    haptics.selection();
    setResume(null);
    const rivals = new Array<AiLevel>(opponents).fill(level);
    begin(createSession(createWorld({ seed: randomSeed(), ai: [null, ...rivals] }, createAi), null, playCue), 'match');
  }, [begin, level, opponents]);

  const proceed = useCallback(() => {
    if (!resume) return;
    haptics.selection();
    setResume(null);
    begin(createSession(resume.world, resume.explored, playCue), 'match');
  }, [begin, resume]);

  const finish = useCallback(() => {
    setPhase('over');
    storage.remove(MATCH_KEY).catch(() => {
      // Nothing to do. At worst the player can continue from the last save of the match.
    });
  }, []);

  const again = useCallback(() => {
    haptics.selection();
    begin(createDemo(), 'title');
  }, [begin]);

  return (
    <View style={styles.screen} onLayout={measure}>
      <Board
        key={round}
        session={session}
        brushes={brushes}
        sprites={sprites}
        live={phase === 'match'}
        width={width}
        height={height}
        insets={insets}
        onOver={finish}
        onHeld={held}
      />
      {phase === 'title' ? (
        <Title
          insets={insets}
          level={level}
          onLevel={setLevel}
          opponents={opponents}
          onOpponents={setOpponents}
          onStart={start}
          onContinue={resume ? proceed : null}
        />
      ) : null}
      {phase === 'over' ? (
        <Result insets={insets} won={session.world.winner === session.viewer} ticks={session.world.tick} stats={session.world.players[session.viewer].stats} onAgain={again} />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: '#10160F',
  },
});
