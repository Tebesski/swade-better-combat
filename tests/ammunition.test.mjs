import assert from "node:assert/strict";
import test from "node:test";
import {AMMUNITION_TYPE, ammoChoices, ammoState, ammoVariant, canUnloadMagazine, commitAttack, compatibleSupplies, damageOptions, loadedAmmoInfo,
  loadedAmmoRange, loadMagazineShots, magazineShot, magazineShotPlan, reloadAmmo, supplyProfile, unloadAmmo, unloadMagazineShots,
  supplyFits, weaponRangeInput, withInventory} from "../scripts/equipment.mjs";
import {installAttacks, replaceAmmoRangeModifier} from "../scripts/attacks.mjs";
import {applyShotToMagazine, formatMagazineNames, magazineNames} from "../scripts/magazine-profile.mjs";

const equipmentPath = "flags.swade-better-combat.equipment.ammo";
const preferredAmmoPath = "flags.swade-better-combat.equipment.preferredAmmoVariant";
const shotPath = "flags.swade-better-combat.magazineShot";

function inventory({shots = 8, currentShots = 0, ammo, reloadType, autoReload, ammunition, acceptedAmmoFlags} = {}) {
  globalThis.foundry = {utils: {getProperty: (object, key) => key.split(".").reduce((part, name) => part?.[name], object),
    deepClone: structuredClone, isPlainObject: value => value?.constructor === Object}, data: {operators: {ForcedDeletion: {create: () => undefined},
    ForcedReplacement: {create: value => value}}}};
  const actor = {isOwner: true, items: new Map(), writes: 0};
  actor.items.filter = predicate => [...actor.items.values()].filter(predicate);
  actor.items.find = predicate => [...actor.items.values()].find(predicate);
  const equipment = {ammo, autoReload, ammunition, acceptedAmmoFlags};
  const weapon = {id: "weapon", name: "Test weapon", type: "weapon", actor, isOwner: true,
    system: {isRanged: true, shots, currentShots, ap: 0, reloadType},
    getFlag: () => equipment, get _source() { return {system: this.system,
      flags: {"swade-better-combat": {equipment}}}; }};
  actor.items.set(weapon.id, weapon);
  actor.updateEmbeddedDocuments = async (_type, updates) => {
    actor.writes++;
    for (const update of updates) {
      const item = actor.items.get(update._id);
      if ("system.quantity" in update) item.system.quantity = update["system.quantity"];
      if ("system.charges.charges" in update) item.system.charges.charges = structuredClone(update["system.charges.charges"]);
      if ("system.currentShots" in update) item.system.currentShots = update["system.currentShots"];
      if (equipmentPath in update) equipment.ammo = structuredClone(update[equipmentPath]);
      if (preferredAmmoPath in update) equipment.preferredAmmoVariant = update[preferredAmmoPath];
      if (shotPath in update) item._source.flags["swade-better-combat"].magazineShot = structuredClone(update[shotPath]);
    }
    return updates.map(update => actor.items.get(update._id));
  };
  actor.deleteEmbeddedDocuments = async (_type, ids) => ids.forEach(id => actor.items.delete(id));
  let returned = 0;
  actor.createEmbeddedDocuments = async (_type, docs) => docs.map(doc =>
    stock(`returned-${++returned}`, doc.system.quantity, {name: doc.name,
      damage: doc.flags["swade-better-combat"].supply.damage, charges: doc.system.charges?.charges[0].value, capacity: doc.system.charges?.charges[0].max,
      standalone: doc.type === AMMUNITION_TYPE, destroyWhenEmpty: doc.system.destroyWhenEmpty,
      supplyFlags: doc.flags["swade-better-combat"]}));
  function stock(id, quantity, {name = "Standard", damage = "+1", charges, capacity = 8, standalone, destroyWhenEmpty,
    range, attackNote, damageNote, supplyFlags, code = "shared", forMagazines, ap, ammoFlags, rollFlags} = {}) {
    const type = standalone ? AMMUNITION_TYPE : charges === undefined ? "gear" : "consumable";
    const system = {quantity, destroyWhenEmpty, subtype: charges === undefined ? "loose" : "magazine",
      ...(charges === undefined ? {} : {charges: {
      hasCharges: true, charges: [{value: charges, max: capacity}]
    }})};
    const flags = {"swade-better-combat": supplyFlags ?? {supply: {kind: "ammo", code, damage, range, attackNote, damageNote, forMagazines, ap,
      ammoFlags, flags: rollFlags}}};
    const item = {id, name, type, system, isOwner: true, actor, getFlag: (namespace, key) => flags[namespace]?.[key],
      _source: {system, flags}, toObject: () => structuredClone({name, type, system, flags})};
    actor.items.set(id, item);
    return item;
  }
  return {weapon, actor, stock};
}

