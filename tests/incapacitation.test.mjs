import assert from "node:assert/strict";
import test from "node:test";
import {applyWounds, bleedingOutcome, installIncapacitation, stabilisationResult, waitForIncapacitation, woundApplication} from "../scripts/incapacitation.mjs";
import {injuryDuration} from "../scripts/injuries.mjs";

test("a full Wound track records overflow without increasing the stored Wounds", () => {
  assert.deepEqual(woundApplication(1, 3, 2), {value: 3, overflow: false});
  assert.deepEqual(woundApplication(1, 3, 4), {value: 3, overflow: true});
  assert.deepEqual(woundApplication(3, 3, 2), {value: 3, overflow: true});
  assert.deepEqual(woundApplication(0, 0, 1), {value: 0, overflow: true});
});

test("a refused Wound update stops damage processing before Incapacitation", async () => {
  const actor = {name: "QA character", system: {wounds: {value: 2, max: 3}}, update: async () => undefined};
  await assert.rejects(applyWounds(actor, null, 2), /prevented the Wound update/);
  assert.equal(actor.system.wounds.value, 2);
});

test("standalone damage applies Wounds without reading disabled Better Effects flags", async t => {
  const game = globalThis.game;
  t.after(() => { globalThis.game = game; });
  globalThis.game = {getPackageScopes: () => ["swade", "swade-better-combat"]};
  const actor = {uuid: "Actor.standalone", system: {wounds: {value: 0, max: 3}},
    async update(changes) { this.system.wounds.value = changes["system.wounds.value"]; return this; }};
  const message = {id: "message", flags: {}, getFlag: () => assert.fail("Disabled scope must not be queried")};
  assert.equal((await applyWounds(actor, {uuid: "target"}, 1, {message})).woundsAdded, 1);
});

test("removing multiple Incapacitated effects clears automatic Defeated once and preserves fatal defeat", async t => {
  const previous = {CONFIG: globalThis.CONFIG, game: globalThis.game, Hooks: globalThis.Hooks, ui: globalThis.ui};
  t.after(() => Object.assign(globalThis, previous));
  const hooks = new Map(), errors = [];
  const scope = "swade-better-combat";
  const actor = {uuid: "Actor.qa", documentName: "Actor", type: "npc", isOwner: true, effects: []};
  const user = {id: "gm"};
  const entry = {id: "combatant", actor, defeated: true, canUserModify: () => true, getFlag: () => entry.defeated};
  globalThis.CONFIG = {specialStatusEffects: {DEFEATED: "dead"}, statusEffects: {incapacitated: {}, dead: {}},
    ActiveEffect: {documentClass: class {}}, Item: {documentClass: class {}}, queries: {}};
  globalThis.game = {user, users: {activeGM: user}, swade: {effectCallbacks: new Map()}, combats: [{
    combatants: [entry], async updateEmbeddedDocuments(_type, [update]) { entry.defeated = update.defeated; }
  }]};
  globalThis.Hooks = {on(event, handler) { hooks.set(event, [...hooks.get(event) ?? [], handler]); }};
  globalThis.ui = {notifications: {error: message => errors.push(message)}};
  installIncapacitation();
  const incap = {parent: actor, statuses: new Set(["incapacitated"])};
  let deletes = 0;
  const defeat = {active: true, statuses: new Set(["dead", "incapacitated"]), flags: {[scope]: {incapacityDefeat: true}},
    async delete() {
      deletes++;
      await new Promise(resolve => setImmediate(resolve));
      if (!actor.effects.includes(this)) throw new Error('ActiveEffect "dead000000000000" does not exist!');
      actor.effects = actor.effects.filter(effect => effect !== this);
    }};
  const removed = (effect, options = {}) => hooks.get("deleteActiveEffect").forEach(hook => hook(effect, options, user.id));
  const flush = async () => {
    await waitForIncapacitation(actor);
    await new Promise(resolve => setImmediate(resolve));
  };

  actor.effects = [defeat];
  removed(incap, {revertingDamage: true});
  await flush();
  assert.equal(deletes, 0);

  removed(incap);
  removed({...incap});
  await flush();
  assert.equal(deletes, 1);
  assert.equal(entry.defeated, false);
  assert.deepEqual(errors, []);

  defeat.flags[scope].fatal = true;
  actor.effects = [defeat];
  entry.defeated = true;
  removed(incap);
  await flush();
  assert.deepEqual(actor.effects, [defeat]);
  assert.equal(entry.defeated, true);
});

