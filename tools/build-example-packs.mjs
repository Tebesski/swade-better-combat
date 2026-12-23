import {createHash} from "node:crypto";
import {mkdir} from "node:fs/promises";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {BREACHING_ACCUMULATOR as accumulator, SLEDGE_CHARGED_DAMAGE, SLEDGE_NOTES, STUN_CHARGE_ACTION,
  STUN_CHARGE_COST, STUN_CHARGE_ID} from "../scripts/stun-charge-rules.mjs";
import {SUCCESSFUL_ATTACK} from "../scripts/equipment.mjs";
import {flashlightAttachment} from "../scripts/flashlight.mjs";
import {equipmentMacros} from "../scripts/equipment-macros.mjs";
import {aimAction, aimMacro} from "../scripts/aim-library.mjs";
import {suppressionAction, suppressionMacro} from "../scripts/suppression-library.mjs";
import {sleepingShotMacroId, sleepingShotMacroUuid} from "../scripts/sleeping-shot.mjs";
import {flamingBladeEffect} from "../scripts/flaming-blade.mjs";

const require = createRequire(import.meta.url);
const {ClassicLevel} = require(process.argv[2] ?? "classic-level");
const moduleId = "swade-better-combat";
const hammer = "icons/weapons/hammers/hammer-simple-iron.webp";
const optics = "icons/weapons/ammunition/ammunition-bullet-rifle.webp";
const gun = "icons/weapons/guns/gun-pistol-flintlock.webp";
const burst = "icons/weapons/guns/gun-double-barrel.webp";
const energy = "icons/weapons/guns/gun-heavy-energy-blue.webp";
const bow = "icons/weapons/bows/longbow-recurve.webp";
const crossbow = "icons/weapons/crossbows/crossbow-heavy.webp";
const arrow = "icons/weapons/ammunition/arrows-war-white.webp";
const manaBlade = "icons/weapons/swords/greatsword-blue.webp";
const flambergeIcon = "icons/weapons/swords/greatsword-flamberge.webp";
const manaCell = "icons/commodities/tech/battery-arcane-crystal-cube.webp";
const timedCell = "icons/commodities/tech/battery-fuel-cell-teal.webp";
const battery = "icons/commodities/tech/battery-cell-square.webp";
const idFor = (type, name) => createHash("sha256").update(`${type}:${name}`).digest("hex").slice(0, 16);

function item(name, type, img, system = {}, flags = {}) {
  return {_id: idFor(type, name), name, type, img,
    system: {quantity: 1, ...system}, flags, effects: [], ownership: {default: 0}, folder: null, sort: 0,
    _stats: {systemId: "swade", systemVersion: "6.0.4"}};
}

const action = (name, type = "trait", extra = {}) => ({name, type, override: "", modifier: "", dice: 1,
  resourcesUsed: 1, uuid: null, macroActor: "default", isHeavyWeapon: false, ...extra});

function attachment(name, slot, img, description, data) {
  return item(name, `${moduleId}.attachment`, img, {description: `<p>${description}</p>`},
    {[moduleId]: {attachment: {slot, ...data}}});
}

function weapon(name, img, damage, system = {}, flags = {}) {
  const trait = system.rangeType === 1 ? "Shooting" : "Fighting";
  return item(name, "weapon", img, {damage, rangeType: 0, bonusDamageDie: 6, bonusDamageDice: 1,
    actions: {trait, additional: {}}, ...system}, flags);
}

const arrowCode = "bc-field-arrow";
const boltCode = "bc-crossbow-bolt";
const cartridgeCode = "bc-practice-cartridge";
const manaCode = "bc-manablade-mana-accumulator";
const pulseCode = "bc-pulse-cell";
const ammoFor = (code, name) => ({[moduleId]: {equipment: {ammunition: [{code, name}]}}});
const ammunition = (name, icon, code, quantity) => item(name, `${moduleId}.ammunition`, icon,
  {ammoCode: code, quantity, subtype: "loose", destroyWhenEmpty: true},
  {[moduleId]: {supply: {kind: "ammo", code}}});
