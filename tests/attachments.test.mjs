import assert from "node:assert/strict";
import test from "node:test";
import {ATTACHMENT_TYPE, applyAttachments, attachedItems, attachmentEnabled, attachmentFlags, attachmentLayout, attachmentModifiers, attachmentSlots, canMount, installAttachmentPreparation, mountParent,
  overrideDamageDice, requiresTwoHands} from "../scripts/attachments.mjs";
import {toggleAttachment} from "../scripts/attachment-toggle.mjs";
import {installAttacks, replaceAmmoRangeModifier} from "../scripts/attacks.mjs";
import {armorDefenseFor, installArmorCharges, spendArmorCharges, spendArmorForDamage, waitForHitArmor} from "../scripts/armor-charges.mjs";
import {bonusDamageFormula, chargeTrigger, combatProfile, commitAttack, damageRollProfiles, powerState} from "../scripts/equipment.mjs";
import {BREACHING_ACCUMULATOR, STUN_CHARGE_ACTION, STUN_CHARGE_COST} from "../scripts/stun-charge-rules.mjs";

function inventory() {
  const actor = {items: [], isOwner: true};
  actor.items.get = id => actor.items.find(item => item.id === id);
  const create = (id, type, system, flags = {}) => {
    const item = {id, uuid: `Actor.demo.Item.${id}`, name: id, type, system, _source: {system: {...system}}, actor, isOwner: true,
      flags, getFlag: (_scope, key) => flags[key]};
    actor.items.push(item);
    return item;
  };
  return {actor, create};
}

test("dropping a compatible attachment requires confirmation and uses an open matching slot", async () => {
  const previousFoundry = globalThis.foundry, previousGame = globalThis.game;
  let confirmed = false, updates = [];
  globalThis.foundry = {
    applications: {api: {ApplicationV2: class {}, HandlebarsApplicationMixin: Base => Base,
      DialogV2: {confirm: async () => confirmed}}},
    utils: {escapeHTML: value => value, getProperty: () => undefined, deepClone: structuredClone}
  };
  globalThis.game = {modules: new Map()};
  try {
    const {attachmentWindowUpdate, canDropAttachment, promptInstallAttachment} = await import("../scripts/attachment-manager.mjs");
    assert.equal(attachmentWindowUpdate({system: {currentShots: 3}, flags: {"swade-better-combat": {equipment: {ammo: {batches: []}}}}}), null);
    assert.equal(attachmentWindowUpdate({"flags.swade-better-combat.attachmentCinematic.anchors": []}), "pins");
    assert.equal(attachmentWindowUpdate({flags: {"swade-better-combat": {attachmentCinematic: {alignWeapon: true}}}}), "model");
    assert.equal(attachmentWindowUpdate({flags: {"swade-better-combat": {"-=attachmentSlots": null}}}), "slots");
    const {actor, create} = inventory();
    actor.uuid = "Actor.demo";
    actor.updateEmbeddedDocuments = async (_type, changes) => {
      updates = changes;
      return changes.map(change => actor.items.get(change._id));
    };
    const armor = create("armor", "armor", {}, {attachmentSlots: {lining: 1}});
    const lining = create("lining", ATTACHMENT_TYPE, {quantity: 1}, {attachment: {slot: "lining"}});
    const scope = create("scope", ATTACHMENT_TYPE, {quantity: 1}, {attachment: {slot: "scope"}});
    assert.equal(canDropAttachment(armor, lining), true);
    assert.equal(canDropAttachment(armor, scope), false);
    await promptInstallAttachment(armor, lining);
    assert.deepEqual(updates, []);
    confirmed = true;
    await promptInstallAttachment(armor, lining);
    assert.deepEqual(updates, [{_id: lining.id, "flags.swade-better-combat.mountedTo": armor.id,
      "flags.swade-better-combat.mountSlot": 0}]);
    lining.flags.mountedTo = armor.id;
    const spare = create("spare", ATTACHMENT_TYPE, {quantity: 1}, {attachment: {slot: "lining"}});
    assert.equal(canDropAttachment(armor, spare), false);
  } finally {
    globalThis.foundry = previousFoundry;
    globalThis.game = previousGame;
  }
});