test("ammunition flags and explicit links both accept stock for reload", async () => {
  const {stock, weapon} = inventory({acceptedAmmoFlags: '*ARROW*, bolt, ".338 Magazine, 5 rounds"', ammunition: [{code: "linked"}]});
  const named = stock("named", 2, {name: "Broadhead Arrow", standalone: true});
  const custom = stock("custom", 3, {name: "Silver shaft", ammoFlags: ["arrow"]});
  const roll = stock("roll", 1, {name: "Silver pin", rollFlags: ["Bolt"]});
  const linked = stock("linked", 1, {code: "linked"});
  const magazine = stock("magazine", 1, {name: ".338 Magazine, 5 rounds", charges: 5, standalone: true});
  const unmatched = stock("unmatched", 1, {name: "Bolt case"});
  const punctuation = stock("punctuation", 1, {name: "X338 Magazine, 5 rounds"});
  assert.deepEqual(compatibleSupplies(weapon, "ammo"), [named, custom, roll, linked, magazine]);
  assert.equal(supplyFits(weapon, punctuation), false);
  assert.equal(await reloadAmmo(weapon, unmatched.id), false);
  assert.equal(await reloadAmmo(weapon, custom.id, 2), true);
  assert.equal(ammoState(weapon).rounds, 2);
});

test("a flags-only weapon still enforces Shot-to-magazine and supply-kind rules", () => {
  const {stock, weapon} = inventory({acceptedAmmoFlags: ["*"], reloadType: "magazine"});
  const shot = stock("shot", 1, {name: "Shot", standalone: true, forMagazines: ["Magazine"]});
  const magazine = stock("magazine", 1, {name: "Magazine", charges: 5, standalone: true});
  const pack = stock("pack", 1, {name: "Pack", supplyFlags: {supply: {kind: "pack", code: "pack"}}});
  assert.deepEqual(compatibleSupplies(weapon, "ammo"), [magazine]);
  assert.equal(supplyFits(weapon, shot), false);
  assert.equal(supplyFits(weapon, pack, "pack"), true);
});

test("the generated name flag is hyphenated and follows ammunition renames", () => {
  const {stock, weapon} = inventory({acceptedAmmoFlags: ["sleeping-arrow"]});
  const arrow = stock("arrow", 1, {name: "Sleeping Arrow", standalone: true});
  assert.equal(supplyFits(weapon, arrow), true);
  arrow.name = "Tranquilizer Arrow";
  assert.equal(supplyFits(weapon, arrow), false);
});

test("ammunition wildcards preserve literal punctuation and require ordered, non-overlapping parts", () => {
  const {stock, weapon} = inventory({acceptedAmmoFlags: ["bolt*.+*tracer", "ab*b"]});
  const valid = stock("valid", 1, {ammoFlags: ["bolt steel .+ heavy tracer"]});
  const wrongOrder = stock("order", 1, {ammoFlags: ["bolt tracer .+"]});
  const overlap = stock("overlap", 1, {ammoFlags: ["ab"]});
  assert.deepEqual(compatibleSupplies(weapon, "ammo"), [valid]);
  assert.equal(supplyFits(weapon, wrongOrder), false);
  assert.equal(supplyFits(weapon, overlap), false);
});

