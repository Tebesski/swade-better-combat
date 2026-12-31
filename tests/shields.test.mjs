import assert from "node:assert/strict";
import test from "node:test";
import {damageOptions, weaponMeleeReach} from "../scripts/equipment.mjs";
import {attackKind, isOffensive} from "../scripts/shared.mjs";
import {addHeldShieldParry, registerShields, restrictShieldCover} from "../scripts/shields.mjs";

const states = {STORED: 0, CARRIED: 1, OFF_HAND: 2, EQUIPPED: 3, MAIN_HAND: 4, TWO_HANDS: 5};

test("shields default to a Fighting attack and can be made defensive only by clearing damage", t => {
  const previous = {CONFIG: globalThis.CONFIG, foundry: globalThis.foundry, game: globalThis.game};
  t.after(() => Object.assign(globalThis, previous));
  class Field {
    constructor(options) { Object.assign(this, options); }
  }
  class FormulaField extends Field {}
  class NativeShield {
    static defineSchema() { return {}; }
    prepareDerivedData() {}
  }
  const models = {weapon: {defineSchema: () => ({damage: new FormulaField({})})}, shield: NativeShield};
  globalThis.CONFIG = {Item: {dataModels: models}, SWADE: {CONST: {EQUIP_STATE: states}}};
  globalThis.foundry = {data: {fields: {StringField: Field, NumberField: Field}}};
  globalThis.game = {i18n: {localize: value => value === "SWADE.Skills.Fighting" ? "Fighting" : value}};
  registerShields();
  const schema = models.shield.defineSchema();
  assert.ok(schema.damage instanceof FormulaField);
  const shield = {type: "shield", system: new models.shield()};
  Object.assign(shield.system, {damage: schema.damage.initial, ap: 2, range: "Reach+1", actions: {},
    equipStatus: states.OFF_HAND, parent: {actor: {system: {}, getFlag: () => false}}});
  shield.system.prepareDerivedData();
  assert.equal(shield.system.damage, "@str+1d4");
  assert.equal(shield.system.actions.trait, "Fighting");
  assert.equal(attackKind(shield, {name: "Fighting"}), "melee");
  assert.equal(weaponMeleeReach(shield), 2);
  assert.equal(damageOptions(shield, {}, [{ap: 1, flags: []}]).ap, 3);
  assert.equal(shield.system.traitModifiers[0].value, -2);
  assert.equal(isOffensive(shield), true);
  shield.system.damage = "";
  assert.equal(isOffensive(shield), false);
  assert.equal(weaponMeleeReach(shield), null);
});

test("all three hand states contribute shield Parry without counting legacy Equipped twice", t => {
  const previous = globalThis.CONFIG;
  t.after(() => { globalThis.CONFIG = previous; });
  globalThis.CONFIG = {SWADE: {CONST: {EQUIP_STATE: states}}};
  const shields = Object.entries(states).map(([name, equipStatus]) => ({name, system: {equipStatus, parry: 1}}));
  const actor = {parent: {itemTypes: {shield: shields}}, stats: {parry: {shield: 1, sources: [{label: "EQUIPPED", value: 1}]}}};
  assert.equal(addHeldShieldParry(actor, 4), 7);
  assert.equal(actor.stats.parry.shield, 4);
  assert.deepEqual(actor.stats.parry.sources.map(({label}) => label), ["EQUIPPED", "OFF_HAND", "MAIN_HAND", "TWO_HANDS"]);
});

test("shield Cover applies to ranged attacks and falls back to scene Cover in melee", t => {
  const previous = globalThis.CONFIG;
  t.after(() => { globalThis.CONFIG = previous; });
  const light = {label: "SWADE.Cover.Light", value: -2};
  const medium = {label: "SWADE.Cover.Medium", value: -4};
  const heavy = {label: "SWADE.Cover.Heavy", value: -6};
  globalThis.CONFIG = {SWADE: {rollModifiers: {cover: {modifiers: {light, medium, heavy}}}}};
  const shield = {label: "SWADE.Cover.Shield", value: -4};
  const bestIllumination = {label: "SWADE.Illumination.Dim", value: -2};
  const target = {regions: new Set([{behaviors: new Map([
    ["light", {type: "attackModifiers", system: {cover: "light"}}],
    ["disabled", {type: "attackModifiers", disabled: true, system: {cover: "heavy"}}]
  ]).values()}])};
  const ranged = {bestCover: shield, bestIllumination};
  restrictShieldCover(target, true, ranged);
  assert.deepEqual(ranged, {bestCover: shield, bestIllumination});

  const melee = {bestCover: shield, bestIllumination};
  restrictShieldCover(target, false, melee);
  assert.deepEqual(melee, {bestCover: light, bestIllumination});

  const shieldOnly = {bestCover: shield};
  restrictShieldCover(undefined, false, shieldOnly);
  assert.equal(shieldOnly.bestCover, undefined);

  const sceneOnly = {bestCover: medium};
  restrictShieldCover(target, false, sceneOnly);
  assert.equal(sceneOnly.bestCover, medium);
});