const flamberge = weapon("Flamberge", flambergeIcon, "@str+d10x", {
  minStr: "d8", weight: 6, notes: "Two-Handed",
  description: "<p>Use the Flamberge to ignite its blade for five rounds. While ignited, it deals +4 damage and its damage rolls have the fire flag. It has one use and recovers one use per in-game hour. Track the recharge manually.</p>"
}, {[moduleId]: {requiresTwoHands: true, gearToggle: {enabled: true, usable: true,
  uses: {value: 1, max: 1, rechargeAmount: 1, rechargeEvery: 1, rechargeUnit: "hours"},
  behaviors: [{id: "bcFlameBehavior1", type: "effect", uuid: ".ActiveEffect." + flamingBladeEffect._id, recipient: "item"}]}}});
flamberge.effects.push(flamingBladeEffect);
const sleepingShot = ammunition("Sleeping Shot", optics, cartridgeCode, 1);
sleepingShot.system.description = "<p>If damage from this round makes the target Shaken, the target must make a Vigour roll at TN 4. On failure, the target is Incapacitated for one in-game hour. Fits weapons that use Practice Cartridges.</p>";
sleepingShot.flags[moduleId].supply.behaviors = {macro: {enabled: true, uuid: sleepingShotMacroUuid, when: "shaken"}};
const sleepingShotMacro = {_id: sleepingShotMacroId, name: "Sleeping Shot Resistance", img: "icons/svg/sleep.svg", type: "script", scope: "global",
  command: 'return game.modules.get("swade-better-combat")?.api?.runSleepingShotMacro({targetToken: scope.targetToken, message: scope.message});',
  ownership: {default: 1}, flags: {}, folder: null, sort: 0};