test("actor preparation indexes mounted items once and reads current data on the next preparation", () => {
  const {actor, create} = inventory();
  Object.defineProperty(actor.items, "size", {get() { return this.length; }});
  let reads = 0, projections = [];
  const initial = Array.from({length: 40}, (_, index) => create("host-" + index, "weapon", {}));
  const scope = create("scope", ATTACHMENT_TYPE, {}, {mountedTo: initial[0].id});
  create("pack", "gear", {});
  for (const item of initial) Object.defineProperty(item, "effects", {get() { projections.push(item.id); }});
  for (const item of actor.items) {
    const getFlag = item.getFlag;
    item.getFlag = (scope, key) => { if (key === "mountedTo") reads++; return getFlag(scope, key); };
  }
  class Actor {
    prepareData() { this.attachments = initial.map(attachedItems); }
  }
  Object.setPrototypeOf(actor, Actor.prototype);
  globalThis.CONFIG = {Actor: {documentClass: Actor}};
  const hooks = new Map();
  globalThis.Hooks = {on: (name, callback) => hooks.set(name, callback)};
  installAttachmentPreparation();
  actor.prepareData();
  const count = actor.items.length - 1;
  assert.equal(reads, count);
  assert.deepEqual(projections, [initial[0].id]);
  assert.deepEqual(actor.attachments[0], [scope]);
  for (const host of initial) attachedItems(host);
  assert.equal(reads, count);
  scope.flags.mountedTo = initial[1].id;
  actor.prepareData();
  assert.equal(reads, 2 * count);
  assert.deepEqual(projections, [initial[0].id, initial[1].id, initial[0].id]);
  assert.deepEqual(actor.attachments[0], []);
  assert.deepEqual(actor.attachments[1], [scope]);
  hooks.get("updateItem")(initial[0], {flags: {"swade-better-combat": {equipment: {ammo: {}}}}});
  assert.deepEqual(attachedItems(initial[1]), [scope]);
  assert.equal(reads, 2 * count);
  scope.flags.mountedTo = initial[0].id;
  hooks.get("updateItem")(scope, {"flags.swade-better-combat.mountedTo": initial[0].id});
  assert.deepEqual(attachedItems(initial[0]), [scope]);
  assert.deepEqual(attachedItems(initial[1]), []);
  assert.equal(reads, 3 * count);
});

test("deleting a loaded weapon detaches its surviving attachments", async () => {
  const {actor, create} = inventory();
  const weapon = create("rifle", "weapon", {}, {equipment: {ammo: {rounds: 3}, pack: {charge: 1}}});
  const scope = create("scope", ATTACHMENT_TYPE, {}, {mountedTo: weapon.id});
  const callbacks = new Map();
  globalThis.Hooks = {on: (name, cb) => callbacks.set(name, cb)};
  globalThis.game = {user: {id: "owner"}};
  globalThis.CONFIG = {Actor: {documentClass: class {}}};
  const updates = [];
  actor.updateEmbeddedDocuments = async (_type, entries) => updates.push(...entries);
  installAttachmentPreparation();
  callbacks.get("deleteItem")(weapon, {}, "owner");
  actor.items.splice(actor.items.indexOf(weapon), 1);
  await Promise.resolve();
  assert.deepEqual(updates, [{_id: scope.id, "flags.swade-better-combat.-=mountedTo": null, "flags.swade-better-combat.-=mountSlot": null}]);
});

