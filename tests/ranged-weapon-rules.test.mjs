import test from "node:test";
import assert from "node:assert/strict";
import {weaponDamageFormula} from "../scripts/attacks.mjs";
import {addWeaponFlags, ammoVariant, weaponMeleeReach, weaponRangeInput} from "../scripts/equipment.mjs";
import {attackKind} from "../scripts/shared.mjs";
import {damageRangeBand, shotgunDefaults, supplyDamageOverride} from "../scripts/range-damage.mjs";
import {adjustRecoil, noteRecoilMovement, stationaryRecoil, withRecoil} from "../scripts/recoil.mjs";
import {addRunningReloadPenalty, approveRunningReload, requiresRunningReload} from "../scripts/running-reload.mjs";
import {playAttackSound, playCombatSound, playPoweredSounds, playWeaponSound, prepareAttackSound, weaponSound} from "../scripts/weapon-sfx.mjs";

import {parseTargetRange, rangeValues} from "../scripts/targeting-range.mjs";

test("ranges resolve native trait paths and read Better Setting system values only when referenced", t => {
  const previous = globalThis.foundry;
  t.after(() => { globalThis.foundry = previous; });
  globalThis.foundry = {utils: {getProperty: (data, path) => path.split(".").reduce((value, key) => value?.[key], data)}};
  let reads = 0;
  const rollData = Object.defineProperty({}, "system", {get() {
    reads++;
    return {additionalStats: {castRange: {value: "8"}}};
  }});
  const actor = {getRollData: () => rollData, system: {attributes: {spirit: {die: {sides: 8}}}}};
  const values = rangeValues(actor);
  assert.deepEqual(parseTargetRange("(@spi)*2", values), [16]);
  assert.deepEqual(parseTargetRange("(@attribute.spirit)*2", values), [16]);
  assert.equal(reads, 0);
  assert.deepEqual(parseTargetRange("@system.additionalStats.castRange.value*2", values), [16]);
  assert.equal(reads, 1);
});

test("Rock and Roll shares stationary recoil relief with regular attacks and Suppressive Fire", () => {
  const edge = {type: "edge", name: "Rock and Roll!", system: {swid: "rock-and-roll"}};
  const source = {uuid: "Token.shooter", actor: {itemTypes: {edge: [edge]}}, movementHistory: []};
  const combat = {id: "combat", round: 1, started: true, combatant: {id: "shooter", token: source}};
  assert.equal(stationaryRecoil(source, 1, combat), 2);
  assert.equal(stationaryRecoil(source, 3, combat), 3);
  assert.equal(stationaryRecoil(source, 1, {...combat, combatant: {token: {uuid: "Token.other"}}}), 1);
  assert.equal(stationaryRecoil(source, 1, {...combat, system: {awaitingNextRound: true}}), 1);
  noteRecoilMovement(source, {origin: {x: 0, y: 0}, destination: {x: 100, y: 0}}, combat);
  assert.equal(stationaryRecoil(source, 1, combat), 1);
  combat.round++;
  assert.equal(stationaryRecoil(source, 1, combat), 2);
  source.movementHistory = [{x: 0, y: 0}, {x: 100, y: 0}];
  assert.equal(stationaryRecoil(source, 1, combat), 1);
  source.movementHistory = [];
  source.actor.itemTypes.edge = [];
  assert.equal(stationaryRecoil(source, 1, combat), 1);
});
test("wildcard sounds share pending lookups and remember a missing match briefly", async () => {
  let browses = 0;
  const played = [];
  globalThis.CONFIG = {ux: {FilePicker: {async browse(_source, path) {
    browses++;
    return {files: path.includes("miss") ? [] : ["assets/shot.ogg"]};
  }}}};
  globalThis.foundry = {audio: {AudioHelper: {play: async ({src}) => played.push(src)}}};
  await Promise.all([playCombatSound("assets/shot*.ogg"), playCombatSound("assets/shot*.ogg")]);
  await playCombatSound("assets/miss*.ogg");
  await playCombatSound("assets/miss*.ogg");
  assert.equal(browses, 2);
  assert.deepEqual(played, ["assets/shot.ogg", "assets/shot.ogg"]);
});

