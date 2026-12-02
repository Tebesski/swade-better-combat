import assert from "node:assert/strict";
import test from "node:test";
import {breachingSledgeUpdate} from "../scripts/breaching-sledge.mjs";
import {canRecoverShaken, installStunCharge, runStunChargeMacro, stunAfterDamage} from "../scripts/stun-charge.mjs";
import {BREACHING_ACCUMULATOR, STUN_CHARGE_ACTION, STUN_CHARGE_COST, stunChargeArmed, stunEffect} from "../scripts/stun-charge-rules.mjs";

const scope = "swade-better-combat";

function scenario(rolls) {
  const hooks = new Map(), flags = {}, basic = new Set(["shaken"]);
  let rollCount = 0, nativeRecovery = 0;
  const actor = {
    type: "npc", name: "Defender", uuid: "Actor.defender", isOwner: true, effects: [],
    get statuses() { return new Set([...basic, ...this.effects.flatMap(effect => [...effect.statuses])]); },
    getFlag: (_scope, key) => flags[key],
    async setFlag(_scope, key, value) { flags[key] = value; },
    async unsetFlag(_scope, key) { delete flags[key]; },
    async rollAttribute(trait) {
      assert.equal(trait, "vigor");
      rollCount++;
      return {total: rolls.shift(), terms: [{}], setRerollable() {}, async evaluate() {}, async toMessage() {}};
    },
    async toggleActiveEffect(id, {active}) { if (active) basic.add(id); else basic.delete(id); },
    async createEmbeddedDocuments(type, [data]) {
      assert.equal(type, "ActiveEffect");
      const effect = {...data, active: true, statuses: new Set(data.statuses),
        async update(changes) { this.flags[scope].stunCharge.lastTurn = changes[`flags.${scope}.stunCharge.lastTurn`]; },
        async delete() { this.active = false; actor.effects.splice(actor.effects.indexOf(this), 1); }};
      actor.effects.push(effect);
      return [effect];
    }
  };
  class Combatant {
    get isIncapacitated() { return this.actor?.statuses.has("incapacitated"); }
    get isDefeated() { return this.actor?.statuses.has("dead") || this.isIncapacitated; }
  }
  const defender = Object.assign(new Combatant(), {actor, id: "defender"});
  const combat = {id: "combat", started: true, round: 1, combatant: {id: "attacker"},
    combatants: new Map([[defender.id, defender]])};
  const token = {uuid: "Scene.test.Token.defender", actor, combatant: {parent: combat}};
  const effectCallbacks = new Map([["shaken", () => { nativeRecovery++; }]]);
  globalThis.CONFIG = {Combatant: {documentClass: Combatant}, specialStatusEffects: {DEFEATED: "dead"}};
  globalThis.Hooks = {on: (name, callback) => hooks.set(name, callback)};
  globalThis.game = {combat, combats: new Map([[combat.id, combat]]), user: {isGM: true, id: "gm"}, users: {activeGM: {id: "gm"}},
    swade: {effectCallbacks}, settings: {get: () => "publicroll"}};
  globalThis.foundry = {dice: {terms: {}}};
  globalThis.ChatMessage = {getSpeaker() {}};
  globalThis.ui = {notifications: {warn() {}, error: message => assert.fail(message)}};
  installStunCharge();
  const advance = async (id, round) => {
    const previous = {round: combat.round, combatantId: combat.combatant.id};
    combat.round = round;
    combat.combatant = combat.combatants.get(id) ?? {id};
    await hooks.get("combatTurnChange")(combat, previous, {round, combatantId: id});
  };
  const damage = {id: "damage", getFlag: (_scope, key) => key === "damage" ? {stunCharge: true} : undefined};
  const tryUnshake = () => effectCallbacks.get("shaken")({parent: actor});
  return {actor, token, defender, damage, advance, rolls: () => rollCount, tryUnshake, unshakes: () => nativeRecovery};
}

