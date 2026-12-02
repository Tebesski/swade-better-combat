import assert from "node:assert/strict";
import test from "node:test";
import {AMMUNITION_TYPE, ammoChoices, ammoState, ammoVariant, commitAttack, damageOptions, loadedAmmoInfo, loadedAmmoRange, reloadAmmo, supplyProfile, unloadAmmo, weaponRangeInput} from "../scripts/equipment.mjs";
import {installAttacks, replaceAmmoRangeModifier} from "../scripts/attacks.mjs";

const equipmentPath = "flags.swade-better-combat.equipment.ammo";

function inventory({shots = 8, currentShots = 0, ammo, reloadType} = {}) {
  globalThis.foundry = {utils: {getProperty: (object, key) => key.split(".").reduce((part, name) => part?.[name], object),
    deepClone: structuredClone, isPlainObject: value => value?.constructor === Object}, data: {operators: {ForcedDeletion: {create: () => undefined},
    ForcedReplacement: {create: value => value}}}};
  const actor = {isOwner: true, items: new Map(), writes: 0};
  actor.items.filter = predicate => [...actor.items.values()].filter(predicate);
  actor.items.find = predicate => [...actor.items.values()].find(predicate);
  const weapon = {id: "weapon", name: "Test weapon", type: "weapon", actor, isOwner: true,
    system: {isRanged: true, shots, currentShots, ap: 0, reloadType},
    getFlag: () => ({ammo}), get _source() { return {system: this.system,
      flags: {"swade-better-combat": {equipment: {ammo}}}}; }};
  actor.items.set(weapon.id, weapon);
  actor.updateEmbeddedDocuments = async (_type, updates) => {
    actor.writes++;
    for (const update of updates) {
      const item = actor.items.get(update._id);
      if ("system.quantity" in update) item.system.quantity = update["system.quantity"];
      if ("system.charges.charges" in update) item.system.charges.charges = structuredClone(update["system.charges.charges"]);
      if ("system.currentShots" in update) item.system.currentShots = update["system.currentShots"];
      if (equipmentPath in update) ammo = structuredClone(update[equipmentPath]);
    }
    return updates.map(update => actor.items.get(update._id));
  };
  actor.deleteEmbeddedDocuments = async (_type, ids) => ids.forEach(id => actor.items.delete(id));
  let returned = 0;
  actor.createEmbeddedDocuments = async (_type, docs) => docs.map(doc =>
    stock(`returned-${++returned}`, doc.system.quantity, {name: doc.name,
      damage: doc.flags["swade-better-combat"].supply.damage, charges: doc.system.charges?.charges[0].value, capacity: doc.system.charges?.charges[0].max,
      standalone: doc.type === AMMUNITION_TYPE, destroyWhenEmpty: doc.system.destroyWhenEmpty}));
  function stock(id, quantity, {name = "Standard", damage = "+1", charges, capacity = 8, standalone, destroyWhenEmpty, range, attackNote, damageNote} = {}) {
    const type = standalone ? AMMUNITION_TYPE : charges === undefined ? "gear" : "consumable";
    const system = {quantity, destroyWhenEmpty, ...(charges === undefined ? {} : {subtype: "magazine", charges: {
      hasCharges: true, charges: [{value: charges, max: capacity}]
    }})};
    const supply = {kind: "ammo", code: "shared", damage, range, attackNote, damageNote};
    const item = {id, name, type, system, getFlag: () => supply,
      _source: {system, flags: {"swade-better-combat": {supply}}},
      toObject: () => structuredClone({name, type, system, flags: {"swade-better-combat": {supply}}})};
    actor.items.set(id, item);
    return item;
  }
  return {weapon, actor, stock};
}

