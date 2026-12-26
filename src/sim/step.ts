/**
 * One tick of the match: buildings train and research, units walk, gather,
 * build and fight, the dead are removed and a winner is found.
 */
import { think } from './ai';
import { issue, orderForTap, setOrder } from './commands';
import {
  BUILDINGS,
  ERA_ADVANCE,
  RESOURCES,
  TECHS,
  TICK_RATE,
  TOWER,
  TRADE,
  UNITS,
  WORKPLACES,
  carryCapacity,
  gatherRate,
  nextLevel,
  towerDamage,
  towerRange,
  unitArmor,
  unitDamage,
  unitRange,
  type Resource,
} from './defs';
import { GRASS } from './map';
import { corridorClear, findPath, type Goal } from './path';
import {
  addUnit,
  buildingCenter,
  countPopulation,
  fieldRoom,
  fieldWorkers,
  isComplete,
  isExposed,
  maxHp,
  nearestResourceTile,
  removeBuilding,
  resourceOfTerrain,
  standing,
  tileAt,
  type Building,
  type GameEvent,
  type Order,
  type PlayerId,
  type QueueItem,
  type Unit,
  type World,
} from './world';

/** Tiles all path searches of one tick may look at together. Units that get no search wait a tick. */
const PATH_BUDGET = 1500;
/** Fighters look around for enemies this often, in ticks. */
const SCAN_TICKS = 5;
/** A fighter on guard does not follow an enemy further than this from its post. */
const LEASH = 10;
/** No new "you are under attack" event while the last hit is younger than this. */
const ALERT_TICKS = 10 * TICK_RATE;
/** Health a settler gives back to a damaged building per tick. */
const REPAIR_PER_TICK = 1.5;

const ARRIVED = 0;
const MOVING = 1;
const UNREACHABLE = 2;

/** Where units that reach the same tile stand, so that they do not hide each other. */
const SPOT_X = [0, 0.24, -0.24, 0.24, -0.24, 0, 0, 0.24, -0.24];
const SPOT_Y = [0, 0.24, 0.24, -0.24, -0.24, 0.24, -0.24, 0, 0];

type GatherOrder = Extract<Order, { kind: 'gather' }>;
type BuildOrder = Extract<Order, { kind: 'build' }>;

/** Advances the world by one tick and returns what happened since the last one. */
export function step(world: World): GameEvent[] {
  if (world.winner === -1) {
    world.tick += 1;
    world.pathBudget = PATH_BUDGET;
    countPopulation(world);

    for (const { id } of world.players) {
      const ai = world.ai[id];
      if (ai && world.tick >= ai.nextThink) think(world, id, ai);
    }
    for (const building of world.buildings) updateBuilding(world, building);
    if (world.tick % TRADE.driftTicks === 0) driftPrices(world);

    // Start with another unit each tick, so that the same units are not always
    // the ones that find the path budget used up.
    const count = world.units.length;
    const first = count > 0 ? world.tick % count : 0;
    for (let i = 0; i < count; i += 1) {
      const unit = world.units[(first + i) % count]!;
      unit.px = unit.x;
      unit.py = unit.y;
      if (unit.hp > 0) updateUnit(world, unit);
    }
    spread(world);
    bury(world);
  }
  const events = world.events;
  world.events = [];
  return events;
}

/** Moves every market price one step back toward its usual value. */
function driftPrices(world: World): void {
  for (const resource of RESOURCES) world.prices[resource] += Math.sign(TRADE.prices[resource] - world.prices[resource]);
}

// ---------------------------------------------------------------------------
// Buildings

function secondsFor(building: Building, item: QueueItem, era: number): number {
  if (item.kind === 'unit') return UNITS[item.unit].trainSeconds;
  if (item.kind === 'tech') return TECHS[item.tech].seconds;
  if (item.kind === 'level') return nextLevel(building.type, building.level)?.seconds ?? 0;
  return ERA_ADVANCE[era]?.seconds ?? 0;
}

/** Ticks the first item of a building's queue needs in total. */
export function queueTicksNeeded(world: World, building: Building): number {
  const item = building.queue[0];
  return item ? Math.round(secondsFor(building, item, world.players[building.owner].era) * TICK_RATE) : 0;
}