function charge(name, icon, code, capacity, description, supply = {}, {legacyType, destroyWhenEmpty = true} = {}) {
  const doc = item(name, `${moduleId}.ammunition`, icon,
    {ammoCode: code, subtype: "charge", destroyWhenEmpty, description: `<p>${description}</p>`,
      charges: {hasCharges: true, charges: [{id: "energy01", name: "Charges", value: capacity, max: capacity,
        rechargeType: supply.expendable ? "finite" : "manual"}]}},
    {[moduleId]: {supply: {kind: "pack", code, ...supply}}});
  if (legacyType) doc._id = idFor(legacyType, name);
  return doc;
}
const attachments = [
  attachment("Long-Range Optic", "scope", optics, "An optic that reduces Medium and Long range penalties.",
    {penalties: {medium: 1, long: 2}}),
  attachment("Recoil Brake", "muzzle", burst, "A muzzle fitting that eases Short range attacks.",
    {penalties: {short: 1}}),
  attachment("Shoulder Stock", "stock", crossbow, "A shoulder stock that requires a two-handed grip.",
    {stats: {twoHanded: true}}),
  attachment("Guarded Grip", "grip", hammer, "A grip with a handguard for close fighting.",
    {stats: {parry: 1}}),
  attachment("Extended Magazine Housing", "magazine", optics, "This housing sets maximum shots to 12.",
    {stats: {shots: 12}}),
  attachment("Underbarrel Projector", "underbarrel", energy, "Adds a cone projector action to the weapon.",
    {templates: {cone: true}, actions: [action("Projector damage", "damage", {override: "2d6x", resourcesUsed: 0})]}),
  attachment("Melee Reinforcement", "grip", hammer, "A reinforced striking head with Armor Piercing.",
    {stats: {ap: 1, damage: "@str+d8x"}}),
  attachment("Vehicle Cradle", "stock", energy, "Adapts a weapon to a vehicle station.",
    {stats: {isVehicular: true}}),
  attachment("Insulated Lining", "lining", energy, "Adds the insulated flag to a suit of armor.",
    {flags: ["insulated"]}),
  attachment("Reinforced Shield Rim", "rim", hammer, "Adds the reinforced flag to a shield.",
    {flags: ["reinforced"]}),
  flashlightAttachment()
];
const weapons = [
  weapon("Breaching Sledge", hammer, "@str+d10", {
    minStr: "d10", weight: 8, notes: SLEDGE_NOTES,
    actions: {trait: "Fighting", additional: {stunCharge: STUN_CHARGE_ACTION}},
    description: `<p>A two-handed Mana-Tech sledge. ${SLEDGE_CHARGED_DAMAGE} Base damage is Str+d10 with the normal d6 Raise die.</p><p>Toughness 10. Purchase Tier: Investment.</p>`
  }, {[moduleId]: {requiresTwoHands: true, equipment: {powered: true, requiresPower: false, burnout: false, chargeTrigger: "damage", chargeCost: 1,
    packs: [{code: accumulator, name: "Breaching Accumulator"}], actions: {stunCharge: STUN_CHARGE_COST}}},
    "swade-grid-inventory": {item: {bulk: {value: "2"}}}, "swade-better-money": {purchaseTier: "investment"},
    "swade-better-called-shots": {shot: {hardness: 10}}}),
  charge("Breaching Accumulator", manaCell, accumulator, 1, "A one-use accumulator for the Breaching Sledge.",
    {expendable: true, ap: 2, heavy: true}, {legacyType: "gear"}),
  weapon("Manablade", manaBlade, "@str+d8", {
    notes: "AP 4 (charged); Heavy Weapon (charged); Charge (10); Mana-tech (Adept)",
    description: "<p>A mechanical hilt projects a nearly weightless blade of concentrated mana. With an installed Mana Accumulator, the Manablade deals Str+d8 damage with AP 4 and counts as a Heavy Weapon. Each successful attack spends one of its ten charges. The hilt cannot attack or deal damage when unpowered.</p><p>Toughness 10. Purchase Tier: Investment.</p>"
  }, {[moduleId]: {equipment: {powered: true, requiresPower: true, burnout: false, chargeTrigger: SUCCESSFUL_ATTACK, chargeCost: 1,
    packs: [{code: manaCode, name: "Mana Accumulator"}]}}, "swade-grid-inventory": {item: {bulk: {value: "L"}}},
    "swade-better-money": {purchaseTier: "investment"}, "swade-better-called-shots": {shot: {hardness: 10}}}),
  charge("Mana Accumulator", manaCell, manaCode, 10, "An expendable ten-charge accumulator for the Manablade.",
    {expendable: true, ap: 4, heavy: true, flags: ["mana-tech"]}),
  charge("Rechargeable Battery", battery, "bc-rechargeable-battery", 10, "A reusable battery that stores ten charges.",
    {}, {destroyWhenEmpty: false}),
  charge("Pulse Cell", timedCell, pulseCode, 10, "A cell for the Vehicle Pulse Projector. It lasts 24 in-game hours from installation.",
    {durationHours: 24, expendable: true}),
  weapon("Guard Mace", hammer, "@str+d6x", {parry: 1, weight: 3}),
  weapon("Practice Spear", hammer, "@str+d6x", {range: "Reach+1", weight: 4}),
  weapon("Light Thrower", hammer, "@str+d6x", {rangeType: 2, range: "4/8/16",
    actions: {trait: "Fighting", additional: {throw: action("Throw", "trait", {override: "Athletics", resourcesUsed: 0})}}}),
  weapon("Field Bow", bow, "2d6x", {rangeType: 1, range: "12/24/48", shots: 1, minStr: "d6", notes: "Two-Handed"},
    ammoFor(arrowCode, "Field Arrow")),
  weapon("Heavy Crossbow", crossbow, "2d6x+1", {rangeType: 1, range: "15/30/60", shots: 1, ap: 2, minStr: "d8"},
    ammoFor(boltCode, "Heavy Crossbow Bolt")),
  weapon("Scout Sidearm", gun, "2d6x", {rangeType: 1, range: "8/16/32", shots: 6},
    ammoFor(cartridgeCode, "Practice Cartridge")),
  weapon("Burst Carbine", burst, "2d8x", {rangeType: 1, range: "18/36/72", shots: 20, rof: 3,
    actions: {trait: "Shooting", additional: {burst: action("RoF 3 Attack", "trait", {dice: 3, resourcesUsed: 5})}}},
    ammoFor(cartridgeCode, "Practice Cartridge")),
  weapon("Vehicle Pulse Projector", energy, "3d6x", {rangeType: 1, range: "24/48/96", isVehicular: true,
    isHeavyWeapon: true, templates: {stream: true}, weight: 16,
    description: "<p>Requires a Pulse Cell. A loaded cell powers the projector for 24 in-game hours.</p>"},
    {[moduleId]: {equipment: {powered: true, requiresPower: true, chargeTrigger: "action", burnout: false,
      packs: [{code: pulseCode, name: "Pulse Cell"}]}}}),
  ammunition("Field Arrow", arrow, arrowCode, 12),
  ammunition("Heavy Crossbow Bolt", arrow, boltCode, 12),
  ammunition("Practice Cartridge", optics, cartridgeCode, 30),
  sleepingShot, flamberge
];

