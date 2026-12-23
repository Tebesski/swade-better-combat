import assert from "node:assert/strict";
import test from "node:test";
import {successfulAttack} from "../scripts/attacks.mjs";
import {toggleGear} from "../scripts/gear-toggle.mjs";
import {ChargeDeadlines} from "../scripts/charge-deadlines.mjs";
import {AMMUNITION_TYPE, SUCCESSFUL_ATTACK, canUse, chargeExpired, chargeSupply, commitAttack, compatibleSupplies, damageOptions, installEquipment,
  damageRollProfiles, equipmentData, linkedDamageAllowed, powerState, servicePack, spendPower} from "../scripts/equipment.mjs";

const moduleId = "swade-better-combat";
const packPath = `flags.${moduleId}.equipment.pack`;

test("charge deadlines include the upper boundary in both directions and deduplicate readiness and expiry", () => {
  const deadlines = new ChargeDeadlines();
  deadlines.set("a", 20, 10);
  deadlines.set("b", 20, 20);
  deadlines.set("c", 30);
  assert.deepEqual([...deadlines.crossed(0, 20)], ["a", "b"]);
  assert.deepEqual([...deadlines.crossed(20, 10)], ["a", "b"]);
  assert.deepEqual([...deadlines.crossed(20, 29)], []);
  assert.deepEqual([...deadlines.crossed(30, 30)], []);
  deadlines.set("a", 35, 30);
  deadlines.delete("c");
  assert.deepEqual([...deadlines.crossed(29, 42)], ["a"]);
  assert.deepEqual([...deadlines.crossed(0, 19)], []);
});

test("clock updates refresh only actors whose installed charge crosses its deadline", () => {
  const hooks = new Map();
  class Items extends Map { [Symbol.iterator]() { return this.values(); } }
  class Item {}
  globalThis.Hooks = {on: (event, callback) => hooks.set(event, callback), once: (event, callback) => hooks.set(event, callback)};
  globalThis.CONFIG = {Item: {documentClass: Item}};
  const actor = {items: new Items(), resets: 0, reset() { this.resets++; }, render() {}};
  const idle = {items: new Items(), reset: () => assert.fail("unrelated actor refreshed")};
  const first = {id: "a", actor, getFlag: () => ({pack: {expiresAt: 100}}), render() {}};
  const second = {id: "b", actor, getFlag: () => ({pack: {expiresAt: 105}}), render() {}};
  actor.items.set(first.id, first);
  actor.items.set(second.id, second);
  globalThis.game = {actors: [idle, actor]};
  installEquipment(() => {});
  hooks.get("ready")();
  const tick = hooks.get("updateWorldTime");
  tick(95, 5);
  assert.equal(actor.resets, 0);
  tick(110, 15);
  assert.equal(actor.resets, 1);
  tick(120, 10);
  assert.equal(actor.resets, 1);
  tick(95, -25);
  assert.equal(actor.resets, 2);
  hooks.get("deleteItem")(first);
  tick(100, 5);
  assert.equal(actor.resets, 2);
});