function updateBuilding(world: World, building: Building): void {
  if (building.hp <= 0 || !isComplete(building)) return;
  if (building.type === 'watchtower') shoot(world, building);

  const item = building.queue[0];
  if (!item) return;
  const player = world.players[building.owner];
  const needed = queueTicksNeeded(world, building);
  if (building.queueTicks < needed) {
    building.queueTicks += 1;
    if (building.queueTicks < needed) return;
  }

  if (item.kind === 'unit') {
    const def = UNITS[item.unit];
    const spot = player.pop + def.pop <= player.popCap ? doorOf(world, building) : null;
    if (!spot) {
      // No room, or walled in. Say so once, then wait.
      if (building.queueTicks === needed) {
        building.queueTicks = needed + 1;
        world.events.push({ type: 'crowded', owner: building.owner });
      }
      return;
    }
    const unit = addUnit(world, building.owner, item.unit, spot.x, spot.y);
    player.pop += def.pop;
    player.stats.trained += 1;
    world.events.push({ type: 'trained', owner: building.owner, unit: item.unit, id: unit.id });
    if (building.rallyX >= 0) {
      const order = orderForTap(world, building.owner, [unit.id], building.rallyX, building.rallyY, () => true);
      // New fighters on their way to the rally point do fight what they meet.
      if (order) issue(world, building.owner, order.type === 'move' ? { ...order, attack: true } : order);
    }
  } else if (item.kind === 'tech') {
    player.techs.push(item.tech);
    world.events.push({ type: 'researched', owner: building.owner, tech: item.tech });
  } else if (item.kind === 'level') {
    // It gains the health the new level adds; damage it already had stays.
    const damage = maxHp(building) - building.hp;
    building.level += 1;
    building.hp = maxHp(building) - damage;
    world.events.push({ type: 'upgraded', owner: building.owner, building: building.type, id: building.id, level: building.level });
  } else {
    player.era += 1;
    world.events.push({ type: 'era', owner: building.owner, era: player.era });
  }
  building.queue.shift();
  building.queueTicks = 0;
}

/** An open tile next to the building for a new unit to appear on: the one nearest the rally point. */
function doorOf(world: World, building: Building): { x: number; y: number } | null {
  const size = BUILDINGS[building.type].size;
  const center = buildingCenter(building);
  // Without a rally point, units come out on the side that faces the middle of the map.
  const towardX = building.rallyX >= 0 ? building.rallyX : center.x;
  const towardY = building.rallyX >= 0 ? building.rallyY : center.y + (center.y < world.size / 2 ? size : -size);
  let best: { x: number; y: number } | null = null;
  let bestDistance = Infinity;
  for (let ty = building.ty - 1; ty <= building.ty + size; ty += 1) {
    for (let tx = building.tx - 1; tx <= building.tx + size; tx += 1) {
      if (tx < 0 || ty < 0 || tx >= world.size || ty >= world.size || world.blocked[ty * world.size + tx]) continue;
      const distance = Math.hypot(tx + 0.5 - towardX, ty + 0.5 - towardY);
      if (distance < bestDistance) {
        best = { x: tx + 0.5, y: ty + 0.5 };
        bestDistance = distance;
      }
    }
  }
  return best;
}

function shoot(world: World, tower: Building): void {
  if (tower.cooldown > 0) {
    tower.cooldown -= 1;
    return;
  }
  const player = world.players[tower.owner];
  const center = buildingCenter(tower);
  let target: Unit | null = null;
  let nearest = towerRange(player, tower.level);
  for (const unit of world.units) {
    if (unit.owner === tower.owner || unit.hp <= 0) continue;
    const distance = Math.hypot(unit.x - center.x, unit.y - center.y) - UNITS[unit.type].radius;
    if (distance < nearest) {
      target = unit;
      nearest = distance;
    }
  }
  if (!target) return;
  tower.cooldown = Math.round(TOWER.cooldown * TICK_RATE);
  hurtUnit(world, target, towerDamage(player, tower.level), tower.owner, null);
  world.events.push({ type: 'strike', owner: tower.owner, ranged: true, x0: center.x, y0: center.y, x1: target.x, y1: target.y });
}

