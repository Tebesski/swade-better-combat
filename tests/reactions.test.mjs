import assert from "node:assert/strict";
import test from "node:test";
import {extractionLimit, freeAttackReach, installReactions, movementOpportunities, reactionAvailable, reactionLimit, reactionPeriod} from "../scripts/reactions.mjs";
import {defenderWeaponCount, isArmedForMelee} from "../scripts/melee-advantages.mjs";

globalThis.game = {i18n: {localize: () => "Reach"}};

const scene = {grid: {isGridless: true, size: 100, distance: 1}};
const encounter = {};
const sword = {type: "weapon", isReadied: true, system: {isMelee: true, range: "Reach+1"}};
const edge = (name, id = "") => ({name, system: {swid: id}});
const token = (uuid, x, disposition, {weapons = [], edges = [], statuses = [], defeated = false} = {}) => ({
  uuid, x, y: 0, parent: scene, disposition, combatant: {isDefeated: defeated, token: {uuid}, parent: encounter},
  actor: {uuid, type: "npc", statuses: new Set(statuses), itemTypes: {edge: edges, weapon: weapons}},
  getSize: () => ({width: 100, height: 100})
});

test("voluntary exits and First Strike entries follow the entire path and the defender's reach", () => {
  const mover = token("runner", 0, 1);
  const guard = token("guard", 0, -1, {weapons: [sword]});
  const ambush = token("ambush", 500, -1, {weapons: [sword], edges: [edge("First Strike")]});
  const ally = token("ally", 500, 1, {weapons: [sword], edges: [edge("First Strike")]});
  const tokens = [mover, guard, ambush, ally];
  assert.deepEqual(movementOpportunities(mover, {x: 0, y: 0}, [{x: 100, y: 0}], tokens), {entries: [], exits: []});
  assert.deepEqual(movementOpportunities(mover, {x: 0, y: 0}, [{x: 900, y: 0}], tokens),
    {entries: [ambush], exits: [guard, ambush]});
  assert.deepEqual(movementOpportunities(mover, {x: 0, y: 0}, [{x: 800, y: 0, action: "push"}], tokens),
    {entries: [], exits: []});
  assert.deepEqual(movementOpportunities(mover, {x: 0, y: 0}, [{x: 800, y: 0, action: "teleport"}], tokens,
    {teleport: {teleport: true}}), {entries: [], exits: []});
});

test("free attacks require an eligible reactor and Extraction recognizes both Edge versions", () => {
  const weapon = {...sword, system: {...sword.system, swid: "unarmed", range: ""}};
  for (const status of ["shaken", "stunned", "bound", "incapacitated"]) {
    assert.equal(freeAttackReach(token(status, 0, -1, {weapons: [sword], statuses: [status]})), 0);
  }
  assert.equal(freeAttackReach(token("defeated", 0, -1, {weapons: [sword], defeated: true})), 0);
  assert.equal(freeAttackReach(token("unarmed", 0, -1, {weapons: [weapon]})), 0);
  const defaultUnarmed = {...weapon, flags: {"swade-better-setting": {defaultUnarmed: true},
    "swade-grid-inventory": {naturalWeapon: true}}};
  const brawler = token("brawler", 0, -1, {weapons: [defaultUnarmed]});
  assert.equal(isArmedForMelee(defaultUnarmed), false);
  assert.equal(defenderWeaponCount(brawler.actor), 0);
  assert.equal(freeAttackReach(brawler), 0);
  assert.equal(freeAttackReach(token("trained", 0, -1, {weapons: [defaultUnarmed], edges: [edge("Martial Artist")]})), 1);
  assert.equal(freeAttackReach(token("martial", 0, -1, {edges: [edge("Martial Artist")]})), 1);
  assert.equal(freeAttackReach(token("claws", 0, -1, {weapons: [{...weapon, isReadied: false,
    system: {...weapon.system, isNaturalWeapon: true}}]})), 1);
  assert.equal(extractionLimit(token("extra", 0, 1).actor), 0);
  assert.equal(extractionLimit(token("edge", 0, 1, {edges: [edge("Extraction")]}).actor), 1);
  assert.equal(extractionLimit(token("improved", 0, 1, {edges: [edge("Improved Extraction")]}).actor), 3);
});