test("weapon sounds distinguish single shots, default RoF, custom bursts, and suppression", async () => {
  const played = [];
  const sounds = {attack: "single.ogg", suppressiveFire: "suppression.ogg", rof: {formula: "rof-2.ogg", burst: "rof-3.ogg"}};
  const item = {type: "weapon", system: {actions: {additional: {burst: {resourcesUsed: 3}}}}, getFlag: () => sounds};
  globalThis.game = {settings: {settings: new Map([["swade-better-combat.weaponSoundRules", {}]])}};
  globalThis.foundry = {audio: {AudioHelper: {play: async ({src}) => played.push(src)}}};
  await playAttackSound(item, "formula", 2);
  await playAttackSound(item, "burst", 1);
  await playAttackSound(item, "single", 1);
  await playAttackSound(item, "alternate", 2);
  await playWeaponSound(item, "suppressiveFire", "rof.formula");
  assert.deepEqual(played, ["rof-2.ogg", "rof-3.ogg", "single.ogg", "single.ogg", "suppression.ogg"]);
});

test("reload, dry-fire, and powered actions broadcast once through Sound Engine", async t => {
  const previous = globalThis.game;
  t.after(() => { globalThis.game = previous; });
  const played = [];
  const engine = {api: {async play(path, {broadcast}) { played.push([path, broadcast]); }}};
  globalThis.game = {modules: new Map([["swade-sound-engine", engine]]),
    settings: {settings: new Map([["swade-better-combat.weaponSoundRules", {}]])}};
  const item = {type: "weapon", system: {}, getFlag: () => ({reload: "reload.ogg", dry: "dry.ogg"})};

  await playWeaponSound(item, "reload");
  await playWeaponSound(item, "dry");
  playPoweredSounds([{soundUse: "powered.ogg"}, {soundUse: "powered.ogg"}], "soundUse");
  assert.deepEqual(played, [["reload.ogg", true], ["dry.ogg", true], ["powered.ogg", true]]);
});

test("an attack warms and plays the same wildcard sample, accounting for a late sound override", async () => {
  const loads = [], plays = [];
  let path = "assets/prepared-fire-*.ogg";
  const item = {type: "weapon", system: {}, getFlag: () => ({attack: path})};
  globalThis.CONFIG = {ux: {FilePicker: {browse: async () => ({files: ["assets/prepared-fire-1.ogg"]})}}};
  globalThis.game = {audio: {create: ({src}) => ({load: async () => loads.push(src)})}};
  globalThis.foundry = {audio: {AudioHelper: {play: async ({src}, broadcast) => plays.push([src, broadcast])}}};
  const prepared = prepareAttackSound(item, "formula", 1, "ranged");
  assert.equal(await prepared.file, "assets/prepared-fire-1.ogg");
  assert.deepEqual(loads, ["assets/prepared-fire-1.ogg"]);
  assert.deepEqual(plays, []);
  await playAttackSound(item, "formula", 1, "ranged", prepared);
  path = "muted.ogg";
  await playAttackSound(item, "formula", 1, "ranged", prepared);
  assert.deepEqual(plays, [["assets/prepared-fire-1.ogg", true], ["muted.ogg", true]]);
});

test("mounted sound overrides respect firing modes, toggles, and weapon handling sounds", () => {
  let off = false;
  const mount = {mountedTo: "host", attachment: {slot: "muzzle", toggleable: true, weaponSounds: {
    attack: "muted.ogg", rof2: "muted-two.ogg", rof3: "muted-three.ogg", suppressiveFire: "muted-suppression.ogg"
  }}};
  const attachment = {type: "swade-better-combat.attachment", getFlag: (_module, key) => key === "attachmentOff" ? off : mount[key]};
  const host = {id: "host", type: "weapon", actor: {items: [attachment]}, system: {rof: 3, actions: {
    additional: {two: {dice: 2, resourcesUsed: 5}}}}, getFlag: () => ({attack: "open.ogg", reload: "reload.ogg"})};
  assert.equal(weaponSound(host, "attack"), "muted.ogg");
  assert.equal(weaponSound(host, "rof.two"), "muted-two.ogg");
  assert.equal(weaponSound(host, "rof.formula"), "muted-three.ogg");
  assert.equal(weaponSound(host, "suppressiveFire"), "muted-suppression.ogg");
  assert.equal(weaponSound(host, "reload"), "reload.ogg");
  off = true;
  assert.equal(weaponSound(host, "attack"), "open.ogg");
});