test("typed attachment slots keep explicit positions and place legacy mounts around them", () => {
  const {create} = inventory();
  const host = create("host", "weapon", {}, {attachmentSlots: {scope: 2, muzzle: 1}});
  const legacy = create("legacy", ATTACHMENT_TYPE, {}, {mountedTo: host.id, attachment: {slot: "scope"}});
  const explicit = create("explicit", ATTACHMENT_TYPE, {}, {mountedTo: host.id, mountSlot: 1, attachment: {slot: "scope"}});
  const spare = create("spare", ATTACHMENT_TYPE, {}, {attachment: {slot: "scope"}});
  const extra = create("extra", ATTACHMENT_TYPE, {}, {mountedTo: host.id, attachment: {slot: "rail"}});
  const view = () => attachmentLayout(host).slots.map(({type, index, item}) => [type, index, item?.id ?? null]);
  assert.deepEqual(view(), [["scope", 0, legacy.id], ["scope", 1, explicit.id], ["muzzle", 0, null]]);
  assert.equal(canMount(host, spare), false);
  assert.equal(canMount(host, spare, explicit), true);
  assert.deepEqual(attachmentLayout(host).overflow.map(({item}) => item.id), [extra.id]);
  delete legacy.flags.mountedTo;
  assert.deepEqual(view(), [["scope", 0, null], ["scope", 1, explicit.id], ["muzzle", 0, null]]);
});

test("attachments respect typed slot capacity and overlay native fields, actions and templates", () => {
  const {create} = inventory();
  const rifle = create("rifle", "weapon", {shots: 6, actions: {trait: "Shooting", additional: {}}, templates: {stream: true}});
  const scope = create("scope", ATTACHMENT_TYPE, {}, {attachment: {slot: "scope", stats: {shots: 10, twoHanded: true},
    actions: [{name: "Sighted shot"}], templates: {cone: true, stream: false}, penalties: {medium: 1}}});
  const second = create("second", ATTACHMENT_TYPE, {}, {attachment: {slot: "scope"}});
  assert.deepEqual(attachmentSlots(rifle), {});
  assert.equal(canMount(rifle, scope), false);
  rifle.flags.attachmentSlots = [{slot: "scope", limit: 1}];
  assert.equal(canMount(rifle, scope), true);
  scope.flags.mountedTo = rifle.id;
  assert.equal(canMount(rifle, second), false);
  assert.equal(canMount(rifle, rifle), false);
  assert.equal(requiresTwoHands(rifle), true);
  applyAttachments(rifle);
  assert.equal(rifle.system.shots, 10);
  assert.equal(rifle.system.actions.additional["bc-scope-0"].name, "Sighted shot");
  assert.equal(rifle.system.templates.cone, true);
  assert.equal(rifle.system.templates.stream, false);
  assert.equal(attachmentModifiers(rifle).penalties.medium, 1);
  rifle.flags.attachmentSlots = [{slot: "scope", limit: 2}];
  assert.equal(canMount(rifle, second), true);
});

test("mounted weapons follow the host’s grip and cannot become attachment hosts", () => {
  globalThis.CONFIG = {SWADE: {CONST: {EQUIP_STATE: {CARRIED: 1, MAIN_HAND: 4, TWO_HANDS: 5}}}};
  const {create} = inventory();
  const host = create("host", "weapon", {equipStatus: 5, actions: {additional: {}}, templates: {}}, {attachmentSlots: {weapon: 1}});
  const mounted = create("mounted", "weapon", {equipStatus: 1, actions: {additional: {}}, templates: {}});
  const scope = create("scope", ATTACHMENT_TYPE, {});
  assert.equal(canMount(host, mounted), true);
  mounted.flags.mountedTo = host.id;
  assert.equal(mountParent(mounted), host);
  assert.equal(canMount(mounted, scope), false);
  applyAttachments(mounted);
  assert.equal(mounted.system.equipStatus, 5);
  host._source.system.equipStatus = 1;
  applyAttachments(mounted);
  assert.equal(mounted.system.equipStatus, 1);
});