test("same-variant stacks fill together, while a same-code variant switches and keeps source provenance", async () => {
  const {weapon, stock} = inventory();
  const first = stock("a", 2), second = stock("b", 6);
  const tracer = stock("c", 8, {name: "Tracer", damage: "+3"});
  assert.deepEqual(ammoChoices(weapon).map(choice => choice.reserve), [8, 8]);
  assert.equal(await reloadAmmo(weapon, first.id, 5), true);
  assert.deepEqual(ammoState(weapon).batches.map(({sourceId, rounds}) => [sourceId, rounds]), [["a", 2], ["b", 3]]);

  const snapshot = [ammoState(weapon).profile];
  const attack = {rounds: 3, ammoVariant: ammoVariant(snapshot[0])};
  await commitAttack(weapon, attack, {});
  assert.equal(weapon.system.currentShots, 2);
  assert.equal(await reloadAmmo(weapon, tracer.id, 5), true);
  assert.deepEqual([first.system.quantity, second.system.quantity, tracer.system.quantity], [0, 5, 3]);
  assert.deepEqual(damageOptions(weapon, {}, snapshot).additionalMods, [{label: "Standard", value: "+1"}]);
  await assert.rejects(commitAttack(weapon, attack, {}), /ammunition changed/);
  await commitAttack(weapon, attack, {rerollMode: "free"});
  assert.equal(weapon.system.currentShots, 5);
  assert.equal(await unloadAmmo(weapon, {amount: 2}), true);
  assert.deepEqual([weapon.system.currentShots, ammoState(weapon).rounds, tracer.system.quantity], [3, 3, 5]);
});

test("a vetoed weapon update restores the reserve and keeps its item", async () => {
  const {weapon, actor, stock} = inventory();
  const ammo = stock("standard", 4);
  const update = actor.updateEmbeddedDocuments;
  actor.updateEmbeddedDocuments = (type, updates) => update(type, updates.filter(edit => edit._id !== weapon.id));
  await assert.rejects(reloadAmmo(weapon, ammo.id), /prevented the inventory update/);
  assert.deepEqual([weapon.system.currentShots, ammo.system.quantity], [0, 4]);
  assert.equal(actor.items.has(ammo.id), true);
});

test("a vetoed reserve update restores the previously loaded magazine and removes the provisional return", async () => {
  const {weapon, actor, stock} = inventory();
  const standard = stock("standard", 1, {charges: 5});
  const tracer = stock("tracer", 1, {name: "Tracer", charges: 8});
  await reloadAmmo(weapon, standard.id);
  const update = actor.updateEmbeddedDocuments;
  actor.updateEmbeddedDocuments = (type, updates) => update(type, updates.filter(edit => edit._id !== tracer.id));
  await assert.rejects(reloadAmmo(weapon, tracer.id), /prevented the inventory update/);
  assert.equal(ammoState(weapon).profile.name, "Standard");
  assert.deepEqual([weapon.system.currentShots, tracer.system.quantity], [5, 1]);
  assert.equal(actor.items.has("returned-1"), false);
});

test("standalone ammunition retains its range and notes and can return an empty reusable magazine", async () => {
  const {weapon, actor, stock} = inventory();
  weapon.system.range = "3/6/12";
  weapon.system.actions = {additional: {longshot: {range: "6/12/24"}}};
  assert.equal(weaponRangeInput(weapon), "3/6/12");
  assert.equal(weaponRangeInput(weapon, "longshot"), "6/12/24");
  const ammo = stock("magazine", 1, {standalone: true, charges: 1, destroyWhenEmpty: false,
    range: "12/24/48", attackNote: "Muzzle flash", damageNote: "Incendiary hit"});
  assert.equal(await reloadAmmo(weapon, ammo.id), true);
  assert.equal(actor.items.has(ammo.id), false);
  assert.equal(loadedAmmoRange(weapon), "12/24/48");
  assert.equal(weaponRangeInput(weapon, "longshot"), "12/24/48");
  const {profile} = ammoState(weapon);
  assert.equal(profile.attackNote, "Muzzle flash");
  assert.equal(profile.damageNote, "Incendiary hit");
  await commitAttack(weapon, {rounds: 1, ammoVariant: ammoVariant(profile)}, {});
  assert.deepEqual([weapon.system.currentShots, ammoState(weapon).magazine, loadedAmmoRange(weapon)], [0, true, ""]);
  assert.equal(weaponRangeInput(weapon), "3/6/12");
  assert.equal(await unloadAmmo(weapon), true);
  const returned = actor.items.get("returned-1");
  assert.equal(returned.type, AMMUNITION_TYPE);
  assert.equal(returned.system.charges.charges[0].value, 0);
  assert.equal(ammoState(weapon).magazine, false);
});