test("Shot compatibility is exact and the entire stack must fit", () => {
  const {stock} = inventory();
  const magazine = stock("a", 1, {name: "Rifle Magazine", charges: 0, standalone: true});
  const lowerCase = stock("b", 2, {standalone: true, forMagazines: ["rifle magazine"]});
  const unconfigured = stock("c", 2, {standalone: true});
  const oversized = stock("d", 9, {standalone: true, forMagazines: ["*"]});
  assert.match(magazineShotPlan(magazine, lowerCase).error, /not compatible/);
  assert.match(magazineShotPlan(magazine, unconfigured).error, /not compatible/);
  assert.match(magazineShotPlan(magazine, oversized).error, /room for 8/);
  assert.deepEqual(magazineNames(formatMagazineNames(["Rifle Magazine, 8 rounds", "M4 Magazine (30)"])),
    ["Rifle Magazine, 8 rounds", "M4 Magazine (30)"]);
});

test("reserve compatibility determines the loaded feed at most once per scan", () => {
  const {stock, weapon} = inventory();
  const rounds = Array.from({length: 50}, (_, index) =>
    stock(String(index), 1, {standalone: true, forMagazines: ["*"]}));
  const magazine = stock("magazine", 1, {charges: 8, standalone: true});
  let stateReads = 0, loadedMagazine = true;
  weapon.getFlag = (_scope, key) => key === "equipment" ? {
    get ammo() {
      stateReads++;
      return {batches: loadedMagazine ? [{rounds: 8, magazine: true}] : []};
    }
  } : undefined;
  assert.deepEqual(compatibleSupplies(weapon, "ammo"), [magazine]);
  assert.equal(stateReads, 1);
  loadedMagazine = false;
  assert.deepEqual(compatibleSupplies(weapon, "ammo"), [...rounds, magazine]);
  assert.equal(stateReads, 2);
});

test("an explicit zero or false overrides the magazine while unconfigured damage bands inherit", () => {
  const profile = {ap: 2, heavy: true, damageOverride: "2d6", damage: "+1"};
  const shot = {name: "Rubber", variant: "rubber", overrides: {ap: 0, heavy: false, damageOverride: {short: "1d6"}}};
  const loaded = applyShotToMagazine(profile, shot);
  assert.deepEqual(loaded.damageOverride, {short: "1d6", medium: "2d6", long: "2d6", extreme: "2d6"});
  assert.deepEqual([loaded.ap, loaded.heavy, loaded.damage], [0, false, "+1"]);
});

test("a Shot overrides only its configured fields and survives firing, ejection and unloading", async () => {
  const {actor, stock, weapon} = inventory({reloadType: "magazine"});
  const magazine = stock("mag", 1, {name: "Rifle Magazine", charges: 0, standalone: true,
    damage: "+1", ap: 2, range: "10/20/40", attackNote: "Magazine note"});
  const tracer = stock("tracer", 4, {name: "Tracer", damage: "+3", standalone: true, forMagazines: ["Rifle Magazine"]});
  assert.equal(await reloadAmmo(weapon, tracer.id), false);
  assert.equal(await loadMagazineShots(magazine, tracer, magazineShotPlan(magazine, tracer)), true);
  assert.equal(actor.items.has(tracer.id), false);
  assert.equal(magazineShot(magazine).name, "Tracer");
  assert.equal(loadedAmmoInfo(weapon).shotName, undefined);
  assert.equal(await reloadAmmo(weapon, magazine.id), true);
  assert.equal(canUnloadMagazine(magazine), false);
  const {profile} = ammoState(weapon);
  assert.equal(profile.name, "Rifle Magazine");
  assert.deepEqual([profile.shotName, profile.damage, profile.ap, profile.range, profile.attackNote],
    ["Tracer", "+3", 2, "10/20/40", "Magazine note"]);
  assert.equal(loadedAmmoInfo(weapon).shotName, "Tracer");
  await commitAttack(weapon, {rounds: 1, ammoVariant: ammoVariant(profile)}, {});
  assert.equal(await unloadAmmo(weapon), true);
  const ejected = actor.items.get("returned-1");
  assert.equal(ejected.system.charges.charges[0].value, 3);
  assert.equal(await unloadMagazineShots(ejected), true);
  assert.equal(magazineShot(ejected), null);
  assert.equal(ejected.system.charges.charges[0].value, 0);
  assert.equal(actor.items.get("returned-2").name, "Tracer");
  assert.equal(actor.items.get("returned-2").system.quantity, 3);
});