test("armor and shields accept attachments and gain their Better Effects flags while mounted", () => {
  const {create} = inventory();
  const armor = create("armor", "armor", {armor: 2, actions: {additional: {}}}, {attachmentSlots: {lining: 1}});
  const shield = create("shield", "shield", {cover: -1, actions: {additional: {}}}, {attachmentSlots: {rim: 1}});
  const lining = create("lining", ATTACHMENT_TYPE, {}, {attachment: {slot: "lining", flags: ["insulated"], stats: {armor: 3}}});
  const rim = create("rim", ATTACHMENT_TYPE, {}, {attachment: {slot: "rim", flags: ["reinforced"], stats: {cover: -2}}});
  assert.equal(canMount(armor, lining), true);
  assert.equal(canMount(shield, rim), true);
  lining.flags.mountedTo = armor.id;
  rim.flags.mountedTo = shield.id;
  assert.equal(mountParent(rim), shield);
  applyAttachments(armor);
  applyAttachments(shield);
  assert.equal(armor.system.armor, 3);
  assert.equal(shield.system.cover, -2);
  assert.deepEqual(attachmentFlags(armor), ["insulated"]);
  assert.deepEqual(attachmentFlags(shield), ["reinforced"]);
  delete rim.flags.mountedTo;
  assert.deepEqual(attachmentFlags(shield), []);
});

test("the toggle remains available while the attachment's contributions are off and plays the matching sound", async () => {
  const {create} = inventory();
  const weapon = create("host", "weapon", {});
  const other = create("other", "weapon", {});
  const attachment = create("scope", ATTACHMENT_TYPE, {}, {mountedTo: weapon.id, attachment: {slot: "scope", flags: ["lit"],
    stats: {ap: 3, twoHanded: true}, actions: [{name: "Sighted shot"}], penalties: {short: 1}, templates: {cone: true},
    toggleSounds: {off: "assets/sfx/test-attachment-off*.ogg", on: "assets/sfx/test-attachment-on.ogg"}}});
  attachment.setFlag = async (_scope, key, value) => { attachment.flags[key] = value; };
  const browsed = [], played = [];
  globalThis.CONFIG = {ux: {FilePicker: {async browse(_source, path, options) {
    browsed.push([path, options.wildcard]);
    return {files: ["assets/sfx/test-attachment-off1.ogg"]};
  }}}};
  globalThis.foundry = {audio: {AudioHelper: {async play({src}, broadcast) { played.push([src, broadcast]); }}}};
  const key = "bc-toggle-scope";
  assert.equal(attachmentModifiers(weapon).actions[key], undefined);
  attachment.flags.attachment.toggleable = true;
  assert.equal(attachmentModifiers(weapon).actions[key].name, "Toggle: scope");
  await toggleAttachment(other, key);
  assert.equal(attachmentEnabled(attachment), true);
  await toggleAttachment(weapon, key);
  assert.equal(attachmentEnabled(attachment), false);
  assert.deepEqual(attachedItems(weapon), [attachment]);
  assert.deepEqual(attachmentFlags(weapon), []);
  const off = attachmentModifiers(weapon);
  assert.deepEqual(Object.keys(off.actions), [key]);
  assert.deepEqual([off.stats, off.penalties, off.templates], [{}, {}, {}]);
  await toggleAttachment(weapon, key);
  const on = attachmentModifiers(weapon);
  assert.equal(on.stats.ap, 3);
  assert.equal(on.actions["bc-scope-0"].name, "Sighted shot");
  assert.deepEqual(attachmentFlags(weapon), ["lit"]);
  assert.deepEqual(browsed, [["assets/sfx/test-attachment-off*.ogg", true]]);
  assert.deepEqual(played, [["assets/sfx/test-attachment-off1.ogg", true], ["assets/sfx/test-attachment-on.ogg", true]]);
});

test("weapon attachment dice preserve Strength, acing and the rest of the formula", () => {
  const {create} = inventory();
  const weapon = create("weapon", "weapon", {damage: "@str+1d10x[Hammer]+2", bonusDamageDie: 6, bonusDamageDice: 1,
    actions: {additional: {}}, templates: {}});
  create("head", ATTACHMENT_TYPE, {}, {mountedTo: weapon.id, attachment: {slot: "grip",
    stats: {damageDice: 2, damageDie: 8, bonusDamageDie: 10}}});
  applyAttachments(weapon);
  assert.equal(weapon.system.damage, "@str+2d8x[Hammer]+2");
  assert.equal(bonusDamageFormula(weapon), "+1d10x");
  assert.equal(overrideDamageDice("@str", 2, 8), "@str+2d8");
  assert.equal(overrideDamageDice("d6x+2", null, 10), "d10x+2");
});

