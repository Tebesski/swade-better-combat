import {test} from "node:test";
import assert from "node:assert/strict";
import {installBystanders, missedBystanderDice, replaceBystanderShots} from "../scripts/bystanders.mjs";
import {adjacentTokens, exposeRangedAttacker, oversizedPenalty, weaponPosition} from "../scripts/combat-positions.mjs";
import {attackOutcome} from "../scripts/attacks.mjs";
import {attackSkill} from "../scripts/shared.mjs";

test("Throwing can use the Athletics SWID and only missed dice trigger bystander scene scans", async () => {
  const keys = ["CONFIG", "foundry", "game", "Hooks", "ChatMessage"];
  const previous = Object.fromEntries(keys.map(key => [key, globalThis[key]]));
  let scans = 0, proposals = 0;
  const hooks = new Map(), gm = {id: "gm", isGM: true};
  const scene = {grid: {isSquare: true}, tokens: {filter(fn) { scans++; return [victim].filter(fn); }}};
  const token = (uuid, i) => ({uuid, name: uuid, parent: scene, actor: {}, getOccupiedGridSpaceOffsets: () => [{i, j: 1}]});
  const source = token("shooter", 0), target = token("enemy", 4), victim = token("civilian", 5);
  const docs = new Map([[source.uuid, source], [target.uuid, target], ["weapon", {type: "weapon", system: {}}]]);
  globalThis.Hooks = {on: (name, handler) => hooks.set(name, handler)};
  globalThis.game = {user: gm, users: Object.assign([gm], {activeGM: gm}), settings: {get: () => false}, modules: new Map(),
    i18n: {localize: key => key}};
  globalThis.foundry = {utils: {fromUuidSync: uuid => docs.get(uuid), escapeHTML: value => value}};
  globalThis.ChatMessage = {create: async () => { proposals++; }};
  const trait = {name: "Localized Athletics", system: {swid: "athletics"}};
  try {
    assert.equal(attackSkill(trait, {includeAthletics: true}), "athletics");
    assert.equal(attackSkill(trait), undefined);
    installBystanders();
    const send = (id, face, total) => hooks.get("createChatMessage")({id,
      significantRoll: {total, terms: [{total: face, rolls: [{total: face, dice: [{results: [{result: face}]}]}]}]},
      flags: {"swade-better-combat": {attack: {kind: "ranged", skillId: "athletics", sourceTokenUuid: source.uuid,
        itemUuid: "weapon", targets: [{uuid: target.uuid, tn: 4}]}}}});
    send("ordinary", 6, 6);
    send("modified", 1, 4);
    assert.equal(scans, 0);
    send("miss", 1, 1);
    assert.equal(scans, 1);
    assert.equal(proposals, 1);
  } finally {
    Object.assign(globalThis, previous);
  }
});

test("oversize training reduces the one-handed penalty in two steps", () => {
  const actor = {itemTypes: {edge: []}};
  assert.equal(oversizedPenalty(actor, true, false), -4);
  assert.equal(oversizedPenalty(actor, true, true), 0);
  actor.itemTypes.edge.push({name: "Oversize Weapon Adept", system: {}});
  assert.equal(oversizedPenalty(actor, true, false), -2);
  actor.itemTypes.edge.push({name: "Different displayed name", system: {swid: "oversize-weapon-master"}});
  assert.equal(oversizedPenalty(actor, true, false), 0);
});

test("two-handed ranged attacks include diagonal adjacency and honor Close-Quarters Combat", () => {
  globalThis.CONFIG = {SWADE: {CONST: {EQUIP_STATE: {TWO_HANDS: 5}}}};
  const parent = {grid: {isSquare: true}, tokens: []};
  const actor = {uuid: "actor", itemTypes: {edge: []}};
  const weapon = {type: "weapon", system: {equipStatus: 5}, getFlag: (_s, key) => key === "requiresTwoHands"};
  const source = {parent, actor, disposition: 1, getOccupiedGridSpaceOffsets: () => [{i: 1, j: 1}]};
  const nearby = {parent, disposition: -1, actor: {uuid: "enemy", statuses: new Set()},
    getOccupiedGridSpaceOffsets: () => [{i: 2, j: 2}]};
  const distant = {parent, disposition: -1, actor: {uuid: "other"}, getOccupiedGridSpaceOffsets: () => [{i: 5, j: 5}]};
  parent.tokens.push(source, nearby);
  assert.equal(adjacentTokens(source, nearby), true);
  assert.equal(weaponPosition(weapon, actor, "ranged", [nearby], source).blocked, true);
  assert.equal(weaponPosition(weapon, actor, "ranged", [distant], source).vulnerable, true);
  actor.itemTypes.edge.push({name: "Close-Quarters Combat", system: {}});
  assert.deepEqual(weaponPosition(weapon, actor, "ranged", [distant], source), {penalty: 0});
  assert.equal(weaponPosition(weapon, actor, "ranged", [nearby], source).vulnerable, true);
});