const macros = [...equipmentMacros, {_id: STUN_CHARGE_ID, name: "Stun Charge", img: "icons/svg/daze.svg", type: "script", scope: "global",
  command: 'return game.modules.get("swade-better-combat")?.api?.runStunChargeMacro({item: scope.item});',
  ownership: {default: 1}, flags: {}, folder: null, sort: 0}, sleepingShotMacro];

const selectedPacks = process.argv.slice(3);
const edges = [
  ["Oversize Weapon Adept", "oversize-weapon-adept", {type: "rank", selector: "", value: 1}, "Reduces the one-handed Oversized Weapon penalty from −4 to −2."],
  ["Oversize Weapon Master", "oversize-weapon-master", {type: "rank", selector: "", value: 2}, "Removes the one-handed Oversized Weapon penalty."],
  ["Close-Quarters Combat", "close-quarters-combat", {type: "skill", selector: "shooting", label: "Shooting", value: 8},
    "You can fire long arms at adjacent targets. You do not become Vulnerable when firing at a non-adjacent target while engaged in melee. When you use a ranged weapon as an improvised melee weapon, ignore improvised-weapon penalties."]
].map(([name, swid, requirement, text]) => item(name, "edge", "icons/svg/sword.svg", {swid, category: "Combat",
  description: `<p>${text}</p>`, requirements: [{...requirement, combinator: "and"}]}));
for (const [name, entries] of Object.entries({attachments, weapons, macros, edges, actions: [aimAction, suppressionAction], "action-macros": [aimMacro, suppressionMacro]})) {
  if (selectedPacks.length && !selectedPacks.includes(name)) continue;
  const prefix = name.endsWith("macros") ? "!macros!" : "!items!";
  const path = fileURLToPath(new URL(`../packs/${name}/`, import.meta.url));
  await mkdir(path, {recursive: true});
  const db = new ClassicLevel(path, {valueEncoding: "json"});
  try {
    await db.open();
    const selectedEntries = process.env.BC_USABLE_EXAMPLES_ONLY === "1"
      ? entries.filter(entry => [sleepingShot, flamberge, sleepingShotMacro].includes(entry)) : entries;
    const records = selectedEntries.flatMap(entry => {
      const effects = entry.effects ?? [];
      const itemRecord = effects.length ? {...entry, effects: effects.map(effect => effect._id)} : entry;
      return [{type: "put", key: `${prefix}${entry._id}`, value: itemRecord}, ...effects.map(effect => ({
        type: "put", key: `!items.effects!${entry._id}.${effect._id}`, value: effect
      }))];
    });
    await db.batch(records);
    await db.compactRange(prefix, `${prefix}z`);
    console.log(`${name}: ${selectedEntries.length} items`);
  } finally {
    await db.close();
  }
}