// ---------------------------------------------------------------------------
// Damage

function noteAttack(world: World, owner: PlayerId, x: number, y: number): void {
  const player = world.players[owner];
  if (world.tick - player.lastAttackedTick > ALERT_TICKS) world.events.push({ type: 'attacked', owner, x, y });
  player.lastAttackedTick = world.tick;
  player.lastAttackedX = x;
  player.lastAttackedY = y;
}

function hurtUnit(world: World, target: Unit, damage: number, by: PlayerId, attacker: Unit | null): void {
  target.hp -= Math.max(1, damage - unitArmor(world.players[target.owner], target.type));
  noteAttack(world, target.owner, target.x, target.y);
  if (target.hp <= 0) {
    world.players[by].stats.kills += 1;
    world.players[target.owner].stats.lost += 1;
    return;
  }
  // A fighter that is hit while it has nothing better to do hits back.
  const order = target.order;
  const free = order.kind === 'idle' || (order.kind === 'move' && order.attack);
  if (attacker && free && target.targetId === 0 && UNITS[target.type].cls !== 'worker') target.targetId = attacker.id;
}

function hurtBuilding(world: World, target: Building, damage: number, by: PlayerId): void {
  target.hp -= Math.max(1, damage);
  const center = buildingCenter(target);
  noteAttack(world, target.owner, center.x, center.y);
  if (target.hp <= 0) world.players[by].stats.kills += 1;
}

// ---------------------------------------------------------------------------
// Walking

const goal: Goal = { x0: 0, y0: 0, x1: 0, y1: 0, adjacent: false };

function tryStep(world: World, unit: Unit, x: number, y: number): boolean {
  if (x < 0.05 || y < 0.05 || x > world.size - 0.05 || y > world.size - 0.05) return false;
  const tile = tileAt(world, x, y);
  // A unit that is caught in a blocked tile may still walk out of it.
  if (world.blocked[tile] && tile !== tileAt(world, unit.x, unit.y)) return false;
  unit.x = x;
  unit.y = y;
  return true;
}

/** Moves a unit one tick toward a point. True when it has got there. */
function walkToward(world: World, unit: Unit, x: number, y: number): boolean {
  const dx = x - unit.x;
  const dy = y - unit.y;
  const distance = Math.hypot(dx, dy);
  const stride = UNITS[unit.type].speed / TICK_RATE;
  if (distance <= stride) {
    tryStep(world, unit, x, y);
    return true;
  }
  unit.action = 'walk';
  unit.facing = Math.atan2(dy, dx);
  const nx = unit.x + (dx / distance) * stride;
  const ny = unit.y + (dy / distance) * stride;
  // Slide along an obstacle when the straight step is not possible.
  if (tryStep(world, unit, nx, ny) || tryStep(world, unit, nx, unit.y) || tryStep(world, unit, unit.x, ny)) {
    unit.stuck = 0;
  } else {
    unit.stuck += 1;
    if (unit.stuck > 6) {
      unit.path = null;
      unit.stuck = 0;
    }
  }
  return false;
}

/**
 * Moves a unit one tick along its path to `target`, finding the path first if
 * it has none for this goal. `key` names the goal. For a goal that is a point,
 * (exactX, exactY) is where the unit stops.
 */