test("a legacy typed load can be unloaded after its inventory source has gone", async () => {
  const {weapon, actor} = inventory({ammo: {rounds: 3, sourceId: "removed", profile: {
    kind: "ammo", code: "shared", name: "Legacy tracer", damage: "+2"
  }}});
  assert.equal(await unloadAmmo(weapon), true);
  const stock = actor.items.get("returned-1");
  assert.equal(stock.type, AMMUNITION_TYPE);
  assert.equal(stock.system.quantity, 3);
  assert.equal(stock.name, "Legacy tracer");
  assert.equal(supplyProfile(stock).damage, "+2");
  assert.equal(ammoState(weapon).rounds, 0);
});

test("ammo range replaces only the native range penalty", () => {
  const native = {extreme: {value: -8}, long: {value: -4}, medium: {value: -2}};
  const cover = {label: "Cover", value: -2};
  const modifiers = [native.extreme, cover];
  const source = {getCenterPoint: () => ({x: 0, y: 0})};
  const target = {getCenterPoint: () => ({x: 0, y: 0}), parent: {grid: {measurePath: () => ({distance: 15})}}};
  replaceAmmoRangeModifier(source, target, "12/24/48", modifiers, native);
  assert.deepEqual(modifiers, [cover, native.medium]);
  replaceAmmoRangeModifier(source, target, "24/48/96", modifiers, native);
  assert.deepEqual(modifiers, [cover]);
});

test("replacement failures leave the weapon and both stacks untouched", async () => {
  const {weapon, actor, stock} = inventory();
  const standard = stock("a", 8);
  const alternative = stock("b", 2, {name: "Tracer"});
  await reloadAmmo(weapon, standard.id);
  const {rounds, profile} = ammoState(weapon);
  const loaded = {rounds, variant: ammoVariant(profile)};
  assert.equal(await reloadAmmo(weapon, alternative.id, 3, {loaded, exact: true}), false);
  assert.equal(actor.writes, 1);
  assert.deepEqual([actor.writes, weapon.system.currentShots, alternative.system.quantity], [1, 8, 2]);
});

test("a stale dialog cannot eject or replace a different magazine with the same rounds", async () => {
  const {weapon, actor, stock} = inventory();
  const standard = stock("standard", 1, {charges: 3});
  const extended = stock("extended", 1, {charges: 3, capacity: 12});
  const alternative = stock("alternative", 1, {name: "Tracer", charges: 3});
  await reloadAmmo(weapon, standard.id);
  const state = ammoState(weapon);
  const loaded = {rounds: state.rounds, variant: ammoVariant(state.profile), magazine: true, sourceId: standard.id, capacity: 8};
  await reloadAmmo(weapon, extended.id);
  assert.equal(await reloadAmmo(weapon, alternative.id, 3, {loaded, exact: true}), false);
  assert.equal(await unloadAmmo(weapon, {loaded}), false);
  assert.equal(weapon.system.currentShots, 3);
  assert.equal(actor.writes, 2);
});

test("loading a named magazine does not prepare the profiles of unrelated reserve items", async () => {
  const {weapon, stock} = inventory();
  const selected = stock("selected", 1, {charges: 3});
  let inspected = 0;
  globalThis.game = {modules: new Map([["swade-better-effects", {api: {snapshotItemApplications: () => { inspected++; return []; }}}]])};
  for (let index = 0; index < 30; index++) stock(`reserve-${index}`, 1, {charges: 8}).effects = new Set([{}]);
  selected.effects = new Set([{}]);
  assert.equal(await reloadAmmo(weapon, selected.id), true);
  assert.equal(inspected, 1);
});

test("untyped legacy counters stay loaded until explicitly discarded", async () => {
  const {weapon, actor, stock} = inventory({currentShots: 4});
  const standard = stock("a", 10);
  assert.equal(ammoState(weapon).profile, null);
  await assert.rejects(reloadAmmo(weapon, standard.id), /untyped/);
  assert.equal(await unloadAmmo(weapon), false);
  assert.equal(actor.writes, 0);
  assert.equal(await unloadAmmo(weapon, {amount: 1, discardUntyped: true}), true);
  assert.equal(weapon.system.currentShots, 3);
  assert.equal(ammoState(weapon).rounds, 3);
  assert.equal(standard.system.quantity, 10);
});