test("the 5.4 reaction limits distinguish round, turn and distinct First Strike foes", () => {
  const actor = token("master", 0, 1, {edges: [edge("Improved First Strike"), edge("Improved Counterattack")]}).actor;
  assert.equal(reactionLimit(actor, "first"), 3);
  assert.equal(reactionLimit(actor, "counter"), 3);
  assert.equal(reactionLimit(token("fighter", 0, 1, {edges: [edge("First Strike"), edge("Counterattack")]}).actor, "first"), 1);
  const combat = {round: 2, started: true, combatant: {id: "a"}};
  assert.equal(reactionPeriod(combat, "first", 1), "2");
  assert.equal(reactionPeriod(combat, "first", 3), "2:a");
  assert.equal(reactionPeriod(combat, "counter", 1), "2:a");
  assert.equal(reactionPeriod(combat, "withdrawal", 1), "2");
  assert.equal(reactionPeriod({...combat, system: {awaitingNextRound: true}}, "counter", 1), null);

  const log = {events: [{period: "2:a", kind: "first", target: "foe", id: "one"},
    {period: "2:a", kind: "counter", target: "foe", id: "two"}]};
  assert.equal(reactionAvailable(log, {period: "2:a", kind: "first", target: "foe"}, "three", 3), false);
  assert.equal(reactionAvailable(log, {period: "2:a", kind: "first", target: "other"}, "three", 3), true);
  assert.equal(reactionAvailable(log, {period: "2:a", kind: "counter", target: "foe"}, "three", 1), false);
  assert.equal(reactionAvailable(log, {period: "2:b", kind: "counter", target: "foe"}, "three", 1), true);
  assert.equal(reactionAvailable(log, {period: "2:b", kind: "counter", target: "foe"}, "two", 3), false);
  const withdrawal = {period: "2", kind: "withdrawal", target: "foe"};
  const reacted = {events: [{...withdrawal, id: "first-withdrawal"}]};
  assert.equal(reactionAvailable(reacted, withdrawal, "first-withdrawal", 1), false);
  assert.equal(reactionAvailable(reacted, withdrawal, "second-withdrawal", 1), true);
});

test("Reach and Reach+N extend withdrawal and First Strike beyond adjacency, including a powered range override", () => {
  const gridded = {grid: {size: 100, distance: 1, getCenterPoint: x => x, measurePath: ([a, b]) => ({distance: Math.abs(a - b)})}};
  const onGrid = value => ({...value, parent: gridded, getOccupiedGridSpaceOffsets(position) {
    return [Math.round((position.x ?? this.x) / 100)];
  }});
  const mover = onGrid(token("mover", 100, 1));
  for (const [range, spaces, tag] of [["", 1], ["Reach", 2], ["Reach+1", 3], ["Reach+2", 4],
    ["", 2, "reach"], ["3/6/12", 3, "reach-1"], ["Reach", 4, "reach-2"]]) {
    const weapon = {...sword, system: {...sword.system, range},
      flags: {"swade-better-effects": {tags: tag ? [tag] : []}}};
    const reactor = onGrid(token("reactor", 0, -1, {weapons: [weapon], edges: [edge("First Strike")]}));
    assert.equal(freeAttackReach(reactor), spaces);
    const boundary = {x: spaces * 100, y: 0}, beyond = {x: boundary.x + 100, y: 0};
    assert.deepEqual(movementOpportunities(mover, {x: 100, y: 0}, [boundary], [reactor]), {entries: [], exits: []});
    assert.deepEqual(movementOpportunities(mover, boundary, [beyond], [reactor]), {entries: [], exits: [reactor]});
    assert.deepEqual(movementOpportunities(mover, beyond, [boundary], [reactor]), {entries: [reactor], exits: []});
  }
  const powered = {...sword, getFlag: () => ({powered: true, pack: {charge: 1, profile: {capacity: 1}},
    poweredActions: [{id: "long", trigger: "attack", automatic: false, armed: true, cost: 1,
      behaviors: [{type: "range", value: "Reach+3"}]}]})};
  assert.equal(freeAttackReach(token("charged", 0, -1, {weapons: [powered]})), 5);
});

test("movement skips distant token footprints and reuses nearby footprints", () => {
  const calls = new Map();
  const gridded = {grid: {size: 100, distance: 1, getCenterPoint: x => x,
    measurePath: ([a, b]) => ({distance: Math.abs(a - b)})}};
  const onGrid = value => ({...value, parent: gridded, getOccupiedGridSpaceOffsets(position) {
    calls.set(this.uuid, (calls.get(this.uuid) ?? 0) + 1);
    return [Math.round((position.x ?? this.x) / 100)];
  }});
  const mover = onGrid(token("mover", 0, 1));
  const adjacent = onGrid(token("near", 100, -1, {weapons: [sword]}));
  const firstStrike = onGrid(token("first", 600, -1, {weapons: [sword], edges: [edge("First Strike")]}));
  const distant = Array.from({length: 100}, (_, index) => onGrid(token("distant-" + index, 3000 + index * 100, -1, {weapons: [sword]})));
  const result = movementOpportunities(mover, {x: 0, y: 0}, [{x: 800, y: 0}], [adjacent, ...distant, firstStrike]);
  assert.deepEqual(result, {entries: [firstStrike], exits: [adjacent]});
  assert.equal(calls.size, 3);
  assert.equal(calls.get(adjacent.uuid), 1);
  assert.equal(calls.get(firstStrike.uuid), 1);
  assert.ok(calls.get(mover.uuid) <= 17);
});