function travel(world: World, unit: Unit, target: Goal, key: number, exactX: number, exactY: number): number {
  const { size, blocked } = world;
  if (unit.path === null || unit.pathGoal !== key) {
    if (world.pathBudget <= 0) {
      unit.action = 'stand';
      return MOVING;
    }
    const from = tileAt(world, unit.x, unit.y);
    const result = findPath(size, blocked, from, target);
    world.pathBudget -= 40 + result.expanded;
    unit.path = result.path;
    unit.pathIndex = 0;
    unit.pathGoal = key;
    unit.pathReached = result.reached;
    unit.stuck = 0;
    if (result.reached && !target.adjacent) {
      unit.destX = exactX;
      unit.destY = exactY;
    } else if (result.path.length === 0) {
      unit.destX = unit.x;
      unit.destY = unit.y;
    } else {
      const last = result.path[result.path.length - 1]!;
      const spot = unit.id % SPOT_X.length;
      unit.destX = (last % size) + 0.5 + SPOT_X[spot]!;
      unit.destY = Math.floor(last / size) + 0.5 + SPOT_Y[spot]!;
    }
  }

  const path = unit.path;
  const end = path.length - 1;
  let at = unit.pathIndex;
  if (at <= end) {
    // A grid path zigzags. Skip ahead to the furthest of the next tiles that
    // can be reached in a straight line.
    for (let hops = 0; hops < 2 && at < end; hops += 1) {
      const next = path[at + 1]!;
      const nx = at + 1 === end ? unit.destX : (next % size) + 0.5;
      const ny = at + 1 === end ? unit.destY : Math.floor(next / size) + 0.5;
      if (!corridorClear(size, blocked, unit.x, unit.y, nx, ny, 0.22)) break;
      at += 1;
    }
    unit.pathIndex = at;
    // Something was built on the path: find another one next tick.
    if (blocked[path[at]!]) {
      unit.path = null;
      return MOVING;
    }
  }

  const last = at >= end;
  const tile = last ? 0 : path[at]!;
  const wx = last ? unit.destX : (tile % size) + 0.5;
  const wy = last ? unit.destY : Math.floor(tile / size) + 0.5;
  if (walkToward(world, unit, wx, wy)) {
    if (last) return unit.pathReached ? ARRIVED : UNREACHABLE;
    unit.pathIndex = at + 1;
  }
  // `walkToward` drops the path of a unit that is stuck.
  return MOVING;
}

function travelToPoint(world: World, unit: Unit, x: number, y: number): number {
  const tx = Math.floor(x);
  const ty = Math.floor(y);
  goal.x0 = goal.x1 = tx;
  goal.y0 = goal.y1 = ty;
  goal.adjacent = false;
  return travel(world, unit, goal, ty * world.size + tx, x, y);
}

function travelToTile(world: World, unit: Unit, tile: number): number {
  const tx = tile % world.size;
  const ty = Math.floor(tile / world.size);
  goal.x0 = goal.x1 = tx;
  goal.y0 = goal.y1 = ty;
  goal.adjacent = true;
  return travel(world, unit, goal, world.size * world.size + tile, 0, 0);
}

function travelToBuilding(world: World, unit: Unit, building: Building): number {
  const size = BUILDINGS[building.type].size;
  goal.x0 = building.tx;
  goal.y0 = building.ty;
  goal.x1 = building.tx + size - 1;
  goal.y1 = building.ty + size - 1;
  goal.adjacent = true;
  return travel(world, unit, goal, world.size * world.size * 2 + building.id, 0, 0);
}

// ---------------------------------------------------------------------------
// Units

function updateUnit(world: World, unit: Unit): void {
  if (unit.cooldown > 0) unit.cooldown -= 1;
  const def = UNITS[unit.type];
  const order = unit.order;

  if (order.kind === 'attack') {
    if (!fight(world, unit, order.targetId, Infinity)) setOrder(unit, { kind: 'idle' });
    return;
  }

  // Fighters without a pressing order deal with enemies they can see.
  const onGuard = order.kind === 'idle';
  if (def.cls !== 'worker' && (onGuard || (order.kind === 'move' && order.attack))) {
    if (unit.targetId === 0 && (world.tick + unit.id) % SCAN_TICKS === 0) unit.targetId = findTarget(world, unit);
    if (unit.targetId !== 0) {
      if (fight(world, unit, unit.targetId, onGuard ? LEASH : Infinity)) return;
      unit.targetId = 0;
      unit.path = null;
    }
  }

  switch (order.kind) {
    case 'idle':
      // Back to the post after a chase.
      if (def.cls !== 'worker' && Math.hypot(unit.x - unit.homeX, unit.y - unit.homeY) > 1.5) {
        if (travelToPoint(world, unit, unit.homeX, unit.homeY) !== MOVING) {
          unit.homeX = unit.x;
          unit.homeY = unit.y;
        }
      } else {
        unit.action = 'stand';
      }
      break;
    case 'move':
      if (travelToPoint(world, unit, order.x, order.y) !== MOVING) setOrder(unit, order.attack ? { kind: 'idle' } : { kind: 'idle', sparesBuildings: true });
      break;
    case 'gather':
      gather(world, unit, order);
      break;
    case 'build':
      build(world, unit, order);
      break;
  }
}