test("automatic overflow commits the status and fires its cue while recovery work is still pending", async t => {
  const previous = {CONFIG: globalThis.CONFIG, game: globalThis.game, Hooks: globalThis.Hooks};
  t.after(() => Object.assign(globalThis, previous));
  const drop = Promise.withResolvers();
  const sounds = [], writes = [];
  const actor = {uuid: "qa-extra", type: "npc", isOwner: true, isWildcard: false, name: "Extra",
    system: {wounds: {value: 0, max: 0}}, effects: [], statuses: new Set(),
    async createEmbeddedDocuments(_type, effects) {
      writes.push(effects.map(effect => effect.statuses[0]));
      for (const effect of effects) {
        const id = effect.statuses[0];
        this.statuses.add(id);
        this.effects.push({active: true, statuses: new Set([id]), flags: effect.flags,
          getFlag: (scope, key) => effect.flags[scope]?.[key]});
      }
    }
  };
  globalThis.CONFIG = {specialStatusEffects: {DEFEATED: "dead"}, ActiveEffect: {documentClass: {
    fromStatusEffect: async id => ({toObject: () => ({statuses: [id], flags: {}})})
  }}};
  globalThis.Hooks = {callAll: (...args) => sounds.push(args)};
  globalThis.game = {modules: new Map([["swade-grid-inventory", {active: true, api: {storeHeldItems: () => drop.promise}}]])};
  const token = {uuid: "token-extra"};
  const context = {roll: ["damage"], actorUuid: "Actor.source", tokenUuid: "token-source",
    itemUuid: "Actor.source.Item.weapon", attacker: ["size0"], item: ["weapon"]};
  const message = {id: "attack", flags: {"swade-better-effects": {context}}};
  try {
    assert.deepEqual(await applyWounds(actor, token, 1, {automatic: true, message,
      damageFlags: ["damage", "fire"], damageTargetFlags: ["shield"]}), {woundsAdded: 0, incapacitated: true});
    assert.deepEqual(writes, [["incapacitated", "dead", "shaken", "prone"]]);
    assert.deepEqual(sounds, [["swadeBetterCombatWoundOverflow", actor, {
      messageId: "attack", targetUuid: "token-extra", sourceUuid: "token-source", itemUuid: context.itemUuid,
      rollFlags: ["damage", "fire"], targetFlags: ["shield"],
      rollContext: {actorUuid: context.actorUuid, itemUuid: context.itemUuid, attacker: context.attacker, item: context.item}
    }]]);
  } finally { drop.resolve([]); }
});

test("Incapacitation uses native Vigor outcomes and honors death protection", () => {
  assert.equal(injuryDuration({total: 2}, false), "permanent");
  assert.equal(injuryDuration({total: 4}, false), "healed");
  assert.equal(injuryDuration({total: 8}, false), "day");
  assert.equal(injuryDuration({total: 5, isCritfail: true}, false), "fatal");
  assert.equal(injuryDuration({total: 5, isCritfail: true}, true), "permanent");
});

test("Bleeding Out continues on success and stabilizes on a raise", () => {
  assert.equal(bleedingOutcome({total: 3}), "death");
  assert.equal(bleedingOutcome({total: 4}), "bleeding");
  assert.equal(bleedingOutcome({total: 8}), "stabilized");
  assert.equal(bleedingOutcome({total: 8, isCritfail: true}), "death");
});

test("stabilisation identifies all four result grades", () => {
  assert.equal(stabilisationResult({isCritfail: true, total: 8}), "critical");
  assert.equal(stabilisationResult({total: 3}), "failure");
  assert.equal(stabilisationResult({total: 4}), "success");
  assert.equal(stabilisationResult({total: 8}), "raise");
});