test("old typed loads keep their counts and can return to another exact stack", async () => {
  const profile = supplyProfile({name: "Standard", system: {}, getFlag: () => ({kind: "ammo", code: "shared", damage: "+1"})});
  const {weapon, stock} = inventory({currentShots: 4, ammo: {rounds: 4, profile, sourceId: "deleted"}});
  const alternative = stock("a", 6, {name: "Tracer", damage: "+3"});
  const replacement = stock("b", 2);
  assert.equal(await unloadAmmo(weapon, {amount: 2}), true);
  assert.deepEqual([alternative.system.quantity, replacement.system.quantity, weapon.system.currentShots], [6, 4, 2]);
  assert.equal(ammoState(weapon).profile.name, "Standard");
});

test("magazines with the same name stay separate and return with exactly the remaining charges", async () => {
  const {weapon, actor, stock} = inventory();
  const standard = stock("a", 1, {charges: 6});
  const spare = stock("b", 1, {charges: 2});
  const tracer = stock("c", 1, {name: "Tracer", damage: "+3", charges: 5});
  assert.deepEqual(ammoChoices(weapon).map(({key, rounds}) => [key, rounds]), [["a", 6], ["b", 2], ["c", 5]]);
  assert.equal(await reloadAmmo(weapon, standard.id), true);
  assert.equal(actor.items.has(standard.id), false);
  assert.equal(weapon.system.currentShots, 6);
  await commitAttack(weapon, {rounds: 1, ammoVariant: ammoVariant(ammoState(weapon).profile)}, {});
  assert.equal(weapon.system.currentShots, 5);
  assert.equal(tracer.system.charges.charges[0].value, 5);
  assert.equal(spare.system.charges.charges[0].value, 2);
  await reloadAmmo(weapon, tracer.id);
  assert.equal(actor.items.has(tracer.id), false);
  assert.equal(spare.system.charges.charges[0].value, 7);
  assert.equal(await unloadAmmo(weapon), true);
  assert.equal(actor.items.get("returned-1").system.charges.charges[0].value, 5);
  assert.equal(weapon.system.currentShots, 0);
});

test("a compatible magazine over the weapon's limit can be listed but cannot be loaded", async () => {
  const {weapon, actor, stock} = inventory({shots: 30, reloadType: "magazine"});
  const standard = stock("standard", 1, {charges: 3, capacity: 30});
  const extended = stock("extended", 1, {charges: 60, capacity: 60});
  assert.deepEqual(ammoChoices(weapon).map(({key}) => key), [standard.id]);
  assert.deepEqual(ammoChoices(weapon, {includeBlocked: true}).map(({key, rounds, capacity, exceedsLimit}) =>
    [key, rounds, capacity, !!exceedsLimit]), [[standard.id, 3, 30, false], [extended.id, 60, 60, true]]);
  assert.equal(await reloadAmmo(weapon, extended.id, 60, {exact: true}), false);
  assert.equal(extended.system.charges.charges[0].value, 60);
  assert.equal(weapon.system.currentShots, 0);
  extended.system.charges.charges[0].value = 29;
  assert.equal(await reloadAmmo(weapon, extended.id, 29, {exact: true}), true);
  assert.equal(loadedAmmoInfo(weapon).capacity, 30);
  await commitAttack(weapon, {rounds: 1, ammoVariant: ammoVariant(ammoState(weapon).profile)}, {});
  assert.equal(await unloadAmmo(weapon), true);
  assert.deepEqual(standard.system.charges.charges[0], {value: 3, max: 30});
  assert.deepEqual(actor.items.get("returned-1").system.charges.charges[0], {value: 28, max: 60});
  assert.equal(loadedAmmoInfo(weapon).capacity, 30);
});