test("changing or removing a battery upgrade reindexes only its suit’s charge deadline", () => {
  const hooks = new Map();
  class Items extends Map { [Symbol.iterator]() { return this.values(); } }
  globalThis.Hooks = {on: (event, callback) => hooks.set(event, callback), once: (event, callback) => hooks.set(event, callback)};
  globalThis.CONFIG = {Item: {documentClass: class {}}};
  const actor = {items: new Items(), resets: 0, reset() { this.resets++; }, render() {}};
  globalThis.game = {actors: [actor]};
  let scans = 0;
  actor.items.filter = predicate => [...actor.items].filter(predicate);
  const suit = {id: "suit", type: "armor", actor, render() {}, getFlag: (_scope, key) =>
    ({chassis: {battery: {duration: 100}}, equipment: {pack: {expiresAt: 100}}})[key]};
  const unrelated = {id: "other", type: "armor", actor, getFlag(_scope, key) { if (key === "chassis") scans++; }};
  const flags = {attachment: {slot: "power-armour-mod"}, mountedTo: suit.id, chassisMod: {battery: {duration: 200}}};
  const mod = {id: "mod", type: `${moduleId}.attachment`, actor, getFlag: (_scope, key) => flags[key]};
  for (const item of [suit, unrelated, mod]) actor.items.set(item.id, item);
  installEquipment(() => {});
  hooks.get("ready")();
  scans = 0;
  const tick = hooks.get("updateWorldTime");
  tick(100, 10);
  assert.equal(actor.resets, 0);
  delete flags.chassisMod;
  hooks.get("updateItem")(mod, {});
  assert.equal(scans, 0);
  tick(100, 10);
  assert.equal(actor.resets, 1);
  flags.chassisMod = {battery: {duration: 200}};
  hooks.get("updateItem")(mod, {});
  tick(100, 10);
  assert.equal(actor.resets, 1);
  actor.items.delete(mod.id);
  hooks.get("deleteItem")(mod);
  tick(100, 10);
  assert.equal(actor.resets, 2);
});

function fixture({trigger = "action", charge = 10, durationHours = 0, quantity = 1, expendable = false} = {}) {
  const calls = {created: [], removed: [], sounds: [], prepared: []};
  let idCounter = 0;
  const actor = {isOwner: true, items: new Map(),
    async updateEmbeddedDocuments(_type, updates) {
      for (const update of updates) await this.items.get(update._id).update(update);
      return updates.map(update => this.items.get(update._id));
    },
    async createEmbeddedDocuments(_type, data) {
      const created = data.map(entry => document(`created-${++idCounter}`, entry));
      calls.created.push(...created);
      return created;
    },
    async deleteEmbeddedDocuments(_type, ids) {
      calls.removed.push(...ids);
      ids.forEach(id => this.items.delete(id));
    }};
  actor.items.filter = predicate => [...actor.items.values()].filter(predicate);
  actor.items.find = predicate => [...actor.items.values()].find(predicate);
  globalThis.game = {time: {worldTime: 3600}, modules: new Map([["swade-grid-inventory", {api: {
    prepareCarriedItems(a, data) { assert.equal(a, actor); calls.prepared.push(...data); return data; },
    playSound(item, event) { calls.sounds.push([item.id, event]); }
  }}]])};
  globalThis.foundry = {utils: {randomID: () => `pack-${++idCounter}`, deepClone: structuredClone,
    getProperty: (object, key) => key.split(".").reduce((part, name) => part?.[name], object)}};

  function document(id, {name, type, system, flags}) {
    const item = {id, name, type, system, flags, actor, isOwner: true,
      _source: {system, flags},
      getFlag: (scope, key) => flags[scope]?.[key], toObject: () => structuredClone({name, type, system, flags}),
      async update(changes) {
        if (Object.hasOwn(changes, packPath)) flags[moduleId].equipment.pack = changes[packPath];
        if (Object.hasOwn(changes, "system.quantity")) system.quantity = changes["system.quantity"];
        const replacement = `flags.${moduleId}.equipment.needsReplacement`;
        if (Object.hasOwn(changes, replacement)) flags[moduleId].equipment.needsReplacement = changes[replacement];
        return this;
      }};
    actor.items.set(id, item);
    return item;
  }
  const equipment = {powered: true, requiresPower: true, chargeTrigger: trigger, burnout: false,
    packs: [{code: "mana"}], actions: {pulse: {cost: 3, pack: "mana"}}};
  const weapon = document("blade", {name: "Manablade", type: "weapon", system: {ap: 0, damage: "@str+d8"},
    flags: {[moduleId]: {equipment}}});
  const source = document("mana", {name: "Mana Accumulator", type: AMMUNITION_TYPE,
    system: {quantity, subtype: "charge", ammoCode: "mana", destroyWhenEmpty: expendable,
      charges: {hasCharges: true, charges: [{value: charge, max: 10}]}},
    flags: {[moduleId]: {supply: {kind: "ammo", durationHours, expendable, ap: 4, heavy: true}}}});
  return {actor, weapon, source, calls, loaded: () => equipmentData(weapon).pack};
}