test("movement uses the encounter roster and only samples paths near an eligible enemy", () => {
  const combat = {};
  const create = (id, x, disposition, options) => {
    const document = token(id, x, disposition, options);
    return {document, combatant: {...document.combatant, token: document, parent: combat}};
  };
  const runner = create("runner", 0, 1);
  const distant = create("distant", 10000, -1, {weapons: [sword]});
  const {document: mover} = runner;
  mover.combatant = runner.combatant;
  Object.defineProperty(distant.document, "combatant", {get: () => assert.fail("searched the roster a second time")});
  combat.combatants = [runner.combatant, distant.combatant];
  let sizeReads = 0;
  mover.getSize = () => { sizeReads++; return {width: 100, height: 100}; };
  const path = [{x: 0, y: 12000}];
  assert.deepEqual(movementOpportunities(mover, {x: 0, y: 0}, path), {entries: [], exits: []});
  assert.equal(sizeReads, 2);
  distant.document.x = 100;
  assert.deepEqual(movementOpportunities(mover, {x: 0, y: 0}, path), {entries: [], exits: [distant.document]});
  assert.ok(sizeReads > 2);
});

test("movement ignores either incapacitated token and requires the same encounter", () => {
  const mover = token("mover", 0, 1);
  const guard = token("guard", 100, -1, {weapons: [sword]});
  const check = () => movementOpportunities(mover, {x: 0, y: 0}, [{x: 800, y: 0}], [guard]).exits;
  assert.deepEqual(check(), [guard]);
  for (const participant of [mover, guard]) {
    const combatant = participant.combatant;
    for (const invalid of [null, {...combatant, parent: {}}, {...combatant, isIncapacitated: true},
      {...combatant, token: {uuid: "other-token"}}]) {
      participant.combatant = invalid;
      assert.deepEqual(check(), []);
    }
    participant.combatant = combatant;
    participant.actor.statuses.add("incapacitated");
    assert.deepEqual(check(), []);
    participant.actor.statuses.clear();
  }
});

test("Counterattack posts only when both tokens can participate in the encounter", async () => {
  const hooks = {}, posts = [];
  globalThis.Hooks = {on: (event, handler) => { hooks[event] = handler; }};
  globalThis.CONFIG = {queries: {}};
  const gm = {id: "gm", isGM: true};
  Object.assign(game, {user: gm, users: {activeGM: gm}, settings: {get: () => true}, modules: new Map()});
  const attacker = token("attacker", 0, 1);
  const defender = token("defender", 100, -1, {weapons: [sword], edges: [edge("Counterattack")]});
  const combat = {id: "encounter", started: true, round: 1, combatant: {id: "turn"}};
  for (const participant of [attacker, defender]) participant.combatant.parent = combat;
  const docs = new Map([[attacker.uuid, attacker], [defender.uuid, defender]]);
  globalThis.foundry = {utils: {escapeHTML: value => value, fromUuidSync: uuid => docs.get(uuid)}};
  globalThis.ChatMessage = {create: async data => posts.push(data)};
  installReactions();
  let id = 0;
  const miss = async () => {
    const attack = {id: ++id, fighting: true, kind: "melee", sourceTokenUuid: attacker.uuid, targets: [{uuid: defender.uuid, tn: 4}]};
    hooks.createChatMessage({whisper: [], isContentVisible: true, significantRoll: {total: 2, terms: [{}]},
      getFlag: (_scope, key) => key === "attack" ? attack : undefined});
    await new Promise(resolve => setImmediate(resolve));
  };
  for (const participant of [attacker, defender]) {
    participant.actor.statuses.add("incapacitated");
    await miss();
    participant.actor.statuses.clear();
    const combatant = participant.combatant;
    participant.combatant = null;
    await miss();
    participant.combatant = combatant;
  }
  assert.equal(posts.length, 0);
  combat.started = false;
  await miss();
  assert.equal(posts.length, 0);
  combat.started = true;
  await miss();
  assert.equal(posts.length, 1);
  assert.match(posts[0].content, /Counterattack/);
});

test("a movement chain batches repeat callbacks but starts a fresh card in a new round", async () => {
  const hooks = {}, posts = [];
  globalThis.Hooks = {on: (event, handler) => { hooks[event] = handler; }};
  globalThis.CONFIG = {queries: {}, Token: {movement: {actions: {}}}};
  const gm = {id: "gm", isGM: true};
  Object.assign(game, {user: gm, users: {activeGM: gm}, settings: {get: () => true}});
  const mover = token("moving-foe", 0, 1);
  const reactor = token("reacting-guard", 0, -1, {weapons: [sword]});
  const combat = {id: "combat", round: 1, started: true, combatant: {id: "turn"}};
  combat.combatants = [mover.combatant, reactor.combatant];
  for (const participant of [mover, reactor]) Object.assign(participant.combatant, {parent: combat, token: participant});
  globalThis.ChatMessage = {create: async data => {
    posts.push(data);
    return {getFlag: (scope, key) => data.flags[scope][key]};
  }};
  globalThis.foundry = {utils: {escapeHTML: value => value}};
  installReactions();
  const move = {method: "dragging", id: "same-movement-id", origin: {x: 0, y: 0},
    passed: {waypoints: [{x: 500, y: 0}]}};
  await hooks.moveToken(mover, move, {}, gm);
  await hooks.moveToken(mover, move, {}, gm);
  combat.round = 2;
  await hooks.moveToken(mover, move, {}, gm);
  assert.deepEqual(posts.map(post => post.flags["swade-better-combat"].freeAttackOffer[0].period), ["1", "2"]);
});