test("range penalties affect the selected band and keep cover modifiers", () => {
  const cover = {label: "Cover", value: -2};
  const native = {medium: {label: "Medium", value: -2}, long: {label: "Long", value: -4},
    extreme: {label: "Extreme", value: -8}};
  const source = {getCenterPoint: () => ({x: 0, y: 0})};
  const target = {getCenterPoint: () => ({x: 20, y: 0}), parent: {grid: {
    measurePath: ([, point]) => ({distance: point.x})
  }}};
  const adjustments = {short: 1, medium: 2, long: 3};
  const modifiers = [cover, native.long];
  replaceAmmoRangeModifier(source, target, "12/24/48", modifiers, native, adjustments);
  assert.deepEqual(modifiers, [cover, {label: "Medium", value: 0}]);
  target.getCenterPoint = () => ({x: 48, y: 0});
  modifiers.splice(1);
  replaceAmmoRangeModifier(source, target, "12/24/48", modifiers, native, adjustments);
  assert.deepEqual(modifiers, [cover, {label: "Long", value: -1}]);
});

test("the Sledge spends its damage charge, keeping the d6 raise and ignoring natural 1s on damage dice", async () => {
  const {actor, create} = inventory();
  const profile = {kind: "pack", code: BREACHING_ACCUMULATOR, name: "Accumulator", ap: 2, flags: [], heavy: true, capacity: 1};
  const weapon = create("sledge", "weapon", {bonusDamageDie: 6, ap: 0, actions: {additional: {stunCharge: STUN_CHARGE_ACTION}}},
    {equipment: {powered: true, chargeOnHit: true, pack: {id: "slot", charge: 1, profile}, actions: {stunCharge: STUN_CHARGE_COST}}});
  let writes = 0, cancelled = true;
  weapon.update = async update => {
    weapon.flags.equipment.pack = update["flags.swade-better-combat.equipment.pack"];
    writes++;
    return weapon;
  };
  const handlers = new Map();
  globalThis.Hooks = {on: (name, hook) => handlers.set(name, hook)};
  globalThis.game = {swade: {itemChatCardHelper: {}, dice: {WildDie: class {}}}, user: {targets: new Set()}};
  globalThis.ui = {notifications: {warn: text => assert.fail(text)}};
  globalThis.foundry = {utils: {mergeObject: (base, update) => ({...base, ...update})}};
  class DamageRoll {
    terms = [{options: {}}];
    dice = [{results: [{result: 1}]}];
    async toMessage() {}
  }
  class Item {
    async rollDamage(options) {
      const roll = new DamageRoll();
      handlers.get("swadeRollDamage")(actor, this, roll, [], options);
      if (cancelled) return null;
      await roll.toMessage();
      return options;
    }
  }
  globalThis.CONFIG = {Item: {documentClass: Item}, Actor: {documentClass: class {}},
    Dice: {DamageRoll, TraitRoll: class {}}, ChatMessage: {dataModels: {itemCard: class {}}}};
  installAttacks();
  const attack = {id: "attack", packId: "slot", profiles: [], powerCost: 0};
  assert.equal(chargeTrigger(weapon), "damage");
  assert.deepEqual(combatProfile(weapon), []);
  await commitAttack(weapon, attack, {});
  assert.equal(weapon.flags.equipment.pack.charge, 1);
  const settings = {betterCombatAttack: attack, betterCombatRaise: true};
  assert.equal(await Item.prototype.rollDamage.call(weapon, settings), null);
  assert.equal(writes, 0);
  cancelled = false;
  const charged = await Item.prototype.rollDamage.call(weapon, settings);
  assert.equal(weapon.flags.equipment.pack.charge, 0);
  assert.equal(writes, 1);
  assert.equal(charged.ap, 2);
  assert.equal(charged.isHeavyWeapon, true);
  assert.equal(charged.additionalMods[0].value, "+1d6x");
  assert.equal(charged.betterCombatDamage.stunCharge, true);
  const depleted = await Item.prototype.rollDamage.call(weapon, settings);
  assert.equal(depleted.additionalMods[0].value, "+1d6x");
  assert.equal(depleted.betterCombatDamage.stunCharge, false);
  assert.equal(writes, 1);

  weapon.flags.equipment.pack.charge = 3;
  weapon.flags.equipment.poweredActions = [{id: "boost", trigger: "damage", mode: "spend", cost: 1,
    automatic: true, burnout: true}];
  await Item.prototype.rollDamage.call(weapon, settings);
  assert.equal(weapon.flags.equipment.pack.charge, 2);
  assert.equal(!!weapon.flags.equipment.pack.burned, false);
  assert.equal(writes, 2);
});