test("legacy magazine unload fills all available matching charges before creating a partial magazine", async () => {
  const profile = {kind: "ammo", code: "shared", name: "Standard", damage: "+1"};
  for (const [before, expected] of [[[5], [8]], [[8], [8, 3]], [[7, 7], [8, 8, 1]], [[], [3]]]) {
    const {weapon, actor, stock} = inventory({currentShots: 3, reloadType: "magazine",
      ammo: {rounds: 3, profile, sourceId: "missing"}});
    before.forEach((charges, index) => stock(`reserve-${index}`, 1, {charges}));
    const tracer = stock("tracer", 1, {name: "Tracer", damage: "+3", charges: 5});
    assert.equal(await unloadAmmo(weapon), true);
    assert.deepEqual(actor.items.filter(item => item.name === "Standard").map(item => item.system.charges.charges[0].value), expected);
    assert.equal(tracer.system.charges.charges[0].value, 5);
    assert.equal(weapon.system.currentShots, 0);
  }
});

test("topping up one magazine in a stack does not refill the other copies", async () => {
  const profile = {kind: "ammo", code: "shared", name: "Standard", damage: "+1"};
  const {weapon, actor, stock} = inventory({currentShots: 3, reloadType: "magazine", ammo: {rounds: 3, profile}});
  const reserve = stock("a", 2, {charges: 5});
  assert.equal(await unloadAmmo(weapon), true);
  assert.equal(reserve.system.quantity, 1);
  assert.equal(reserve.system.charges.charges[0].value, 5);
  assert.equal(actor.items.get("returned-1").system.charges.charges[0].value, 8);
});

test("an attack cannot publish after Foundry vetoes its resource update", async () => {
  const {weapon, actor} = inventory({currentShots: 2});
  actor.updateEmbeddedDocuments = async () => [];
  await assert.rejects(commitAttack(weapon, {rounds: 1, ammoCode: null}, {}), /prevented the attack from spending/);
  assert.equal(weapon.system.currentShots, 2);
});

test("ordinary attacks use Attack SFX, while bursts and rerolls keep their own sound behavior", async () => {
  const {weapon, actor} = inventory({currentShots: 4});
  const moduleId = "swade-better-combat";
  const sounds = {attack: "shot.ogg", rof: {burst: "burst.ogg"}};
  const itemFlag = weapon.getFlag;
  weapon.getFlag = (scope, key) => key === "weaponSounds" ? sounds : itemFlag(scope, key);
  weapon.system.actions = {additional: {burst: {type: "trait", resourcesUsed: 3}}};
  const hooks = new Map();
  const played = [];
  class TraitRoll {
    terms = [{}];
    modifiers = [];
    toMessage(data) { return data; }
  }
  globalThis.Hooks = {on: (name, callback) => hooks.set(name, callback)};
  globalThis.CONFIG = {Actor: {documentClass: class {}}, Item: {documentClass: class {}},
    Dice: {TraitRoll, DamageRoll: class {}}, ChatMessage: {dataModels: {itemCard: class {}}}};
  globalThis.foundry = {utils: {randomID: () => "attack", mergeObject: (_data, update) => update},
    audio: {AudioHelper: {async play({src}) { played.push(src); }}}};
  globalThis.game = {user: {targets: new Set()}, i18n: {localize: key => key}, modules: new Map(),
    settings: {settings: new Set([moduleId + ".weaponSoundRules"]), get: () => [{flag: "", attack: "default-shot.ogg"}]},
    swade: {itemChatCardHelper: {}}};
  installAttacks();

  const rollAttack = async (options, {rerollMode, create} = {}) => {
    const roll = new TraitRoll();
    roll.rerollMode = rerollMode;
    hooks.get("swadePreRollSkill")(actor, {system: {swid: "shooting"}}, roll, [], {item: weapon, ...options});
    return roll.toMessage({}, {create});
  };
  await rollAttack({betterCombatRounds: 1}, {create: false});
  await rollAttack({betterCombatRounds: 1});
  await rollAttack({betterCombatRounds: 3, rof: 3, sbsTargetingAction: "burst"});
  await rollAttack({betterCombatRounds: 1}, {rerollMode: "free"});
  await assert.rejects(rollAttack({betterCombatRounds: 1}), /ran out of ammunition/);
  sounds.attack = "";
  await rollAttack({rof: 1});
  await rollAttack({rof: 3, sbsTargetingAction: "burst"});
  assert.deepEqual(played, ["shot.ogg", "burst.ogg", "default-shot.ogg", "burst.ogg"]);
});