test("a battery has its own pool and can be unloaded with exactly its remaining charges", async () => {
  const {weapon, source, calls, loaded} = fixture({quantity: 2});
  assert.equal(canUse(weapon, "pulse", {notify: false}), false);
  assert.deepEqual(compatibleSupplies(weapon, "ammo"), []);
  assert.deepEqual(compatibleSupplies(weapon, "pack"), [source]);
  assert.equal(await servicePack(weapon, "install", source.id), true);
  assert.deepEqual(calls.sounds, [[source.id, "equip"]]);
  assert.equal(loaded().charge, 10);
  assert.equal(source.system.quantity, 1);
  await spendPower(weapon, "pulse");
  assert.equal(loaded().charge, 7);
  assert.equal(source.system.charges.charges[0].value, 10);
  await servicePack(weapon, "remove");
  assert.equal(loaded(), null);
  const [returned] = calls.created;
  assert.equal(calls.prepared.length, 1);
  assert.equal(returned.system.charges.charges[0].value, 7);
  await servicePack(weapon, "install", returned.id);
  assert.equal(loaded().charge, 7);
  assert.deepEqual(calls.removed, [returned.id]);
});

test("toggleable gear spends timed charge only while switched on and preserves the balance when ejected", async () => {
  const {actor, weapon: gear, source, loaded, calls} = fixture({durationHours: 1});
  const flags = gear.flags[moduleId];
  gear.type = "gear";
  flags.gearToggle = {enabled: true, sounds: {on: "gear-on.ogg", off: "gear-off.ogg"}};
  const played = [];
  foundry.audio = {AudioHelper: {async play({src}, broadcast) { played.push([src, broadcast]); }}};
  gear.effects = actor.effects = [];
  game.user = {targets: new Set()};
  const update = gear.update.bind(gear);
  gear.update = async changes => {
    await update(changes);
    if (changes[`flags.${moduleId}.gearToggleState`]) flags.gearToggleState = changes[`flags.${moduleId}.gearToggleState`];
    if (`flags.${moduleId}.-=gearToggleState` in changes) delete flags.gearToggleState;
    return gear;
  };
  assert.equal(await servicePack(gear, "install", source.id), true);
  assert.equal(loaded().remainingDuration, 3600);
  game.time.worldTime += 7200;
  assert.equal(await toggleGear(gear), true);
  game.time.worldTime += 1200;
  assert.equal(await toggleGear(gear), false);
  assert.equal(loaded().remainingDuration, 2400);
  assert.equal(await servicePack(gear, "remove"), true);
  game.time.worldTime += 7200;
  assert.equal(await servicePack(gear, "install", calls.created[0].id), true);
  assert.equal(await toggleGear(gear), true);
  game.time.worldTime += 2400;
  assert.equal(powerState(gear).expired, true);
  assert.equal(await toggleGear(gear), false);
  await assert.rejects(toggleGear(gear), /usable charge/);
  assert.deepEqual(played, [["gear-on.ogg", true], ["gear-off.ogg", true], ["gear-on.ogg", true], ["gear-off.ogg", true]]);
});

test("a weapon toggle can require a charge without pausing the weapon’s charge timer", async () => {
  const {actor, weapon, source, loaded} = fixture({durationHours: 1});
  const flags = weapon.flags[moduleId];
  flags.gearToggle = {enabled: true, requiresCharge: true};
  weapon.effects = actor.effects = [];
  game.user = {targets: new Set()};
  const update = weapon.update.bind(weapon);
  weapon.update = async changes => {
    await update(changes);
    if (changes[`flags.${moduleId}.gearToggleState`]) flags.gearToggleState = changes[`flags.${moduleId}.gearToggleState`];
    if (`flags.${moduleId}.-=gearToggleState` in changes) delete flags.gearToggleState;
    return weapon;
  };
  await assert.rejects(toggleGear(weapon), /usable charge/);
  await servicePack(weapon, "install", source.id);
  const expiresAt = loaded().expiresAt;
  assert.equal(await toggleGear(weapon), true);
  assert.equal(await toggleGear(weapon), false);
  assert.equal(loaded().expiresAt, expiresAt);
  assert.equal(loaded().remainingDuration, null);
});