test("attack mode spends its configured cost once and leaves the attack's damage bonuses available", async () => {
  const {actor, create} = inventory();
  const profile = {kind: "pack", capacity: 2, raiseDie: 10};
  const weapon = create("weapon", "weapon", {}, {equipment: {powered: true, chargeTrigger: "attack", chargeCost: 2,
    pack: {id: "installed", charge: 2, profile}}});
  actor.updateEmbeddedDocuments = async (_type, [update]) => {
    weapon.flags.equipment.pack = update["flags.swade-better-combat.equipment.pack"];
    return [weapon];
  };
  const attack = {packId: "installed", powerCost: powerState(weapon, "formula", "attack").cost,
    profiles: combatProfile(weapon, false, "attack")};
  await commitAttack(weapon, attack, {});
  await commitAttack(weapon, attack, {rerollMode: "free"});
  assert.equal(weapon.flags.equipment.pack.charge, 0);
  assert.equal(bonusDamageFormula(weapon, damageRollProfiles(weapon, "damage", attack)), "+1d10x");
  assert.equal(bonusDamageFormula(weapon, damageRollProfiles(weapon, "damage")), "+1d6x");
});

test("armor spends on its configured event only, retaining the protection for a hit that empties the pack", async () => {
  const {actor, create} = inventory();
  const saved = {};
  Object.assign(actor, {system: {stats: {toughness: {value: 9, armor: 3}}}, hasHeavyArmor: true,
    getFlag: (_scope, key) => saved[key], setFlag: async (_scope, key, value) => { saved[key] = value; },
    updateEmbeddedDocuments: async (_type, updates) => {
      return updates.map(update => {
        const item = actor.items.get(update._id);
        item.flags.equipment.pack = update["flags.swade-better-combat.equipment.pack"];
        return item;
      });
    }});
  globalThis.game = {user: {isGM: true, id: "gm"}, users: {activeGM: {id: "gm"}}, modules: new Map()};
  function armor(id, trigger, charge, parts, isReadied = true) {
    return Object.assign(create(id, "armor", {locations: parts}, {equipment: {powered: true, chargeTrigger: trigger,
      pack: {id, charge, profile: {kind: "pack", capacity: charge}}}}), {isReadied});
  }
  const hit = armor("hit", "hit", 1, {torso: true});
  const damage = armor("damage", "damage-taken", 2, {torso: true});
  const carried = armor("carried", "hit", 1, {torso: true}, false);
  const helmet = armor("helmet", "hit", 1, {head: true});
  const token = {uuid: "Scene.scene.Token.token", actor};
  const message = {id: "damage", getFlag: (_scope, key) => key === "damage" ? {attackId: "attack"} : undefined};
  const hooks = new Map();
  globalThis.Hooks = {on: (name, hook) => hooks.set(name, hook)};
  globalThis.foundry = {utils: {fromUuidSync: () => token}};
  installArmorCharges();
  const attack = {id: "attack", kind: "melee", targets: [{uuid: token.uuid, tn: 6}]};
  const attackCard = {flags: {"swade-better-combat": {attack}}, getFlag: (_scope, key) => key === "attack" ? attack : undefined,
    significantRoll: {total: 5, terms: []}};
  hooks.get("createChatMessage")(attackCard);
  assert.ok(waitForHitArmor(attackCard));
  assert.equal(waitForHitArmor(attackCard), waitForHitArmor(message));
  await waitForHitArmor(message);
  assert.equal(hit.flags.equipment.pack.charge, 1);
  attackCard.significantRoll.total = 6;
  hooks.get("updateChatMessage")(attackCard, {rolls: []});
  await waitForHitArmor(message);
  attackCard.significantRoll.total = 9;
  hooks.get("updateChatMessage")(attackCard, {rolls: []});
  await waitForHitArmor(message);
  assert.deepEqual([hit, damage, carried, helmet].map(item => item.flags.equipment.pack.charge), [0, 2, 1, 1]);
  actor.system.stats.toughness = {value: 6, armor: 0};
  assert.deepEqual(armorDefenseFor(message, token), {id: "attack", toughness: 9, armor: 3, heavyArmor: true, location: "torso"});
  await spendArmorForDamage(message, token, {wounds: 0, shaken: false});
  assert.equal(damage.flags.equipment.pack.charge, 2);
  await spendArmorForDamage(message, token, {wounds: 0, shaken: true});
  await spendArmorForDamage(message, token, {wounds: 1});
  assert.equal(damage.flags.equipment.pack.charge, 1);
});

