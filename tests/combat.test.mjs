import assert from "node:assert/strict";
import test from "node:test";
import {attackOutcome} from "../scripts/attacks.mjs";
import {calculateDamage, canApplyDamage, damageTargets, installDamage} from "../scripts/damage.mjs";
import {attackUsesAmmo, firstTraitDieIsOne, powerState, damageOptions, usesBetterCombatAmmo} from "../scripts/equipment.mjs";
import {parseReach} from "../scripts/targeting-range.mjs";
import {calledShotFor, optionalFlag} from "../scripts/shared.mjs";

test("disabled companion scopes preserve stored data without invoking Foundry's throwing flag getter", () => {
  globalThis.game = {getPackageScopes: () => ["world", "swade"]};
  const unavailable = {getFlag: () => assert.fail("getFlag throws for inactive scopes")};
  assert.equal(optionalFlag(unavailable, "swade-grid-inventory", "naturalWeapon"), undefined);
  assert.equal(calledShotFor(unavailable), undefined);
  const legacy = {...unavailable, flags: {"swade-better-called-shots": {shot: {id: "head"}}}};
  assert.equal(calledShotFor(legacy).id, "head");
});

test("ammunition defaults by weapon type and mixed weapons spend rounds on ranged attacks", () => {
  const weapon = (isRanged, data = {}, shots = 6) => ({
    type: "weapon", system: {isRanged, shots, currentShots: 0}, getFlag: () => data
  });
  const mixed = weapon(true, {trackAmmo: false});
  assert.equal(usesBetterCombatAmmo(mixed), true);
  assert.equal(attackUsesAmmo(mixed, "ranged"), true);
  assert.equal(attackUsesAmmo(mixed, "melee"), false);
  assert.equal(usesBetterCombatAmmo(weapon(true, {trackAmmo: true, disableAmmo: true})), false);
  assert.equal(usesBetterCombatAmmo(weapon(false)), false);
  assert.equal(attackUsesAmmo(weapon(false, {trackAmmo: true}), "melee"), true);
  assert.equal(attackUsesAmmo(weapon(true, {}, 0), "ranged"), false);
});

test("Reach uses one grid space plus the printed bonus", () => {
  for (const [text, expected] of [["Reach", 1], ["Reach+1", 2], [" reach + 2″ ", 3], ["Allonge+3", 4], ["Reachable", null], ["Reach-1", null], ["6/12/24", null]]) {
    assert.equal(parseReach(text, "Allonge"), expected, text);
  }
});

test("damage honors AP, Heavy Armor, Hardy, and the wound cap", () => {
  assert.deepEqual(calculateDamage({damage: 11, ap: 9, toughness: 9, armor: 3}), {
    effectiveToughness: 6, blocked: false, shaken: true, wounds: 1, doubleShaken: false
  });
  assert.equal(calculateDamage({damage: 20, toughness: 6, heavyArmor: true}).wounds, 0);
  assert.equal(calculateDamage({damage: 40, toughness: 6, heavyArmor: true, heavyWeapon: true, woundCap: true}).wounds, 4);
  assert.equal(calculateDamage({damage: 6, toughness: 6, shaken: true}).doubleShaken, true);
  assert.equal(calculateDamage({damage: 6, toughness: 6, shaken: true, hardy: true}).wounds, 0);
});

test("Better Combat damage honors its own veto while coexisting with Targeted Damage", () => {
  let targeted = true;
  let veto = false;
  const calls = [];
  globalThis.game = {modules: {get: () => ({active: targeted})}};
  globalThis.Hooks = {call(name) {
    calls.push(name);
    return name === "swadeBetterCombatPreApplyDamage" ? !veto : false;
  }};
  const context = {};
  assert.equal(canApplyDamage({}, context, 1, 2), true);
  assert.equal(context.betterCombat, true);
  assert.deepEqual(calls, ["swadeBetterCombatPreApplyDamage"]);
  targeted = false;
  assert.equal(canApplyDamage({}, context, 1, 2), false);
  assert.equal(calls.at(-1), "swadePreCalcWounds");
  veto = true;
  targeted = true;
  assert.equal(canApplyDamage({}, context, 1, 2), false);
});