test("a rejected gear toggle restores the original state and its owned effects", async () => {
  const {actor, weapon: gear} = fixture();
  const flags = gear.flags[moduleId], stateKey = `flags.${moduleId}.gearToggleState`;
  gear.type = "gear";
  gear.uuid = "Actor.demo.Item.gear";
  flags.equipment.powered = false;
  flags.gearToggle = {enabled: true, behaviors: [{type: "effect", uuid: ".ActiveEffect.original"}]};
  const docs = [{id: "original", documentName: "ActiveEffect", testUserPermission: () => true, getFlag: () => undefined,
    toObject: () => ({_id: "original", name: "Light"})}];
  gear.effects = Object.assign(docs, {get: id => docs.find(effect => effect.id === id)});
  actor.effects = [];
  game.user = {targets: new Set()};
  gear.createEmbeddedDocuments = async (_type, sources) => sources.map(data => {
    const id = data._id ?? "active";
    const effect = {id, getFlag: (scope, key) => data.flags[scope]?.[key], toObject: () => ({...data, _id: id})};
    docs.push(effect);
    return effect;
  });
  gear.deleteEmbeddedDocuments = async (_type, ids) => ids.map(id => docs.splice(docs.findIndex(effect => effect.id === id), 1)[0]);
  let allow = false;
  gear.update = async changes => {
    if (!allow) return;
    if (stateKey in changes) flags.gearToggleState = changes[stateKey];
    else delete flags.gearToggleState;
    return gear;
  };
  await assert.rejects(toggleGear(gear), /could not be saved/);
  assert.deepEqual(docs.map(effect => effect.id), ["original"]);
  assert.equal(flags.gearToggleState, undefined);
  allow = true;
  assert.equal(await toggleGear(gear), true);
  const state = flags.gearToggleState;
  allow = false;
  await assert.rejects(toggleGear(gear), /could not be saved/);
  assert.deepEqual(docs.map(effect => effect.id), ["original", "active"]);
  assert.equal(flags.gearToggleState, state);
  allow = true;
  assert.equal(await toggleGear(gear), false);
  assert.deepEqual(docs.map(effect => effect.id), ["original"]);
});

test("an enhanced power unit uses its extended deadline in the manager and across ejection and reinstallation", async () => {
  const {actor, weapon: suit, source, calls, loaded} = fixture({durationHours: 1, expendable: true});
  suit.type = "armor";
  suit.flags[moduleId].chassis = {battery: {duration: 3600}};
  const upgrade = {id: "upgrade", type: `${moduleId}.attachment`, actor, getFlag: (_scope, key) =>
    ({attachment: {slot: "power-armour-mod"}, mountedTo: suit.id, chassisMod: {battery: {duration: 7200}}})[key]};
  actor.items.set(upgrade.id, upgrade);
  assert.equal(await servicePack(suit, "install", source.id), true);
  const nominal = loaded().expiresAt;
  game.time.worldTime = nominal + 1;
  assert.equal(powerState(suit).active, true);
  assert.equal(await servicePack(suit, "remove"), true);
  const [returned] = calls.created;
  assert.equal(chargeSupply(returned).usable, false);
  assert.equal(chargeSupply(returned, {host: suit}).charge, 10);
  assert.equal(await servicePack(suit, "install", returned.id), true);
  assert.equal(loaded().expiresAt, nominal);
  assert.equal(powerState(suit).expiresAt, nominal + 3600);
  game.time.worldTime = nominal + 3600;
  assert.equal(await servicePack(suit, "remove"), true);
  assert.equal(calls.created.length, 1);
});