test("ordinary targets skip reactive armor and conditional roll lookups", async () => {
  const hooks = new Map();
  const actor = {isOwner: true, items: {documentsByType: {armor: [], shield: []}}};
  const token = {uuid: "Scene.scene.Token.ordinary", actor};
  const attack = {id: "ordinary-attack", kind: "ranged", targets: [{uuid: token.uuid, tn: 4}]};
  globalThis.Hooks = {on: (name, hook) => hooks.set(name, hook)};
  globalThis.game = {user: {id: "gm"}, users: {activeGM: {id: "gm"}}, modules: new Map([["swade-better-effects", {
    api: {getRollContext: () => assert.fail("An ordinary target needs no reactive armor context")}
  }]])};
  globalThis.foundry = {utils: {fromUuidSync: () => token}};
  installArmorCharges();
  hooks.get("createChatMessage")({getFlag: (_scope, key) => key === "attack" ? attack : undefined,
    significantRoll: {total: 8, terms: []}});
  await waitForHitArmor({getFlag: (_scope, key) => key === "damage" ? {attackId: attack.id} : undefined});
  assert.deepEqual(await spendArmorCharges(actor, "damage-taken", "ordinary-damage"), []);
});

test("armor only runs charged effects for accepted updates and saves defense once a charge is spent", async () => {
  const {actor, create} = inventory();
  const saved = {};
  let accepted = [];
  Object.assign(actor, {system: {stats: {toughness: {value: 9, armor: 3}}}, hasHeavyArmor: true,
    getFlag: (_scope, key) => saved[key], setFlag: async (_scope, key, value) => { saved[key] = value; },
    updateEmbeddedDocuments: async (_type, updates) => updates.filter(update => accepted.includes(update._id)).map(update => {
      const item = actor.items.get(update._id);
      item.flags.equipment.pack = update["flags.swade-better-combat.equipment.pack"];
      return item;
    })});
  globalThis.game = {modules: new Map()};
  for (const id of ["one", "two"]) {
    const item = create(id, "armor", {locations: {torso: true}}, {equipment: {powered: true, chargeTrigger: "hit",
      pack: {id, charge: 2, profile: {kind: "pack", capacity: 2}}}});
    item.isReadied = true;
  }
  assert.deepEqual(await spendArmorCharges(actor, "hit", "attack"), []);
  assert.equal(saved.poweredArmorHits, undefined);
  accepted = ["one"];
  const entries = await spendArmorCharges(actor, "hit", "attack");
  assert.deepEqual(entries.map(entry => [entry.item.id, entry.charged]), [["one", true]]);
  assert.deepEqual(actor.items.map(item => item.flags.equipment.pack.charge), [1, 2]);
  assert.equal(saved.poweredArmorHits[0].toughness, 9);
});