/** The id of the enemy a fighter should take on: the nearest unit it sees, else the nearest building unless it spares those. */
function findTarget(world: World, unit: Unit): number {
  const def = UNITS[unit.type];
  let best = 0;
  let nearest = def.sight;
  // Breakers are made for buildings and only fight units when there is nothing to break.
  if (def.cls !== 'siege') {
    for (const other of world.units) {
      if (other.owner === unit.owner || other.hp <= 0) continue;
      const distance = Math.hypot(other.x - unit.x, other.y - unit.y);
      if (distance < nearest) {
        best = other.id;
        nearest = distance;
      }
    }
    if (best !== 0) return best;
  }
  const spares = unit.order.kind === 'idle' && unit.order.sparesBuildings;
  for (const building of world.buildings) {
    if (spares || building.owner === unit.owner || building.hp <= 0) continue;
    const size = BUILDINGS[building.type].size;
    const dx = Math.max(building.tx - unit.x, 0, unit.x - (building.tx + size));
    const dy = Math.max(building.ty - unit.y, 0, unit.y - (building.ty + size));
    const distance = Math.hypot(dx, dy);
    if (distance < nearest) {
      best = building.id;
      nearest = distance;
    }
  }
  if (best !== 0 || def.cls !== 'siege') return best;
  for (const other of world.units) {
    if (other.owner === unit.owner || other.hp <= 0) continue;
    const distance = Math.hypot(other.x - unit.x, other.y - unit.y);
    if (distance < nearest) {
      best = other.id;
      nearest = distance;
    }
  }
  return best;
}

/**
 * One tick of fighting the enemy with id `targetId`: strike when it is in
 * reach, otherwise go after it. False when there is nothing (left) to fight,
 * or the enemy is more than `leash` tiles from the unit's post.
 */
function fight(world: World, unit: Unit, targetId: number, leash: number): boolean {
  const def = UNITS[unit.type];
  const player = world.players[unit.owner];
  const enemy = world.unitsById.get(targetId);
  const building = enemy ? undefined : world.buildingsById.get(targetId);

  let aimX: number;
  let aimY: number;
  let gap: number;
  let reach = unitRange(player, unit.type);
  if (enemy) {
    if (enemy.hp <= 0 || enemy.owner === unit.owner) return false;
    aimX = enemy.x;
    aimY = enemy.y;
    gap = Math.hypot(aimX - unit.x, aimY - unit.y) - UNITS[enemy.type].radius - def.radius;
  } else if (building) {
    if (building.hp <= 0 || building.owner === unit.owner) return false;
    const size = BUILDINGS[building.type].size;
    aimX = Math.min(building.tx + size, Math.max(building.tx, unit.x));
    aimY = Math.min(building.ty + size, Math.max(building.ty, unit.y));
    gap = Math.hypot(aimX - unit.x, aimY - unit.y) - def.radius;
    // From any tile next to a building, its wall is in reach.
    reach = Math.max(reach, 0.8);
  } else {
    return false;
  }
  if (Math.hypot(aimX - unit.homeX, aimY - unit.homeY) > leash) return false;

  if (gap <= reach) {
    unit.path = null;
    unit.action = 'fight';
    unit.facing = Math.atan2(aimY - unit.y, aimX - unit.x);
    if (unit.cooldown <= 0) {
      unit.cooldown = Math.round(def.cooldown * TICK_RATE);
      const damage = unitDamage(player, unit.type);
      if (enemy) hurtUnit(world, enemy, damage * (def.bonus[UNITS[enemy.type].cls] ?? 1), unit.owner, unit);
      else if (building) hurtBuilding(world, building, damage * def.vsBuildings, unit.owner);
      world.events.push({ type: 'strike', owner: unit.owner, ranged: def.cls === 'ranged', x0: unit.x, y0: unit.y, x1: aimX, y1: aimY });
    }
    return true;
  }

  if (building) {
    if (travelToBuilding(world, unit, building) !== MOVING) unit.action = 'stand';
    return true;
  }
  if (enemy) {
    // Straight at it when nothing is in the way: no search, and it follows every move.
    if (corridorClear(world.size, world.blocked, unit.x, unit.y, enemy.x, enemy.y, 0.2)) {
      unit.path = null;
      walkToward(world, unit, enemy.x, enemy.y);
      return true;
    }
    // Otherwise a path to the tile it is on, looked up again now and then.
    let tile = unit.pathGoal;
    if (unit.path === null || world.tick - unit.chaseTick >= 8) {
      tile = tileAt(world, enemy.x, enemy.y);
      unit.chaseTick = world.tick;
    }
    if (travelToPoint(world, unit, (tile % world.size) + 0.5, Math.floor(tile / world.size) + 0.5) !== MOVING) unit.path = null;
  }
  return true;
}