test("bystanders use the first face of skill dice, spray threshold, and Wild Die gate", () => {
  const dice = [{face: 1, total: 1}, {face: 2, total: 2}, {face: 1, total: 1, wild: true}];
  assert.deepEqual(missedBystanderDice(dice, {bonus: 0, tn: 4}), [0]);
  assert.deepEqual(missedBystanderDice(dice, {rof: 2, bonus: 0, tn: 4}), [0, 1]);
  dice[2].total = 5;
  assert.deepEqual(missedBystanderDice(dice, {bonus: 0, tn: 4}), []);
  assert.deepEqual(missedBystanderDice(dice, {shotgun: true, bonus: 0, tn: 4}), [0, 1]);
});

test("bystanders replace only their assigned missed shots and preserve the other target results", () => {
  const attack = {kind: "ranged", rof: 3, targets: [
    {uuid: "first", tn: 4}, {uuid: "second", tn: 4}, {uuid: "third", tn: 8}
  ]};
  const dice = [{total: 6}, {total: 1}, {total: 5}, {total: 4, wild: true}];
  const significantRoll = {total: 15, terms: [{total: 15,
    results: dice.map((_die, index) => ({active: index !== 3, discarded: index === 3})),
    rolls: dice.map(die => ({total: die.total, dice: [{constructor: {DENOMINATION: die.wild ? "w" : "x"},
      results: [{result: die.total}]}]}))
  }]};
  const message = {significantRoll, getFlag: (_module, flag) => flag === "attack" ? attack : undefined};
  assert.equal(attackOutcome(message, {uuid: "first"}).hit, true);
  assert.equal(attackOutcome(message, {uuid: "second"}).hit, false);
  assert.equal(attackOutcome(message, {uuid: "third"}).hit, false);
  const replacement = {from: "second", die: 1, uuid: "bystander", tn: 4};
  attack.targets = replaceBystanderShots(attack, dice, [replacement]);
  assert.deepEqual(attack.targets.map(target => target.uuid), ["first", "bystander", "third"]);
  assert.deepEqual(attackOutcome(message, {uuid: "first"}).shots.map(result => result.shot), [0]);
  assert.equal(attackOutcome(message, {uuid: "third"}).hit, false);
  assert.deepEqual(attackOutcome(message, {uuid: "bystander"}).shots, [{shot: 1, hit: true, raise: false}]);
  const single = {...attack, targets: [{uuid: "only", tn: 4}]};
  single.targets = replaceBystanderShots(single, dice, [{...replacement, from: "only"}]);
  assert.deepEqual(single.targets[0].skillDice, [0, 2]);
  assert.deepEqual(single.targets[1].accidentalHits, [1]);

  attack.targets = [{uuid: "first", tn: 4}, {uuid: "second", tn: 4}, {uuid: "third", tn: 8}];
  significantRoll.terms[0].results[1] = {active: false, discarded: true};
  significantRoll.terms[0].results[3] = {active: true, discarded: false};
  assert.deepEqual(attackOutcome(message, {uuid: "second"}).shots.map(result => result.shot), [3]);
  assert.deepEqual(attackOutcome(message, {uuid: "first"}).shots.map(result => result.shot), [0]);
});

test("an out-of-reach melee target does not take a hit from the same roll as an in-reach target", () => {
  const attack = {kind: "melee", meleeReach: 2, targets: [{uuid: "near", tn: 5}, {uuid: "far", tn: 5, outOfReach: true}]};
  const message = {significantRoll: {total: 12, terms: []}, getFlag: (_module, flag) => flag === "attack" ? attack : undefined};
  assert.equal(attackOutcome(message, {uuid: "near"}).raise, true);
  assert.deepEqual(attackOutcome(message, {uuid: "far"}), {hit: false, raise: false, shots: []});
});

test("ranged engagement creates the standard Vulnerable status through the next turn start", async () => {
  const previous = globalThis.CONFIG;
  try {
    const recorded = [];
    const actor = {isOwner: true, effects: new Map(), statuses: new Set(),
      token: {combatant: {id: "attacker", parent: {started: true}}}};
    const effect = {_id: "vulnerable000000", name: "Vulnerable", statuses: ["vulnerable"]};
    globalThis.CONFIG = {ActiveEffect: {documentClass: {
      getEffectStart: combat => ({combat: combat && "encounter", combatant: combat && "previous-combatant"}),
      fromStatusEffect: async (status, options) => {
        assert.equal(status, "vulnerable");
        assert.equal(options.parent, actor);
        return {id: effect._id, toObject: () => ({...effect})};
      },
      create: async (data, options) => recorded.push({data, options})
    }}};
    // Foundry Collections expose find as well as get.
    actor.effects.find = () => undefined;
    await exposeRangedAttacker(actor);
    actor.statuses.add("vulnerable");
    await exposeRangedAttacker(actor);
    assert.deepEqual(recorded, [{data: {...effect, start: {combat: "encounter", combatant: "attacker"},
      duration: {value: null, units: "seconds", expiry: "turnStart", expired: false}},
      options: {parent: actor, keepId: true}}]);
  } finally {
    globalThis.CONFIG = previous;
  }
});