test("swapping returns old standard rounds, splits magazine stacks and rejects a stale plan", async () => {
  const {actor, stock} = inventory();
  const magazine = stock("mag", 2, {name: "Rifle Magazine", charges: 4, standalone: true});
  const rubber = stock("rubber", 5, {name: "Rubber", standalone: true, forMagazines: ["*"], ap: 0});
  const plan = magazineShotPlan(magazine, rubber);
  assert.equal(plan.swap, true);
  rubber.system.quantity = 3;
  assert.equal(await loadMagazineShots(magazine, rubber, plan), false);
  assert.equal(await loadMagazineShots(magazine, rubber, magazineShotPlan(magazine, rubber)), true);
  assert.equal(magazine.system.quantity, 1);
  assert.equal(magazine.system.charges.charges[0].value, 4);
  assert.equal(magazineShot(magazine), null);
  assert.equal(actor.items.get("returned-1").name, "Rifle Magazine · Standard rounds");
  assert.equal(actor.items.get("returned-1").system.quantity, 4);
  const swapped = actor.items.get("returned-2");
  assert.equal(swapped.system.charges.charges[0].value, 3);
  assert.equal(magazineShot(swapped).name, "Rubber");
  assert.equal(magazineShot(swapped).overrides.ap, 0);
});

test("two queued unloads cannot drain two copies from the same selected magazine stack", async () => {
  const {actor, stock} = inventory();
  const magazine = stock("stack", 2, {name: "Rifle Magazine", charges: 4, standalone: true});
  const results = await Promise.all([unloadMagazineShots(magazine), unloadMagazineShots(magazine)]);
  assert.deepEqual(results, [true, false]);
  assert.equal(magazine.system.quantity, 1);
  assert.equal(magazine.system.charges.charges[0].value, 4);
  assert.equal(actor.items.get("returned-1").system.quantity, 4);
  assert.equal(actor.items.get("returned-2").system.charges.charges[0].value, 0);
});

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