test("range damage uses the attack's recorded bands and ammo, including sparse and flat overrides", () => {
  const ranges = [4, 8, 16];
  const targets = [4, 8, 16, 17].map((distance, index) => ({uuid: String(index), band: damageRangeBand(distance, ranges)}));
  assert.deepEqual(targets.map(target => target.band), ["short", "medium", "long", "extreme"]);
  const item = {type: "weapon", system: {isRanged: true, damage: "2d8", actions: {additional: {blast: {type: "damage", override: "4d6"}}}}};
  const betterCombatAttack = {kind: "ranged", shotgun: shotgunDefaults, targets, ranges};
  const formula = (index, ammo, options = {}) => weaponDamageFormula(item,
    {sbeInlineTargetUuid: String(index), betterCombatAttack, ...options}, ammo ? [{kind: "ammo", damageOverride: ammo}] : []);
  const sparse = supplyDamageOverride({damageByRange: true, damageOverride: "2d12", rangeDamage: {short: " ", medium: " 2d10 ", extreme: "1d12"}});
  assert.deepEqual(sparse, {medium: "2d10", extreme: "1d12"});
  assert.deepEqual(targets.map((_, index) => formula(index, sparse)), ["3d6", "2d10", "1d6", "1d12"]);
  assert.equal(formula(3), "1d6");
  assert.deepEqual(targets.map((_, index) => formula(index, "2d12")), ["2d12", "2d12", "2d12", "2d12"]);
  assert.equal(formula(0, "2d12", {dmgOverride: "4d6", sbsTargetingAction: "blast"}), "4d6");
  assert.notEqual(ammoVariant({name: "Slug", damageOverride: "2d10"}), ammoVariant({name: "Slug", damageOverride: "2d12"}));
});

test("loaded special rounds scale the active weapon range or step the base damage die", () => {
  const ammo = {kind:"ammo", code:"modified", name:"Modified rounds", rangeScale:0.5, damageDieSteps:-1};
  const item = {type:"weapon", system:{isRanged:true, range:"12/24/48", damage:"2d8x+1", currentShots:1,
    actions:{additional:{variant:{range:"8/16/32"}}}}, getFlag: () => ({ammo:{rounds:1,profile:ammo}})};
  assert.equal(weaponRangeInput(item,"formula"), "6/12/24");
  assert.equal(weaponRangeInput(item,"variant"), "4/8/16");
  assert.equal(weaponRangeInput(item,"variant",{includeAmmo:false}), "8/16/32");
  assert.equal(weaponDamageFormula(item,{},[ammo]), "2d6x+1");
  assert.notEqual(ammoVariant(ammo), ammoVariant({...ammo, rangeScale:1}));
});

test("attachment recoil changes only the recoil penalty and never grants an attack bonus", () => {
  const other = {label: "Range", value: -2};
  const options = withRecoil({additionalMods: [other]}, 1);
  options.additionalMods.push({label: "SWADE.Recoil", value: -2});
  adjustRecoil(options.additionalMods, options.betterCombatRecoil);
  assert.deepEqual(options.additionalMods, [other, {label: "SWADE.Recoil", value: -1}]);
  adjustRecoil(options.additionalMods, 3);
  assert.deepEqual(options.additionalMods, [other]);
  const disabled = {label: "Recoil", value: -2, ignore: true};
  const mods = [disabled, other];
  adjustRecoil(mods, -1);
  assert.deepEqual(mods, [{...disabled, value: -3}, other]);
});