test("damaging charged hits get one resistance roll and temporary stun leaves an Extra in initiative", async () => {
  const {actor, token, defender, damage, advance, rolls, tryUnshake, unshakes} = scenario([3, 2, 5]);
  await stunAfterDamage(damage, token, {wounds: 0, shaken: false});
  assert.equal(rolls(), 0);
  await stunAfterDamage(damage, token, {wounds: 1});
  await stunAfterDamage(damage, token, {wounds: 1});
  assert.equal(rolls(), 1);
  assert.ok(actor.statuses.has("prone") && actor.statuses.has("incapacitated"));
  assert.equal(defender.isDefeated, false);
  await advance("defender", 1);
  assert.ok(stunEffect(actor));
  await advance("attacker", 1);
  await advance("defender", 2);
  assert.equal(rolls(), 3);
  assert.equal(stunEffect(actor), undefined);
  assert.ok(actor.statuses.has("shaken"));
  assert.equal(canRecoverShaken(actor), false);
  tryUnshake();
  assert.equal(unshakes(), 0);
  await advance("attacker", 2);
  assert.equal(canRecoverShaken(actor), false);
  await advance("defender", 3);
  tryUnshake();
  assert.equal(unshakes(), 1);
});

test("a raise clears Shaken while preserving Prone and a separate wound effect still defeats the actor", async () => {
  const {actor, token, defender, damage, advance} = scenario([3, 8]);
  await stunAfterDamage(damage, token, {shaken: true});
  const [wound] = await actor.createEmbeddedDocuments("ActiveEffect", [{statuses: ["incapacitated"], flags: {}}]);
  assert.equal(defender.isDefeated, true);
  await wound.delete();
  await advance("defender", 1);
  assert.equal(actor.statuses.has("incapacitated"), false);
  assert.equal(actor.statuses.has("shaken"), false);
  assert.equal(actor.statuses.has("prone"), true);
  assert.equal(canRecoverShaken(actor), true);
});

test("manual Stun Charge uses the target and pays one compatible charge from the item", async () => {
  const {token, rolls} = scenario([5, 5]);
  const data = {powered: true, chargeTrigger: "damage", actions: {stun: STUN_CHARGE_COST},
    pack: {charge: 1, profile: {code: BREACHING_ACCUMULATOR, capacity: 3}}};
  const item = {isOwner: true, actor: {isOwner: true}, system: {actions: {additional: {stun: STUN_CHARGE_ACTION}}},
    getFlag: () => data, async setFlag(_scope, key, value) { assert.equal(key, "equipment.pack"); data.pack = value; }};
  game.user.targets = new Set();
  await runStunChargeMacro({item});
  assert.equal(data.pack.charge, 1);
  game.user.targets.add({document: token});
  await runStunChargeMacro({item});
  assert.equal(data.pack.charge, 0);
  assert.equal(rolls(), 1);
  await runStunChargeMacro({item});
  assert.equal(rolls(), 1);
  await runStunChargeMacro({token, id: "automatic"});
  assert.equal(rolls(), 2);
});

test("old Sledge copies keep their charge and gain the shared Stun Charge rule", () => {
  const equipment = {packs: [{code: BREACHING_ACCUMULATOR}],
    pack: {charge: 1, profile: {code: BREACHING_ACCUMULATOR, raiseDie: 10}}};
  const item = {type: "weapon", name: "Breaching Sledge", getFlag: (_scope, key) => key === "equipment" ? equipment : undefined,
    _source: {system: {actions: {additional: {}}, notes: "Two-Handed; Unwieldy; Custom note.",
      description: "<p>Custom text. Unwieldy gives −2 to conceal and requires an action and an Agility roll to draw.</p>"}}};
  const changes = breachingSledgeUpdate(item);
  assert.equal(changes["system.notes"], "Two-Handed; Custom note.");
  assert.equal(changes["system.description"], "<p>Custom text. </p>");
  assert.equal(changes[`flags.${scope}.equipment.pack.profile.raiseDie`], 0);
  assert.equal(changes[`flags.${scope}.equipment.pack.charge`], undefined);
  assert.deepEqual(changes["system.actions.additional.stunCharge"], STUN_CHARGE_ACTION);
  assert.deepEqual(changes[`flags.${scope}.equipment.actions.stunCharge`], STUN_CHARGE_COST);
  const weapon = {system: {actions: {additional: {stunCharge: STUN_CHARGE_ACTION}}}};
  const configured = {actions: {stunCharge: STUN_CHARGE_COST}};
  const use = {available: true, cost: 1, pack: equipment.pack};
  assert.equal(stunChargeArmed(weapon, configured, use), true);
  assert.equal(stunChargeArmed(weapon, configured, {...use, cost: 0}), false);
});