test("standalone damage commits once per scene token when two GMs submit the same result", async () => {
  const flags = new Map();
  const message = {significantRoll: {total: 12, options: {rollType: "damage"}},
    getFlag: (_scope, key) => flags.get(key), setFlag: async (_scope, key, value) => flags.set(key, value)};
  const actor = {uuid: "Actor.victim", type: "npc", isOwner: true, statuses: new Set(), items: [],
    system: {stats: {toughness: {value: 8}}, wounds: {value: 0, max: 3}},
    getFlag: () => undefined, async update(changes) { this.system.wounds.value = changes["system.wounds.value"]; },
    async toggleActiveEffect(status) { this.statuses.add(status); }};
  const token = {id: "target", uuid: "Scene.first.Token.target", actor, parent: {id: "first"}};
  const other = {...token, uuid: "Scene.second.Token.target", parent: {id: "second"}};
  const gm = {id: "gm", isGM: true};
  globalThis.game = {user: gm, messages: new Map([["attack", message]]), modules: new Map(), settings: {get: () => false}};
  globalThis.foundry = {utils: {fromUuid: async uuid => uuid === token.uuid ? token : other}};
  globalThis.Hooks = {on() {}, call: () => true, callAll() {}};
  globalThis.CONFIG = {queries: {}};
  installDamage();
  const apply = CONFIG.queries["swade-better-combat.applyDamage"];
  const request = {messageId: "attack", tokenUuid: token.uuid, values: {damage: 12, ap: 0, heavyWeapon: false, soaked: 0}};
  const results = await Promise.all([apply(request, {user: gm}), apply(request, {user: {...gm, id: "gm-2"}})]);
  assert.deepEqual(results, [true, false]);
  assert.equal(actor.system.wounds.value, 1);
  assert.equal(actor.statuses.has("shaken"), true);
  assert.equal(await apply({...request, tokenUuid: other.uuid}, {user: gm}), true);
  assert.equal(await apply(request, {user: gm}), false);
  assert.equal(actor.system.wounds.value, 2);
});

test("a SWADE Tools damage card with a missing recorded target does not pick a token in another scene", () => {
  const token = {id: "target", actor: {}};
  globalThis.canvas = {scene: {tokens: new Map([[token.id, token]])}};
  globalThis.game = {scenes: new Map(), user: {targets: new Set([token])}};
  const message = {speaker: {scene: "deleted"}, flags: {"swade-tools": {usetarget: token.id}}, getFlag: () => undefined};
  assert.deepEqual(damageTargets(message), []);
  message.flags["swade-tools"].usetarget = "";
  assert.deepEqual(damageTargets(message), [token]);
});

test("burnout reads each trait die's first face, including discarded dice, and ignores the Wild Die", () => {
  class WildDie { results = [{result: 1}]; }
  globalThis.game = {swade: {dice: {WildDie}}};
  const roll = die => ({terms: [{rolls: [{dice: [die]}, {dice: [new WildDie()]}]}]});
  assert.equal(firstTraitDieIsOne(roll({results: [{result: 6}, {result: 1}]})), false);
  assert.equal(firstTraitDieIsOne(roll({results: [{result: 1}]})), true);
});

test("charged packs gate only their configured actions and damage profiles stack", () => {
  const data = {powered: true, actions: {burst: {cost: 2}}, pack: {charge: 1, profile: {capacity: 4}}};
  const item = {getFlag: () => data, system: {ap: 1}};
  assert.equal(powerState(item).allowed, true);
  assert.equal(powerState(item, "burst").allowed, false);
  data.actions.access = {pack: "different-pack"};
  assert.equal(powerState(item, "access").allowed, false);
  data.pack.burned = true;
  assert.equal(powerState(item).active, false);
  const pack = {name: "Pack", ap: 2, damage: "+1d6", heavy: true, flags: ["powered"]};
  const ammo = {name: "Round", ap: 1, damage: "-2", flags: ["tracer"]};
  const options = damageOptions(item, {}, [pack, ammo]);
  assert.equal(options.ap, 4);
  assert.equal(options.isHeavyWeapon, true);
  assert.deepEqual(options.effectFlags, ["powered", "tracer"]);
  assert.deepEqual(options.additionalMods.map(mod => mod.value), ["+1d6", "-2"]);
});

test("a multi-die attack tracks each kept die against the saved target number", () => {
  const roll = {total: 11, terms: [{total: 8, rolls: [{total: 8}, {total: 4}, {total: 6}],
    results: [{active: true}, {active: true}, {active: false, discarded: true}]}]};
  const message = {significantRoll: roll, getFlag: (_scope, key) => key === "attack" ? {targets: [{uuid: "target", tn: 6}]} : 0};
  assert.deepEqual(attackOutcome(message, {uuid: "target"}), {hit: true, raise: true, shots: [
    {shot: 0, hit: true, raise: true}, {shot: 1, hit: true, raise: false}
  ]});
  roll.isCritfail = true;
  assert.equal(attackOutcome(message, {uuid: "target"}).hit, false);
});