function nearestDropoff(world: World, unit: Unit): Building | null {
  let best: Building | null = null;
  let nearest = Infinity;
  for (const building of world.buildings) {
    if (building.owner !== unit.owner || building.hp <= 0 || !isComplete(building) || !BUILDINGS[building.type].dropoff) continue;
    const center = buildingCenter(building);
    const distance = Math.hypot(center.x - unit.x, center.y - unit.y);
    if (distance < nearest) {
      best = building;
      nearest = distance;
    }
  }
  return best;
}

/** True when a field or a mine has room for `unit` next to the others who work it. */
function hasRoom(world: World, field: Building, unit: Unit): boolean {
  return fieldWorkers(world, field).filter((worker) => worker !== unit).length < fieldRoom(field);
}

/** Puts a settler on the list of a field or a mine, and takes those who have left off it. */
function joinField(world: World, field: Building, unit: Unit): void {
  if (field.workerIds.includes(unit.id)) return;
  field.workerIds = [...fieldWorkers(world, field).map((worker) => worker.id), unit.id];
}

/** The nearest finished field or mine of the unit's owner that gives `resource` and has room for it. */
function freeField(world: World, unit: Unit, resource: Resource): Building | null {
  let best: Building | null = null;
  let nearest = 16;
  for (const building of world.buildings) {
    if (building.owner !== unit.owner || WORKPLACES[building.type]?.resource !== resource || building.hp <= 0 || !isComplete(building)) continue;
    if (!hasRoom(world, building, unit)) continue;
    const center = buildingCenter(building);
    const distance = Math.hypot(center.x - unit.x, center.y - unit.y);
    if (distance < nearest) {
      best = building;
      nearest = distance;
    }
  }
  return best;
}