test("running reloads announce a single check, apply Running once, and require a successful result", async () => {
  const announcements = [];
  globalThis.game = {settings: {get: () => "publicroll"}};
  globalThis.foundry = {utils: {escapeHTML: value => value.replace("&", "&amp;")}};
  globalThis.ChatMessage = {getSpeaker: () => ({}), create: async data => announcements.push(data.content)};
  globalThis.ui = {notifications: {info() {}}};
  const effect = {active: true, name: "Running"};
  let result;
  const actor = {name: "Alice & Bob", effects: [effect], async rollAttribute(attribute, options) {
    const mods = [{value: -2, label: "Running"}, {value: -2, label: "SWADE.Running"}];
    addRunningReloadPenalty(actor, attribute, null, mods, options);
    assert.equal(attribute, "agility");
    assert.deepEqual(mods.map(mod => mod.value), [-2]);
    return result;
  }};
  const item = {type: "weapon", actor, name: "Rifle"};
  assert.equal(requiresRunningReload(item), true);
  result = {total: 3}; assert.equal(await approveRunningReload(item), false);
  result = {total: 4}; assert.equal(await approveRunningReload(item), true);
  result = {total: 8, isCritfail: true}; assert.equal(await approveRunningReload(item), false);
  effect.disabled = true;
  assert.equal(await approveRunningReload(item), true);
  assert.equal(announcements.length, 3);
  assert.match(announcements[0], /Alice &amp; Bob is trying to reload Rifle on the run, and must make an Agility roll to succeed!/);
});
test("weapon reach uses the highest active reach flag and preserves a mixed weapon's Throw range", () => {
  globalThis.game = {i18n: {localize: value => value}, modules: new Map()};
  const item = {type: "weapon", system: {isMelee: true, isRanged: true, range: "3/6/12",
    actions: {trait: "Fighting", additional: {throw: {override: "Athletics", range: "3/6/12"}}}},
    flags: {"swade-better-effects": {tags: ["reach", "reach-2", "reachable"], excludedTags: []}}};
  assert.equal(weaponMeleeReach(item), 3);
  assert.equal(attackKind(item, null, "formula"), "melee");
  assert.equal(attackKind(item, null, "throw"), "ranged");
  assert.equal(weaponRangeInput(item, "throw"), "3/6/12");
  game.modules.set("swade-better-effects", {api: {getFlags: () => ["reach-1"]}});
  assert.equal(weaponMeleeReach(item), 2);
  game.modules.clear();
  item.flags["swade-better-effects"].excludedTags.push("reach-2");
  assert.equal(weaponMeleeReach(item), 1);
  item.flags["swade-better-effects"].tags = ["reach-sideways"];
  item.system.range = "Reach+2";
  assert.equal(weaponMeleeReach(item), 3);
});

test("weapon flags follow the hand requirement and Range without replacing action-specific reach", t => {
  const previous = globalThis.game;
  t.after(() => { globalThis.game = previous; });
  let twoHanded = true;
  const item = {type: "weapon", system: {range: "Reach", actions: {additional: {sweep: {range: "Reach+4"}}}},
    getFlag: (_scope, key) => key === "requiresTwoHands" ? twoHanded : undefined};
  const getFlags = (document, _token, options) => {
    const flags = [];
    addWeaponFlags(document, flags, options);
    return flags;
  };
  globalThis.game = {i18n: {localize: () => "Allonge"},
    modules: new Map([["swade-better-effects", {api: {getFlags}}]])};
  assert.deepEqual(getFlags(item), ["two-handed", "reach"]);
  assert.equal(weaponMeleeReach(item, "sweep"), 5);
  twoHanded = false;
  item.system.range = "Reach+1";
  assert.deepEqual(getFlags(item), ["reach-1"]);
  item.system.range = "Allonge + 2″";
  assert.deepEqual(getFlags(item), ["reach-2"]);
  item.system.range = "10/20/40";
  assert.deepEqual(getFlags(item), []);
});