test("reactive armor spends charges on a damage die of 1 and plays SFX only on an actual burnout", async t => {
  const {actor, create} = inventory();
  const packPath = "flags.swade-better-combat.equipment.pack";
  const equipment = {powered: true, soundBurnout: "vest-burnout.ogg", pack: {id: "cell", charge: 3, profile: {kind: "pack", capacity: 3}},
    poweredActions: ["hit", "damage-taken"].map(trigger => ({
      id: trigger, trigger, mode: "spend", cost: 1, burnout: true, automatic: true
    }))};
  const armor = create("vest", "armor", {locations: {torso: true}}, {equipment});
  armor.isReadied = true;
  actor.system = {};
  actor.getFlag = () => undefined;
  actor.updateEmbeddedDocuments = async (_type, [update]) => {
    equipment.pack = update[packPath];
    return [armor];
  };
  globalThis.game = {modules: new Map(), swade: {dice: {WildDie: class {}}}};
  const previous = globalThis.foundry;
  t.after(() => { globalThis.foundry = previous; });
  const sounds = [];
  globalThis.foundry = {...previous, audio: {AudioHelper: {async play({src}, broadcast) { sounds.push([src, broadcast]); }}}};
  const roll = {terms: [], dice: [{results: [{result: 1}]}]};

  await spendArmorCharges(actor, "damage-taken", "damage", "torso", roll);
  assert.equal(equipment.pack.charge, 2);
  assert.equal(!!equipment.pack.burned, false);
  assert.deepEqual(sounds, []);

  await spendArmorCharges(actor, "hit", "attack", "torso", roll);
  assert.equal(equipment.pack.charge, 0);
  assert.equal(equipment.pack.burned, true);
  assert.deepEqual(sounds, [["vest-burnout.ogg", true]]);
});

test("Suppressive Fire spends on-hit armor charges only for selected casualties", async () => {
  const keep = id => {
    const {actor, create} = inventory();
    const item = create(id, "armor", {locations: {torso: true}}, {equipment: {powered: true, chargeTrigger: "hit",
      pack: {id, charge: 2, profile: {kind: "pack", capacity: 2}}}});
    item.isReadied = true;
    actor.system = {};
    actor.getFlag = () => undefined;
    actor.updateEmbeddedDocuments = async (_type, [update]) => {
      item.flags.equipment.pack = update["flags.swade-better-combat.equipment.pack"];
      return [item];
    };
    return {uuid: id, actor, item};
  };
  const [first, second, third] = ["first", "second", "third"].map(keep);
  const tokens = new Map([first, second, third].map(token => [token.uuid, token]));
  const hooks = new Map();
  globalThis.Hooks = {on: (name, hook) => hooks.set(name, hook)};
  globalThis.game = {user: {id: "gm"}, users: {activeGM: {id: "gm"}}, modules: new Map()};
  globalThis.foundry = {utils: {fromUuidSync: uuid => tokens.get(uuid)}};
  installArmorCharges();
  const targets = [...tokens.keys()].map(uuid => ({uuid, tn: 4}));
  const suppression = {selected: [first.uuid], results: targets.map(({uuid}) => ({uuid, outcome: "raise"}))};
  const attack = {id: "suppression", kind: "ranged", suppression: true, targets};
  const message = {getFlag: (_scope, key) => ({attack, suppression})[key]};
  const damage = {getFlag: (scope, key) => scope === "swade-better-combat" && key === "damage" ? {attackId: attack.id} : undefined};
  const charges = () => [...tokens.values()].map(token => token.item.flags.equipment.pack.charge);
  hooks.get("createChatMessage")(message);
  await waitForHitArmor(damage);
  assert.deepEqual(charges(), [1, 2, 2]);
  attack.id = "chosen";
  suppression.selected = null;
  hooks.get("createChatMessage")(message);
  await waitForHitArmor(damage);
  assert.deepEqual(charges(), [1, 2, 2]);
  suppression.selected = [second.uuid];
  hooks.get("updateChatMessage")(message, {flags: {"swade-better-combat": {suppression: {selected: suppression.selected}}}});
  await waitForHitArmor(damage);
  assert.deepEqual(charges(), [1, 1, 2]);
});