function gather(world: World, unit: Unit, order: GatherOrder): void {
  const player = world.players[unit.owner];
  const capacity = carryCapacity(player);

  // A load of another resource, or a full load, goes to a drop-off first.
  if (order.phase !== 'return' && unit.carried > 0 && (unit.carrying !== order.resource || unit.carried >= capacity)) {
    order.phase = 'return';
  }

  if (order.phase === 'return') {
    let drop = world.buildingsById.get(unit.dropId);
    if (!drop || drop.hp <= 0) {
      drop = nearestDropoff(world, unit) ?? undefined;
      unit.dropId = drop?.id ?? 0;
    }
    if (!drop) {
      unit.action = 'stand';
      return;
    }
    const result = travelToBuilding(world, unit, drop);
    if (result === MOVING) return;
    unit.dropId = 0;
    if (result === UNREACHABLE) {
      unit.path = null;
      unit.action = 'stand';
      return;
    }
    if (unit.carrying) {
      player.resources[unit.carrying] += unit.carried;
      player.stats.gathered += unit.carried;
    }
    unit.carried = 0;
    order.phase = 'go';
    if (order.tile === -1 && order.fieldId === 0) setOrder(unit, { kind: 'idle' });
    return;
  }

  if (order.fieldId !== 0) {
    let field = world.buildingsById.get(order.fieldId);
    if (!field || field.hp <= 0 || field.owner !== unit.owner || !isComplete(field) || !hasRoom(world, field, unit)) {
      field = freeField(world, unit, order.resource) ?? undefined;
      if (!field) {
        setOrder(unit, { kind: 'idle' });
        return;
      }
      order.fieldId = field.id;
      order.phase = 'go';
    }
    joinField(world, field, unit);
    if (order.phase === 'go') {
      const result = travelToBuilding(world, unit, field);
      if (result === MOVING) return;
      if (result === UNREACHABLE) {
        setOrder(unit, { kind: 'idle' });
        return;
      }
      order.phase = 'work';
      unit.work = 0;
      const center = buildingCenter(field);
      unit.facing = Math.atan2(center.y - unit.y, center.x - unit.x);
    }
    unit.action = 'work';
    unit.carrying = order.resource;
    unit.work += gatherRate(player, order.resource, field.level) / TICK_RATE;
    while (unit.work >= 1 && unit.carried < capacity) {
      unit.work -= 1;
      unit.carried += 1;
    }
    return;
  }

  let tile = order.tile;
  const gone = world.amount[tile] === 0 || resourceOfTerrain(world.terrain[tile] ?? GRASS) !== order.resource;
  if (gone || (order.phase === 'go' && !isExposed(world, tile))) {
    // This one is used up, or shut in: take the nearest one like it.
    const size = world.size;
    tile = nearestResourceTile(world, order.resource, (tile % size) + 0.5, Math.floor(tile / size) + 0.5, 10);
    if (tile === -1) {
      // Nothing left around here. Bring in what is in hand, then wait for orders.
      if (unit.carried > 0) order.phase = 'return';
      else setOrder(unit, { kind: 'idle' });
      return;
    }
    order.tile = tile;
    order.phase = 'go';
  }

  if (order.phase === 'go') {
    const result = travelToTile(world, unit, tile);
    if (result === MOVING) return;
    if (result === UNREACHABLE) {
      setOrder(unit, { kind: 'idle' });
      return;
    }
    order.phase = 'work';
    unit.work = 0;
    unit.facing = Math.atan2(Math.floor(tile / world.size) + 0.5 - unit.y, (tile % world.size) + 0.5 - unit.x);
  }

  unit.action = 'work';
  unit.carrying = order.resource;
  unit.work += gatherRate(player, order.resource, 0) / TICK_RATE;
  while (unit.work >= 1 && unit.carried < capacity && world.amount[tile]! > 0) {
    unit.work -= 1;
    unit.carried += 1;
    world.amount[tile]! -= 1;
  }
  if (world.amount[tile] === 0) {
    world.terrain[tile] = GRASS;
    if (world.occupant[tile] === 0) world.blocked[tile] = 0;
    world.events.push({ type: 'tile', tile });
  }
}

function build(world: World, unit: Unit, order: BuildOrder): void {
  const building = world.buildingsById.get(order.buildingId);
  if (!building || building.hp <= 0 || building.owner !== unit.owner) {
    setOrder(unit, { kind: 'idle' });
    return;
  }
  const def = BUILDINGS[building.type];
  if (isComplete(building) && building.hp >= maxHp(building)) {
    nextJob(world, unit, building);
    return;
  }
  const result = travelToBuilding(world, unit, building);
  if (result === MOVING) return;
  if (result === UNREACHABLE) {
    setOrder(unit, { kind: 'idle' });
    return;
  }

  unit.action = 'work';
  const center = buildingCenter(building);
  unit.facing = Math.atan2(center.y - unit.y, center.x - unit.x);
  if (isComplete(building)) {
    building.hp = Math.min(maxHp(building), building.hp + REPAIR_PER_TICK);
    return;
  }
  const share = 1 / (def.buildSeconds * TICK_RATE);
  building.progress = Math.min(1, building.progress + share);
  building.hp = Math.min(def.hp, building.hp + def.hp * share);
  if (building.progress >= 1) {
    world.players[unit.owner].stats.built += 1;
    world.events.push({ type: 'built', owner: unit.owner, building: building.type, id: building.id });
  }
}

/** What a settler does when the building it worked on is finished. */
function nextJob(world: World, unit: Unit, finished: Building): void {
  const work = WORKPLACES[finished.type];
  if (work && hasRoom(world, finished, unit)) {
    joinField(world, finished, unit);
    setOrder(unit, { kind: 'gather', resource: work.resource, tile: -1, fieldId: finished.id, phase: 'go' });
    return;
  }
  // Another building site close by?
  let next: Building | null = null;
  let nearest = 14;
  for (const building of world.buildings) {
    if (building.owner !== unit.owner || isComplete(building) || building.hp <= 0) continue;
    const center = buildingCenter(building);
    const distance = Math.hypot(center.x - unit.x, center.y - unit.y);
    if (distance < nearest) {
      next = building;
      nearest = distance;
    }
  }
  setOrder(unit, next ? { kind: 'build', buildingId: next.id } : { kind: 'idle' });
}