test("unloading an old power pack recreates its missing supply and keeps its remaining charges", async () => {
  const {actor, weapon, source, calls, loaded} = fixture();
  actor.items.delete(source.id);
  equipmentData(weapon).pack = {id: "old", sourceId: source.id, charge: 3,
    profile: {name: "Old Pack", code: "mana", capacity: 10, ap: 4, heavy: true, weight: 2}};
  assert.equal(await servicePack(weapon, "remove"), true);
  assert.equal(loaded(), null);
  const [restored] = calls.created;
  assert.equal(restored.name, "Old Pack");
  assert.equal(restored.system.weight, 2);
  assert.equal(chargeSupply(restored).charge, 3);
  assert.equal(chargeSupply(restored).profile.ap, 4);
});

test("switching charges preserves both pools, rejects stale views, and plays the matching sounds", async () => {
  const {weapon, source, calls, loaded} = fixture({quantity: 2});
  const audio = [];
  foundry.audio = {AudioHelper: {async play({src}) { audio.push(src); }}};
  equipmentData(weapon).poweredActions = [{id: "pulse", trigger: "action", action: "pulse", mode: "spend",
    automatic: false, armed: true, pack: "mana", cost: 3, soundCharge: "in.ogg", soundUncharge: "out.ogg", soundUse: "use.ogg"}];
  await servicePack(weapon, "install", source.id);
  await spendPower(weapon, "pulse");
  assert.equal(loaded().charge, 7);
  const id = loaded().id;
  assert.equal(await servicePack(weapon, "replace", source.id, "wrong-pack"), false);
  assert.equal(loaded().id, id);
  assert.equal(await servicePack(weapon, "replace", source.id, id), true);
  assert.notEqual(loaded().id, id);
  assert.equal(loaded().charge, 10);
  assert.equal(calls.created[0].system.charges.charges[0].value, 7);
  assert.equal(source.system.quantity, 0);
  assert.deepEqual(audio, ["in.ogg", "use.ogg", "out.ogg", "in.ogg"]);
});

test("timed energy expires at the world-time boundary and survives unloading without restarting", async () => {
  const {weapon, source, calls, loaded} = fixture({durationHours: 24});
  await servicePack(weapon, "install", source.id);
  const deadline = loaded().expiresAt;
  assert.equal(deadline, 3600 + 24 * 60 * 60);
  game.time.worldTime += 12 * 60 * 60;
  await servicePack(weapon, "remove");
  const [returned] = calls.created;
  await servicePack(weapon, "install", returned.id);
  assert.equal(loaded().expiresAt, deadline);
  game.time.worldTime = deadline - 1;
  assert.equal(powerState(weapon, "formula", "attack").allowed, true);
  const attack = {packId: loaded().id, powerRequired: true};
  game.time.worldTime++;
  assert.equal(chargeExpired(loaded()), true);
  assert.equal(powerState(weapon, "damage", "damage").allowed, false);
  await assert.rejects(commitAttack(weapon, attack, {}), /changed before/);
  assert.equal(linkedDamageAllowed(weapon, "damage", damageRollProfiles(weapon, "damage", {profiles: [loaded().profile]})), false);
  assert.equal(await servicePack(weapon, "recharge"), true);
  assert.equal(loaded().expiresAt, deadline + 24 * 60 * 60);
  assert.equal(powerState(weapon, "damage", "damage").allowed, true);
});

test("a charge plays its wildcard burnout sound once, after its burnout has been saved", async t => {
  const {actor, weapon, source, loaded} = fixture();
  const previous = {ui: globalThis.ui, CONFIG: globalThis.CONFIG};
  t.after(() => Object.assign(globalThis, previous));
  const sounds = [];
  const warnings = [];
  const path = "test-assets/burnout*.ogg";
  globalThis.ui = {notifications: {warn: message => warnings.push(message)}};
  globalThis.CONFIG = {ux: {FilePicker: {async browse(_source, pattern, options) {
    assert.equal(pattern, path);
    assert.equal(options.wildcard, true);
    return {files: ["test-assets/burnout1.ogg"]};
  }}}};
  game.swade = {dice: {WildDie: class {}}};
  foundry.audio = {AudioHelper: {async play({src}, broadcast) {
    assert.equal(loaded().burned, true);
    sounds.push([src, broadcast]);
  }}};
  await servicePack(weapon, "install", source.id);
  equipmentData(weapon).soundBurnout = path;
  const attack = {packId: loaded().id, burnout: true};
  const roll = {terms: [], dice: [{results: [{result: 1}]}]};
  const update = actor.updateEmbeddedDocuments;
  actor.updateEmbeddedDocuments = async () => [];
  await assert.rejects(commitAttack(weapon, attack, roll), /prevented/);
  assert.equal(loaded().burned, false);
  assert.deepEqual(sounds, []);
  actor.updateEmbeddedDocuments = update;
  assert.equal(await commitAttack(weapon, attack, roll), "Mana Accumulator");
  await commitAttack(weapon, attack, roll);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sounds, [["test-assets/burnout1.ogg", true]]);
  assert.equal(warnings.length, 1);
});