test("compatible empty magazines can be loaded and ejected with zero rounds", async () => {
  const {weapon, actor, stock} = inventory({reloadType: "magazine"});
  const empty = stock("empty", 1, {charges: 0, standalone: true, destroyWhenEmpty: true});
  const oversized = stock("oversized", 1, {charges: 0, capacity: 9, standalone: true});
  assert.deepEqual(ammoChoices(weapon).map(choice => choice.key), [empty.id]);
  assert.equal(await reloadAmmo(weapon, oversized.id, 0, {exact: true}), false);
  assert.equal(await reloadAmmo(weapon, empty.id, 0, {exact: true}), true);
  assert.equal(actor.items.has(empty.id), false);
  assert.deepEqual([ammoState(weapon).magazine, weapon.system.currentShots], [true, 0]);
  assert.equal(await unloadAmmo(weapon), true);
  const returned = actor.items.get("returned-1");
  assert.deepEqual(returned.system.charges.charges[0], {value: 0, max: 8});
  assert.equal(returned.system.destroyWhenEmpty, true);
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
  const {weapon, actor, stock} = inventory({shots: 12});
  const standard = stock("standard", 1, {charges: 3});
  const extended = stock("extended", 1, {charges: 3, capacity: 12});
  const alternative = stock("alternative", 1, {name: "Tracer", charges: 3});
  await reloadAmmo(weapon, standard.id);
  const state = ammoState(weapon);
  const loaded = {rounds: state.rounds, variant: ammoVariant(state.profile), magazine: true, sourceId: standard.id, capacity: 8};
  assert.equal(await reloadAmmo(weapon, extended.id), true);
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

test("loading loose ammunition prepares only reserve profiles that can match the selected stack", async () => {
  const previous = globalThis.game;
  const {weapon, stock} = inventory();
  const selected = stock("selected", 1);
  const reserve = stock("same-name", 2);
  for (const source of [selected, reserve]) source.effects = new Set([{}]);
  for (let index = 0; index < 100; index++) stock(`other-${index}`, 20, {name: `Other ammo ${index}`}).effects = new Set([{}]);
  let inspected = 0;
  globalThis.game = {modules: new Map([["swade-better-effects", {api: {snapshotItemApplications: () => { inspected++; return []; }}}]])};
  try {
    ammoChoices(weapon);
    assert.equal(inspected, 102);
    inspected = 0;
    assert.equal(await reloadAmmo(weapon, selected.id), true);
    assert.equal(weapon.system.currentShots, 3);
    assert.equal(inspected, 2);
  } finally {
    globalThis.game = previous;
  }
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
  assert.equal(await reloadAmmo(weapon, extended.id, 29, {exact: true}), false);
  assert.equal(ammoChoices(weapon, {includeBlocked: true}).find(choice => choice.key === extended.id).exceedsLimit, true);
  weapon.system.shots = 60;
  assert.equal(await reloadAmmo(weapon, extended.id, 29, {exact: true}), true);
  assert.equal(loadedAmmoInfo(weapon).capacity, 60);
  await commitAttack(weapon, {rounds: 1, ammoVariant: ammoVariant(ammoState(weapon).profile)}, {});
  assert.equal(await unloadAmmo(weapon), true);
  assert.deepEqual(standard.system.charges.charges[0], {value: 3, max: 30});
  assert.deepEqual(actor.items.get("returned-1").system.charges.charges[0], {value: 28, max: 60});
  assert.equal(loadedAmmoInfo(weapon).capacity, 60);
});

test("dropping ammunition loads only the dropped stack and replaces an existing load after confirmation", async () => {
  const {weapon, actor, stock} = inventory();
  const first = stock("first", 2);
  const reserve = stock("reserve", 8);
  const tracer = stock("tracer", 1, {name: "Tracer", charges: 5});
  actor.uuid = "Actor.drop";
  for (const source of [first, reserve, tracer]) source.actor = actor;
  const previousUi = globalThis.ui;
  let confirmed = false, title;
  globalThis.foundry.applications = {api: {ApplicationV2: class {}, HandlebarsApplicationMixin: Base => Base,
    DialogV2: {confirm: async config => {
      title = config.window.title;
      return confirmed;
    }}}};
  globalThis.foundry.utils.escapeHTML = value => value;
  globalThis.ui = {notifications: {warn: assert.fail}};
  try {
    const {isAmmunitionDrop, promptAmmunitionDrop} = await import("../scripts/ammunition-manager.mjs");
    assert.equal(isAmmunitionDrop(weapon, first), true);
    await promptAmmunitionDrop(weapon, first);
    assert.equal(title, "Load ammunition");
    assert.equal(actor.writes, 0);
    confirmed = true;
    await promptAmmunitionDrop(weapon, first);
    assert.equal(weapon.system.currentShots, 2);
    assert.equal(reserve.system.quantity, 8);
    await promptAmmunitionDrop(weapon, tracer);
    assert.equal(title, "Replace ammunition");
    assert.equal(loadedAmmoInfo(weapon).name, "Tracer");
    assert.equal(weapon.system.currentShots, 5);
    assert.equal(reserve.system.quantity, 10);
  } finally {
    globalThis.ui = previousUi;
  }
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

test("an unpowered reroll does not wait behind an unrelated inventory operation", async () => {
  const {weapon, actor} = inventory();
  const blocked = Promise.withResolvers();
  const pending = withInventory(actor, () => blocked.promise);
  let finished = false;
  const reroll = commitAttack(weapon, {rounds: 1}, {rerollMode: "free"}).then(() => { finished = true; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, true);
    assert.equal(actor.writes, 0);
  } finally {
    blocked.resolve();
    await Promise.all([pending, reroll]);
  }
});

test("Auto-reload immediately loads the default arrow after each shot while Running", async () => {
  const {weapon, actor, stock} = inventory({shots: 0, autoReload: true});
  weapon.system.range = "12/24/48";
  weapon.system.actions = {trait: "Shooting"};
  actor.statuses = new Set(["running"]);
  actor.rollAttribute = () => assert.fail("Auto-reload should not request an Agility roll");
  const standard = stock("standard", 2, {name: "Arrow"});
  const tipped = stock("tipped", 2, {name: "Tipped Arrow", range: "6/12/24"});
  const hooks = new Map();
  const reloadActions = [];
  class TraitRoll {
    terms = [{}];
    modifiers = [];
    toMessage(data) { return data; }
  }
  class Actor {
    async rollSkill(_id, options, skill) {
      const roll = new TraitRoll();
      hooks.get("swadePreRollSkill")(this, skill, roll, [], options);
      return roll.toMessage();
    }
  }
  globalThis.Hooks = {on: (name, handler) => hooks.set(name, handler),
    callAll: (name, _actor, detail) => { if (name === "swadeBetterCombatActionTaken") reloadActions.push(detail.action); }};
  globalThis.game = {user: {targets: new Set()}, i18n: {localize: key => key},
    swade: {itemChatCardHelper: {}}, modules: new Map()};
  Object.assign(foundry.utils, {randomID: () => "shot", mergeObject: (base, update) => ({...base, ...update})});
  globalThis.CONFIG = {Actor: {documentClass: Actor}, Item: {documentClass: class {}},
    Dice: {TraitRoll, DamageRoll: class {}}, ChatMessage: {dataModels: {itemCard: class {}}},
    SWADE: {CONST: {EQUIP_STATE: {TWO_HANDS: 6}}}};
  installAttacks(() => assert.fail("Compatible arrows are available"));

  const shoot = () => Actor.prototype.rollSkill.call(actor, "shooting", {item: weapon}, {system: {swid: "shooting"}});
  weapon.getFlag().defaultAmmoVariant = ammoVariant(supplyProfile(tipped));
  assert.equal(await reloadAmmo(weapon, standard.id, 1), true);
  const before = actor.writes;
  const first = (await shoot()).flags["swade-better-combat"].attack;
  assert.equal(actor.writes - before, 1, "one batch spends the shot and loads the default arrow");
  assert.equal(first.profiles[0].name, "Arrow");
  assert.equal(weapon.system.currentShots, 1);
  assert.equal(ammoState(weapon).profile.name, "Tipped Arrow");
  assert.equal(tipped.system.quantity, 1);
  assert.equal(weaponRangeInput(weapon), "6/12/24");
  await commitAttack(weapon, first, {rerollMode: "free"});
  assert.equal(tipped.system.quantity, 1);
  const second = (await shoot()).flags["swade-better-combat"].attack;
  assert.equal(second.profiles[0].name, "Tipped Arrow");
  assert.equal(weapon.system.currentShots, 1);
  assert.equal(ammoState(weapon).profile.name, "Tipped Arrow");
  assert.equal(actor.items.has(tipped.id), false);
  assert.equal(standard.system.quantity, 1);
  assert.equal((await shoot()).flags["swade-better-combat"].attack.profiles[0].name, "Tipped Arrow");
  assert.equal(ammoState(weapon).profile.name, "Arrow");
  assert.equal(actor.items.has(standard.id), false);
  assert.equal((await shoot()).flags["swade-better-combat"].attack.profiles[0].name, "Arrow");
  assert.equal(weapon.system.currentShots, 0);
  assert.deepEqual(reloadActions, ["Reload"]);
});

test("Auto-reload spends a shot once if reserve is vetoed and the combined write rolls back", async t => {
  const {weapon, actor, stock} = inventory({shots: 1, autoReload: true});
  const reserve = stock("arrows", 3, {name: "Arrow"});
  assert.equal(await reloadAmmo(weapon, reserve.id), true);
  const update = actor.updateEmbeddedDocuments;
  actor.updateEmbeddedDocuments = (type, updates, options) =>
    update(type, updates.filter(entry => entry._id !== reserve.id), options);
  const previous = globalThis.ui;
  const errors = [];
  globalThis.ui = {notifications: {error: message => errors.push(message)}};
  t.after(() => { globalThis.ui = previous; });
  const attack = {rounds: 1, ammoVariant: ammoVariant(ammoState(weapon).profile)};
  await commitAttack(weapon, attack, {});
  assert.equal(weapon.system.currentShots, 0);
  assert.equal(reserve.system.quantity, 2);
  assert.deepEqual(errors, ["Foundry or another module prevented the inventory update."]);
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