// ---------------------------------------------------------------------------
// After the units have moved

/** Pushes units that overlap a little apart, so that a group does not collapse into one spot. */
function spread(world: World): void {
  const units = world.units;
  const count = units.length;
  for (let i = 0; i < count; i += 1) {
    const a = units[i]!;
    const radiusA = UNITS[a.type].radius;
    // Units that work or fight hold their ground; the others make room.
    const fixedA = a.action === 'work' || a.action === 'fight';
    for (let j = i + 1; j < count; j += 1) {
      const b = units[j]!;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const room = (radiusA + UNITS[b.type].radius) * 0.9;
      if (dx >= room || dx <= -room || dy >= room || dy <= -room) continue;
      const fixedB = b.action === 'work' || b.action === 'fight';
      if (fixedA && fixedB) continue;
      const squared = dx * dx + dy * dy;
      if (squared >= room * room) continue;

      let distance = Math.sqrt(squared);
      let ux: number;
      let uy: number;
      if (distance < 0.001) {
        // Exactly on top of each other: pick a direction from the ids, so that it is the same every time.
        const angle = (a.id * 31 + b.id * 17) % 360;
        ux = Math.cos((angle * Math.PI) / 180);
        uy = Math.sin((angle * Math.PI) / 180);
        distance = 0;
      } else {
        ux = dx / distance;
        uy = dy / distance;
      }
      const push = (room - distance) * 0.4;
      const shareA = fixedA ? 0 : fixedB ? 1 : 0.5;
      const shareB = fixedB ? 0 : fixedA ? 1 : 0.5;
      if (shareA > 0) nudge(world, a, -ux * push * shareA, -uy * push * shareA);
      if (shareB > 0) nudge(world, b, ux * push * shareB, uy * push * shareB);
    }
  }
}

function nudge(world: World, unit: Unit, dx: number, dy: number): void {
  const x = unit.x + dx;
  const y = unit.y + dy;
  if (x < 0.05 || y < 0.05 || x > world.size - 0.05 || y > world.size - 0.05) return;
  if (world.blocked[tileAt(world, x, y)]) return;
  unit.x = x;
  unit.y = y;
}

/**
 * Removes what has died. A clan whose hold has fallen is out: all it still has
 * goes down with the hold. The match ends when one clan is left, or when the
 * clan of a person is out.
 */
function bury(world: World): void {
  for (let i = world.units.length - 1; i >= 0; i -= 1) {
    const unit = world.units[i]!;
    if (unit.hp > 0) continue;
    world.events.push({ type: 'death', owner: unit.owner, building: false, x: unit.x, y: unit.y });
    world.units.splice(i, 1);
    world.unitsById.delete(unit.id);
  }
  const fallen: PlayerId[] = [];
  for (let i = world.buildings.length - 1; i >= 0; i -= 1) {
    const building = world.buildings[i]!;
    if (building.hp > 0) continue;
    if (building.type === 'hold') fallen.push(building.owner);
    const center = buildingCenter(building);
    world.events.push({ type: 'death', owner: building.owner, building: true, x: center.x, y: center.y });
    world.players[building.owner].stats.lost += 1;
    removeBuilding(world, building);
  }

  for (const id of fallen.sort()) {
    const left = standing(world);
    if (left.length <= 1 || world.ai[id] === null) {
      // Nobody is left when the last holds fall in the same tick: then the first of them counts as lost.
      world.winner = left[0] ?? (id === 0 ? 1 : 0);
      world.events.push({ type: 'over', winner: world.winner });
      break;
    }
    for (const unit of world.units) if (unit.owner === id) unit.hp = 0;
    for (const building of world.buildings) if (building.owner === id) building.hp = 0;
    world.events.push({ type: 'fallen', owner: id });
  }
}