test("the Manablade spends on a successful attack once and preserves the final hit’s AP", async () => {
  const {weapon, source, loaded} = fixture({trigger: SUCCESSFUL_ATTACK, charge: 1, expendable: true});
  assert.equal(canUse(weapon, "formula", {event: "attack", notify: false}), false);
  await servicePack(weapon, "install", source.id);
  const power = powerState(weapon, "formula", "attack");
  assert.equal(power.cost, 0);
  assert.equal(power.hitCost, 1);
  const attack = {id: "strike", packId: loaded().id, hitCost: power.hitCost, powerRequired: true,
    profiles: [power.pack.profile], targets: [{uuid: "target", tn: 7}]};
  const miss = {total: 6, terms: []};
  assert.equal(successfulAttack(attack, miss), false);
  await commitAttack(weapon, attack, miss);
  assert.equal(loaded().charge, 1);
  const hit = {total: 7, terms: [], rerollMode: "free"};
  assert.equal(successfulAttack(attack, hit), true);
  await commitAttack(weapon, attack, hit, {hit: true});
  await commitAttack(weapon, {...attack, powerPaidOnHit: false}, hit, {hit: true});
  assert.equal(loaded().charge, 0);
  assert.equal(canUse(weapon, "formula", {event: "attack", notify: false}), false);
  assert.equal(canUse(weapon, "damage", {event: "damage", notify: false}), false);
  assert.equal(linkedDamageAllowed(weapon, "damage", damageRollProfiles(weapon, "damage", {...attack, powerPaidOnHit: false})), false);
  const profiles = damageRollProfiles(weapon, "damage", attack);
  assert.equal(linkedDamageAllowed(weapon, "damage", profiles), true);
  assert.equal(damageOptions(weapon, {}, profiles).ap, 4);
  assert.equal(damageOptions(weapon, {}, profiles).isHeavyWeapon, true);
});

test("suspending automatic charge use preserves the loaded supply and explicitly charged actions", async () => {
  const {weapon, source, loaded} = fixture({trigger: "damage"});
  await servicePack(weapon, "install", source.id);
  const pending = powerState(weapon, "damage", "damage");
  const data = equipmentData(weapon);
  data.automaticDisabled = true;
  assert.equal(powerState(weapon, "damage", "damage").available, false);
  assert.equal(powerState(weapon, "damage", "damage").allowed, false);
  assert.equal(powerState(weapon, "damage", "damage").cost, 0);
  await assert.rejects(spendPower(weapon, "damage", {event: "damage", expected: pending}), /changed before/);
  assert.equal(loaded().charge, 10);
  data.requiresPower = false;
  assert.equal(powerState(weapon, "damage", "damage").allowed, true);
  assert.deepEqual(damageRollProfiles(weapon, "damage", {profiles: [loaded().profile]}), []);
  assert.equal(damageRollProfiles(weapon, "damage", {profiles: [loaded().profile], powerApplied: true})[0].ap, 4);
  await spendPower(weapon, "pulse");
  assert.equal(loaded().charge, 7);
  data.automaticDisabled = false;
  await spendPower(weapon, "damage", {event: "damage"});
  assert.equal(loaded().charge, 6);
});
