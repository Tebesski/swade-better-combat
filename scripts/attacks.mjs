import {MODULE_ID, attackKind, attackSkill, calledShotFor, isOffensive, report, tokensFor, wrapMethod} from "./shared.mjs";
import {ammoCost, ammoRangeBands, ammoVariant, attackUsesAmmo, bonusDamageFormula, canUse, combatProfile, commitAttack, damageOptions, damageRollProfiles, equipmentData, getActionKey, linkedDamageAllowed, loadAttackAmmo, powerState, shotgunDamage, spendPower, usesBetterCombatAmmo, weaponMeleeReach, weaponRangeInput, withItemAction} from "./equipment.mjs";
import {attackDistance, parseTargetRange, rangeValues, reachDistance} from "./targeting-range.mjs";
import {forceWildAttack, hasTheDrop, isWildAttackModifier, maneuverDamageModifiers, selectedManeuvers} from "./maneuvers.mjs";
import {playAttackSound, playWeaponSound, prepareAttackSound} from "./weapon-sfx.mjs";
import {attachmentModifiers, isAttachmentToggle, mountParent} from "./attachments.mjs";
import {toggleAttachment} from "./attachment-toggle.mjs";
import {isGearToggle, toggleGear, usableDamageEffects} from "./gear-toggle.mjs";
import {illuminationRelief, usesAutomaticIllumination} from "./illumination.mjs";
import {stunChargeArmed, usesStunCharge} from "./stun-charge-rules.mjs";
import {runStunChargeMacro} from "./stun-charge.mjs";
import {aim} from "./aim.mjs";
import {aimMacroUuid} from "./aim-library.mjs";
import {suppressionMacroUuid} from "./suppression-library.mjs";
import {suppressiveFire} from "./suppressive-fire.mjs";
import {poweredDamageFormula, poweredRollChanges} from "./powered-actions.mjs";
import {ammunitionOnUse, runPoweredBehaviors} from "./powered-outcomes.mjs";
import {t} from "./i18n.mjs";
import {adjustRecoil, stationaryRecoil, withRecoil} from "./recoil.mjs";
import {measuredRangeBand, rangedDamageFormula} from "./range-damage.mjs";
import {defenderWeaponCount, isArmedForMelee, wieldsTwoMeleeWeapons} from "./melee-advantages.mjs";
import {actingToken, exposeRangedAttacker, hasCombatEdge, weaponPosition} from "./combat-positions.mjs";
import {assignedSkillDice, attackDice, replacedSkillDie} from "./bystanders.mjs";
import {verifyFreeAttack} from "./reactions.mjs";

const sources = new WeakMap();
function fantasyRange(actor, modifiers) {
  const api = game.modules?.get("swade-better-setting")?.api;
  if (!api?.fantasyRangeRelief) return;
  const catalog = CONFIG.SWADE.rollModifiers.range.modifiers;
  const labels = new Set(Object.values(catalog).flatMap(modifier => [modifier.label, localize(modifier.label)]));
  api.fantasyRangeRelief(actor, modifiers, labels);
}
function fantasyGangUp(target, modifiers) {
  const label = localize("SWADE.GangUp");
  const relief = {value:game.modules?.get("swade-better-setting")?.api?.fantasyGangUpRelief?.(target?.actor) ?? 0};
  globalThis.Hooks?.callAll?.("swadeBetterCombatGangUpRelief", target, relief);
  if (!relief.value) return;
  for (const modifier of modifiers) {
    if (localize(modifier.label) === label && Number(modifier.value) > 0) modifier.value = Math.max(0, Number(modifier.value) - relief.value);
  }
}
const defaultsByItem = new WeakMap();
const checkingTargets = new WeakSet();
const openRolls = new WeakSet();
const openDamageRolls = new WeakSet();
const autoDamageBaseTerms = new WeakMap();

// A vehicle's authorized crew may roll on their own client. Its owner commits
// the inventory change using the same loaded batches and charge rules as a native attack.
export async function spendStationResources(item, message) {
  if (item.actor?.type !== "vehicle" || !item.isOwner) throw new Error("A vehicle owner must resolve this shot.");
  const snapshot=message.flags?.[MODULE_ID]?.attack;
  if(!snapshot || snapshot.itemUuid!==item.uuid || snapshot.action!=="formula") return false;
  const power=powerState(item,"formula","attack");
  const rounds=attackUsesAmmo(item,snapshot.kind) ? ammoCost(item,"formula",1) : 0;
  if (!rounds && !power.available && !power.required) return false;
  const attack={...snapshot,rounds,packId:power.available?power.pack.id:null,powerCost:power.available?power.cost:0,
    hitCost:power.available?power.hitCost:0,powerRequired:power.required,powerRules:power.rules,burnout:power.burnout};
  const roll=message.significantRoll;
  await commitAttack(item,attack,roll,{hit:!!attack.hitCost && successfulAttack(attack,roll,message)});
  if (attack.powerPaidOnHit) await message.setFlag(MODULE_ID,"attack.powerPaidOnHit",true);
  if (attack.ammoUsed) await ammunitionOnUse(attack, message, item);
  return rounds>0;
}
const runningMacros = new WeakSet();
const damagePowerUses = new WeakMap();
const suppressionTerms = new WeakSet();
const legacyTools = message => message.flags?.["swade-tools"];
const resolve = uuid => uuid && foundry.utils.fromUuidSync(uuid);
const bonusDamageLabel = () => t("SWADE.BonusDamage");
const localize = label => label === "SWADE.BonusDamage" ? bonusDamageLabel() : game.i18n.localize(label);
const compareMods = (a, b) => localize(a.label) === localize(b.label) && Number(a.value) === Number(b.value);
const sumMods = list => list.reduce((sum, mod) => sum + (Number(mod.value) || 0), 0);

export function rollAdjustment(message) {
  return Number(message.getFlag?.(MODULE_ID, "adjustment") ?? legacyTools(message)?.gmmod) || 0;
}

export function attackSource(message) {
  const native = resolve(message.getFlag?.(MODULE_ID, "attack")?.itemUuid ?? message.getFlag?.(MODULE_ID, "damage")?.itemUuid);
  const legacy = legacyTools(message);
  if (native || !legacy?.itemroll) return native;
  const scene = game.scenes?.get(message.speaker?.scene);
  const token = scene?.tokens.get(legacy.usevehicletoken ?? legacy.usetoken);
  const actor = token?.actor ?? game.actors?.get(legacy.usevehicle ?? legacy.useactor) ?? message.speakerActor;
  return actor?.items.get(legacy.itemroll);
}

export function damageProfiles(message) {
  return message.getFlag?.(MODULE_ID, "damage")?.profiles
    ?? message.significantRoll?.terms?.[0]?.options?.[MODULE_ID]?.damage?.profiles ?? message.getFlag?.(MODULE_ID, "attack")?.profiles;
}

export function copyAttackSource(term, roll) {
  const source = sources.get(term);
  if (source && roll.terms[0]) sources.set(roll.terms[0], source);
}

function usesTouchAttack(item, action, options) {
  const named = item.system.actions?.additional?.[action]?.name ?? options.flavour;
  return (options.effectFlags ?? []).includes("touch-attack") || /^(?:touch[- ]attack)$/i.test(String(named ?? "").trim());
}

function attackRange(item, action, text = weaponRangeInput(item, action)) {
  return parseTargetRange(text) ?? parseTargetRange(text, rangeValues(item.actor));
}

function tokenForActor(actor) {
  if (actor?.token) return actor.token;
  const tokens = actor?.getActiveTokens?.(false, true);
  return tokens?.find(token => token.object?.controlled) ?? tokens?.[0];
}

export function weaponDamageFormula(item, options = {}, profiles) {
  const base = options.dmgOverride || item.system.damage || "";
  if (item.type !== "weapon") return base;
  const action = getActionKey(item, options, "damage");
  const variant = item.system.actions?.additional?.[action];
  if (variant?.type === "damage" && variant.override) return options.dmgOverride || variant.override;
  if (options.dmgOverride && options.dmgOverride !== item.system.damage) return base;
  const linked = options.betterCombatAttack;
  const ranged = linked?.kind ? linked.kind === "ranged" : item.system.isRanged;
  const shotgun = ranged && (Object.hasOwn(linked ?? {}, "shotgun") ? linked.shotgun : shotgunDamage(item));
  const ammo = (profiles ?? damageRollProfiles(item, action, linked)).find(profile => profile.kind === "ammo");
  const ammunition = ammo?.damageOverride;
  if (!shotgun && !ammunition && !ammo?.damageDieSteps) return base;
  const targetUuid = options.sbeInlineTargetUuid ?? options.betterCombatTargets?.[0]?.uuid
    ?? linked?.targets?.[0]?.uuid ?? (ranged ? globalThis.game?.user?.targets?.first?.()?.document?.uuid : undefined);
  const savedBand = linked?.targets?.find(target => target.uuid === targetUuid)?.band;
  const band = ranged && (savedBand ?? measuredRangeBand(resolve(linked?.sourceTokenUuid) ?? tokenForActor(item.actor), resolve(targetUuid),
    linked?.ranges ?? attackRange(item, linked?.action ?? action, linked && ammo?.range || undefined)));
  return rangedDamageFormula(base, {band, shotgun, ammunition, damageDieSteps: ammo?.damageDieSteps});
}

export function replaceAmmoRangeModifier(source, target, value, modifiers, rangeMods = CONFIG.SWADE.rollModifiers.range.modifiers, penalties = {}) {
  const range = typeof value === "string" ? ammoRangeBands(value) : value;
  if (!range || !source || !target) return;
  const distance = attackDistance(source, target);
  if (!Number.isFinite(distance)) return;
  for (let i = modifiers.length - 1; i >= 0; i--) {
    if ([rangeMods.extreme, rangeMods.long, rangeMods.medium].includes(modifiers[i])) modifiers.splice(i, 1);
  }
  const band = distance > range.long ? "extreme" : distance > range.medium ? "long"
    : distance > range.short ? "medium" : "short";
  const mod = band === "short" ? null : rangeMods[band];
  const adjustment = penalties[band] || 0;
  if (adjustment) modifiers.push({...mod, label: mod?.label ?? "Short range", value: (mod?.value ?? 0) + adjustment});
  else if (mod) modifiers.push(mod);
}

function recordDefaultModifiers(source, target, skill, item, ranged, melee, additional, best) {
  if (!item || checkingTargets.has(item)) return;
  const penalties = ranged ? attachmentModifiers(item).penalties : {};
  const text = ranged && weaponRangeInput(item, getActionKey(item));
  const values = text && attackRange(item, getActionKey(item), text);
  const range = values?.length >= 3 ? {short: values[0], medium: values[1], long: values[2]} : null;
  if (range) replaceAmmoRangeModifier(source, target, range, additional, undefined, penalties);
  defaultsByItem.set(item, {source, target, skill, ranged, melee, additional, best, range, penalties});
}

function meleeAdvantages(actor, item, selectedTargets, modifiers) {
  const twoWeapons = wieldsTwoMeleeWeapons(actor);
  const armed = item ? isArmedForMelee(item)
    : actor.itemTypes?.weapon?.some(isArmedForMelee) || actor.itemTypes?.shield?.some(isArmedForMelee);
  if (!twoWeapons && !armed) return [];
  const counts = new Map(selectedTargets.map(token => [token.uuid, defenderWeaponCount(token.actor)]));
  const rules = [];
  const addRule = (label, value, matches, excludesDrop = false) => {
    const targets = new Set([...counts].filter(([, count]) => count !== null && matches(count)).map(([uuid]) => uuid));
    if (!targets.size) return;
    const primary = targets.has(selectedTargets[0].uuid);
    if (primary) {
      // The native dialog rebuilds the formula when a preset is added or toggled.
      modifiers.push({label, get value() { return excludesDrop && hasTheDrop(modifiers) ? 0 : value; }});
    }
    rules.push({label, value, targets, primary, excludesDrop});
  };
  if (twoWeapons) addRule("Two Weapons", 1, count => count <= 1);
  if (armed) addRule("Unarmed Defender", 2, count => count === 0, true);
  return rules;
}

function captureTrait(actor, skill, roll, modifiers, options) {
  const freeAttack = options.betterCombatFreeAttack;
  if (freeAttack) roll.options.betterCombatFreeAttack = freeAttack;
  adjustRecoil(modifiers, options.betterCombatRecoil);
  if (options.betterCombatIgnoreImprovised) {
    for (let i = modifiers.length - 1; i >= 0; i--) if (/improvised/i.test(modifiers[i].label) && Number(modifiers[i].value) < 0)
      modifiers.splice(i, 1);
  }
  const item = options.item;
  const defaults = item && defaultsByItem.get(item);
  if (defaults) defaultsByItem.delete(item);
  if (options.betterCombatSuppression && roll.terms[0]) {
    suppressionTerms.add(roll.terms[0]);
    const catalog = CONFIG.SWADE.rollModifiers.range.modifiers;
    const labels = new Set(["Short range", ...Object.values(catalog).flatMap(mod => [mod.label, localize(mod.label)])]);
    for (let i = modifiers.length - 1; i >= 0; i--) if (labels.has(modifiers[i].label)) modifiers.splice(i, 1);
    const band = options.betterCombatSuppression.band;
    const base = catalog[band];
    const adjustment = defaults?.penalties?.[band] ?? 0;
    const value = (base?.value ?? 0) + adjustment;
    if (value) modifiers.push({label: base ? localize(base.label) : "Short range", value});
    return;
  }
  if (options.suppressChat || (options.sbsResistance && !options.betterCombatPoweredResistance) || !roll.terms[0]) return;
  const rawFighting = !item && game.user.targets.size > 0 && !options.sbeRequest && !options.sbeOpposition && attackSkill(skill) === "fighting";
  if (!item && !rawFighting) return;
  const action = item ? getActionKey(item, options) : undefined;
  const offense = item && !options.betterCombatPoweredResistance && isOffensive(item, action);
  const equipment = equipmentData(item);
  if (!rawFighting && !offense && !equipment.powered) return;
  const selectedTargets = offense || rawFighting ? [...game.user.targets].filter(target => target.actor
    && (!target.document.hidden || game.user.isGM || target.document.isOwner)).map(target => target.document) : [];
  const activeTokens = !defaults?.source && !actor.token ? actor.getActiveTokens?.(false, true) : null;
  const sourceTokenUuid = (defaults?.source ?? actor.token ?? activeTokens?.find(token => token.object?.controlled) ?? activeTokens?.[0])?.uuid;
  const kind = rawFighting ? "melee" : offense ? attackKind(item, skill, action) : null;
  const trait = item?.system.actions?.additional?.[action]?.override || item?.system.actions?.trait;
  const skillId = attackSkill(skill, {includeAthletics: true})
    ?? (skill?.system?.swid === "unskilled-attempt" ? attackSkill({name: trait}, {includeAthletics: true}) : undefined);
  if (kind === "ranged") fantasyRange(actor, modifiers);
  if (kind === "melee") fantasyGangUp(defaults?.target ?? selectedTargets[0], modifiers);
  if (kind) globalThis.Hooks?.callAll?.("swadeBetterCombatAttackModifiers", {actor,item,action,kind,skillId,options}, modifiers);
  const berserk = !freeAttack && kind === "melee" && actor.statuses.has("berserk") &&
    !options.sbeRequest && !options.sbeOpposition && !options.sbeResponse && !options.sbeLingeringSource &&
    !["support", "test"].some(flag => options.effectFlags?.includes(flag));
  if (berserk) forceWildAttack(modifiers);
  const advantages = !freeAttack && kind === "melee" && skillId === "fighting" && selectedTargets.length && !options.sbeRequest
    && !options.sbeOpposition && !options.sbeResponse && !options.sbsResistance && !options.sbeLingeringSource
    && !["support", "test"].some(flag => options.effectFlags?.includes(flag))
    ? meleeAdvantages(actor, item, selectedTargets, modifiers) : [];
  if (rawFighting) {
    if (selectedTargets.length) sources.set(roll.terms[0], {id: foundry.utils.randomID(), actor, kind: "melee", fighting: true, reactionOnly: true,
      sourceTokenUuid, profiles: [], native: [], selectedTargets, advantages, berserk});
    return;
  }
  const event = kind ? "attack" : "action";
  const power = powerState(item, action, event);
  const includeAmmo = attackUsesAmmo(item, kind);
  const profiles = options.betterCombatProfiles ?? combatProfile(item, includeAmmo, event, action, power);
  const ammo = includeAmmo ? profiles.find(profile => profile.kind === "ammo") : null;
  const defaultMods = defaults ? new Set([...defaults.additional, ...Object.values(defaults.best)]) : null;
  const native = defaultMods ? modifiers.filter(mod => defaultMods.has(mod)) : [];
  sources.set(roll.terms[0], {id: foundry.utils.randomID(), actor, item, action, kind, profiles, defaults, native, freeAttack,
    berserk, meleeReach: kind === "melee" ? weaponMeleeReach(item, action) : null,
    reactionPosition: options.betterCombatReactionPosition, fantasyDoubleShot: options.fantasyDoubleShot,
    sound: kind && item?.type === "weapon" ? prepareAttackSound(item, action, options.rof, kind) : undefined,
    selectedTargets: kind ? selectedTargets : [], sourceTokenUuid, fighting: skillId === "fighting", skillId, advantages,
    vulnerable: options.betterCombatVulnerable,
    ranges: kind === "ranged" ? attackRange(item, action) : null,
    shotgun: kind === "ranged" ? shotgunDamage(item) : null,
    touchAttack: usesTouchAttack(item, action, options),
    automaticIllumination: usesAutomaticIllumination(roll), illuminationRelief: illuminationRelief(roll),
    rounds: options.betterCombatRounds ?? 0, rof: options.rof ?? 1, ammoCode: ammo?.code ?? null, ammoVariant: ammoVariant(ammo),
    packId: power.available ? power.pack.id : null, powerCost: power.available ? power.cost : 0,
    hitCost: power.available ? power.hitCost : 0, powerRequired: power.required, powerRules: power.rules,
    stunCharge: !!kind && stunChargeArmed(item, equipment, {...power, cost: power.cost || power.hitCost}),
    burnout: power.rules ? power.burnout
      : !!(!options.betterCombatPoweredResistance && power.active && !power.suspended && equipment.burnout !== false && ["fighting", "shooting"].includes(skillId))});
}

function targetNumbers(source, roll, maneuvers) {
  const {defaults, native, item, kind, meleeReach} = source;
  if (!source.selectedTargets.length) return [];
  const available = [...roll.modifiers];
  const applied = native.map(candidate => {
    const index = available.findIndex(mod => compareMods(mod, candidate));
    return index < 0 ? null : available.splice(index, 1)[0];
  }).filter(Boolean);
  const ignored = applied.filter(mod => mod.ignore).map(mod => localize(mod.label));
  const included = sumMods(applied.filter(mod => !mod.ignore));
  const vision = source.illuminationRelief;
  const applyVision = vision && roll.modifiers.some(mod => !mod.ignore && compareMods(mod, vision.modifier));
  const advantages = source.advantages.filter(rule => !rule.excludesDrop || !maneuvers.includes("theDrop"))
    .map(rule => ({...rule, applied: rule.primary && roll.modifiers.some(mod => !mod.ignore && compareMods(mod, rule))}));
  const origin = defaults?.source ?? resolve(source.sourceTokenUuid);
  const footprints = meleeReach != null ? new WeakMap() : undefined;
  return source.selectedTargets.map(token => {
    let adjustment = included;
    if (defaults && defaults.target?.uuid !== token.uuid) {
      let current;
      checkingTargets.add(item);
      try { current = game.swade.util.getDefaultAttackModifiers(defaults.source, token, item, defaults.ranged, defaults.melee); }
      finally { checkingTargets.delete(item); }
      const mountedHeight = game.modules?.get("swade-better-mounts")?.api?.mountedMeleeModifier?.(
        defaults.source, token, item, defaults.ranged, defaults.melee);
      if (mountedHeight) current.additionalMods.push(mountedHeight);
      if (defaults.range) replaceAmmoRangeModifier(defaults.source, token, defaults.range, current.additionalMods, undefined, defaults.penalties);
      // Automatic illumination already accounts for all targets in the shared roll.
      const best = Object.entries(current.bestNonStackingMods)
        .filter(([key]) => key !== "bestIllumination" || !source.automaticIllumination)
        .map(([, mod]) => mod).filter(Boolean);
      const candidates = [...current.additionalMods, ...best];
      if (kind === "ranged") fantasyRange(source.actor, candidates);
      if (kind === "melee") fantasyGangUp(token, candidates);
      game.modules?.get("swade-better-effects")?.api?.filterSuppressedModifiers?.(source.actor, candidates);
      adjustment = sumMods(candidates
        .filter(mod => !mod.ignore && !ignored.includes(localize(mod.label))));
    }
    const fantasy = game.modules?.get("swade-better-setting")?.api;
    const useParry = kind === "melee" || kind === "ranged" && fantasy?.fantasyMissileParry?.(token, origin, item);
    const parry = useParry ? fantasy?.fantasyParry?.(token, reachDistance) ?? 0 : 0;
    const defense = {adjustment:0};
    globalThis.Hooks?.callAll?.("swadeBetterCombatTargetDefense", {origin,target:token,item,kind,meleeReach,useParry}, defense);
    const base = (useParry ? Number(token.actor.system.stats?.parry?.value ?? 4) + parry : 4) + defense.adjustment;
    const band = kind === "ranged" ? measuredRangeBand(origin, token, source.ranges) : undefined;
    const distance = footprints && origin ? reachDistance(origin, token, undefined, source.reactionPosition, footprints) : undefined;
    const outOfReach = Number.isFinite(distance) && distance > meleeReach + 1;
    const equipmentAdjustment = advantages.reduce((total, rule) => {
      const targetBonus = (!rule.primary || rule.applied) && rule.targets.has(token.uuid);
      return total + (Number(rule.applied) - Number(targetBonus)) * rule.value;
    }, 0);
    return {uuid: token.uuid, name: token.name, tn: base + included - adjustment
      + equipmentAdjustment - (applyVision ? vision.targets.get(token.uuid) ?? 0 : 0),
      ...(band ? {band} : {}), ...(outOfReach ? {outOfReach} : {})};
  });
}

export function attackRollShots(message, data = message.getFlag?.(MODULE_ID, "attack"), {skillIndices = false} = {}) {
  const roll = message.significantRoll;
  if (!Number.isFinite(roll?.total)) return () => [];
  const pool = roll.terms?.[0];
  const bonus = roll.total - (pool?.rolls ? pool.total : roll.total) + rollAdjustment(message);
  const entries = pool?.rolls?.map((die, shot) => ({total: die.total, shot}))
    .filter(({shot}) => pool.results[shot]?.active && !pool.results[shot]?.discarded) ?? [{total: roll.total, shot: 0}];
  const groupByTarget = data?.targets?.length && (data.targets.some(target => target.skillDice)
    || data.kind === "ranged" && data.rof > 1 && data.targets.length > 1);
  const dice = (skillIndices || groupByTarget) && pool?.rolls?.every(child => Array.isArray(child.dice)) ? attackDice(roll) : [];
  const replaced = replacedSkillDie(roll, dice);
  const skillShot = shot => dice[shot]?.wild && replaced >= 0 ? replaced : shot;
  let grouped;
  if (groupByTarget) {
    const bySkill = new Map(entries.map(entry => [skillShot(entry.shot), entry]));
    grouped = new Map([...assignedSkillDice(data, dice)].map(([uuid, indices]) =>
      [uuid, indices.map(index => bySkill.get(index)).filter(Boolean).sort((a, b) => a.shot - b.shot)]));
  }
  return (target, adjustment = 0, tn = target?.tn ?? 4, critical = roll.isCritfail) => {
    const shots = grouped?.get(target?.uuid) ?? entries;
    return shots.map(({total, shot}) => {
      const margin = total + bonus + adjustment - tn;
      const raises = critical ? 0 : Math.max(0, Math.floor(margin / 4));
      return {shot, skillShot: skillShot(shot), hit: !critical && margin >= 0, raise: raises > 0, raises};
    });
  };
}

export function attackHitEvaluator(message, data) {
  const roll = message.significantRoll;
  const critical = message.isCritfail ?? roll?.isCritfail;
  const shotsFor = attackRollShots(message, data, {skillIndices: true});
  return (row, adjustment = 0, tn = row?.tn) => {
    if (row?.outOfReach) return [];
    if (row?.accidentalHits?.length)
      return row.accidentalHits.map(shot => ({shot, skillShot: shot, hit: true, raise: false}));
    if (!Number.isFinite(tn) || critical) return [];
    return shotsFor(row, adjustment, tn, false).filter(shot => shot.hit);
  };
}

export function attackOutcome(message, token, adjustment = 0, targetNumber) {
  const data = message.getFlag?.(MODULE_ID, "attack");
  const target = data?.targets?.find(target => target.uuid === token.uuid);
  const accidental = target?.accidentalHits;
  if (accidental?.length) return {hit: true, raise: false, shots: accidental.map(shot => ({shot, hit: true, raise: false}))};
  if (data?.suppression) {
    const result = message.getFlag(MODULE_ID, "suppression");
    const hit = !!result?.selected?.includes(token.uuid);
    return {hit, raise: false, shots: hit ? [{shot: 0, hit, raise: false}] : []};
  }
  const tn = targetNumber ?? target?.tn;
  if (!Number.isFinite(tn) || !Number.isFinite(message.significantRoll?.total)) return null;
  const shots = attackHitEvaluator(message, data)(target, adjustment, tn)
    .map(({shot, hit, raise}) => ({shot, hit, raise}));
  return {hit: shots.length > 0, raise: shots.some(shot => shot.raise), shots};
}

export function successfulAttack(attack, roll, data = {}) {
  const message = {significantRoll: roll, flags: data.flags, speaker: data.speaker,
    getFlag: (module, key) => module === MODULE_ID && key === "attack" ? attack : data.flags?.[module]?.[key]};
  const called = calledShotFor(message);
  const hitsFor = attackHitEvaluator(message, attack);
  if (Number.isFinite(called?.targetNumber))
    return hitsFor(attack.targets?.find(row => row.uuid === called.tokenUuid), 0, called.targetNumber).length > 0;
  if (!attack.targets?.length) return hitsFor(undefined, 0, roll.targetNumber ?? 4).length > 0;
  const effects = game.modules?.get("swade-better-effects")?.api;
  const context = effects?.getRollContext?.(message);
  return attack.targets.some(row => {
    const token = context && context.traitTargetUuid !== row.uuid && effects.traitAdjustment && resolve(row.uuid);
    const adjustment = token ? effects.traitAdjustment(context, token).value - (context.traitApplied ?? 0) : 0;
    return hitsFor(row, adjustment).length > 0;
  });
}

export function installAttacks(openReload) {
  Hooks.on("renderApplicationV2", (app, root) => {
    if (app instanceof game.swade.RollDialog && sources.get(app.ctx.roll.terms[0])?.berserk) {
      const index = app.modifiers.findIndex(isWildAttackModifier);
      const checkbox = root.querySelector(`input[name="modifiers.${index}.active"]`);
      if (checkbox) {
        checkbox.setAttribute("aria-disabled", "true");
        checkbox.addEventListener("click", event => event.preventDefault());
      }
    }
    if (app instanceof game.swade.RollDialog && app.ctx.roll.options.betterCombatFreeAttack) {
      const map = root.querySelector('input[name="map"][value="0"]');
      if (map) {
        map.checked = true;
        map.closest("fieldset").style.display = "none";
      }
      for (const control of root.querySelectorAll('.presets, button.submit-roll[name="extra"]')) control.style.display = "none";
    }
    if (app instanceof game.swade.RollDialog && suppressionTerms.has(app.ctx.roll.terms[0])) {
      // The combined card uses the world's selected roll mode for every target.
      const mode = root.querySelector("#messageMode");
      if (mode) mode.disabled = true;
      const group = root.querySelector('button.submit-roll[name="extra"]');
      if (group) group.hidden = true;
    }
    if (!(app instanceof game.swade.RollDialog) || !app.isDamageRoll || root.querySelector(".better-combat-heavy-weapon")) return;
    const fields = root.querySelector("fieldset.formula");
    if (!fields) return;
    const damage = app.ctx.roll.terms[0]?.options?.[MODULE_ID]?.damage;
    const extra = app.form?.querySelector('button.submit-roll[name="extra"]');
    const primary = app.form?.querySelector('button.submit-roll:not([name="extra"])');
    if (damage?.suppression) extra?.remove();
    else if (extra && primary && damage?.profiles?.some(profile => profile.raiseDie)) {
      extra.addEventListener("click", event => {
        event.preventDefault();
        const label = bonusDamageLabel();
        if (!app.modifiers.some(mod => !mod.ignore && [label, "SWADE.BonusDamage"].includes(mod.label))) {
          app.modifiers.push({label, value: bonusDamageFormula(app.ctx.item, damage.profiles)});
        }
        app.form.requestSubmit(primary);
      });
    }
    const label = document.createElement("label");
    label.className = "better-combat-toggle better-combat-heavy-weapon";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = !!app.ctx.isHeavyWeapon;
    checkbox.addEventListener("change", () => { app.ctx.isHeavyWeapon = checkbox.checked; });
    label.append(checkbox, game.i18n.localize("SWADE.HeavyWeapon"));
    fields.after(label);
  });
  const actor = CONFIG.Actor.documentClass.prototype;
  for (const method of ["rollSkill", "rollAttribute"]) {
    wrapMethod(actor, method, async function (original, trait, options = {}, ...args) {
      const item = options.item;
      if (!item || Object.hasOwn(options, "betterCombatRounds")) return original(trait, options, ...args);
      const data = equipmentData(item);
      const action = getActionKey(item, options);
      const resistance = item.system.actions?.additional?.[action]?.type === "resist" || options.sbsResistance;
      if (resistance) {
        if (!powerState(item, action).required) return original(trait, options, ...args);
      }
      const skill = method === "rollSkill" ? args[0] ?? this.items.get(trait) : null;
      const kind = !resistance && isOffensive(item, action) ? attackKind(item, skill, action) : null;
      const weaponAction = item.system.actions?.additional?.[action];
      const rof = Number(options.rof ?? weaponAction?.dice);
      if (item.type === "weapon" && kind === "ranged" && rof > 1) {
        const traitName = weaponAction?.override || item.system.actions?.trait;
        if ((attackSkill(skill) ?? attackSkill({name: traitName})) === "shooting") {
          const source = actingToken(this);
          options = withRecoil({...options, rof}, stationaryRecoil(source, attachmentModifiers(item).recoil), weaponAction);
        }
      }
      const event = kind ? "attack" : "action";
      if (options.suppressChat) return powerState(item, action, event).allowed ? original(trait, options, ...args) : null;
      const host = mountParent(item);
      const held = item.system.equipStatus;
      if (kind && host && held <= CONFIG.SWADE.CONST.EQUIP_STATE.CARRIED) {
        ui.notifications.warn(`${host.name} must be equipped to use ${item.name}.`);
        return null;
      }
      const {blocked, penalty, vulnerable} = weaponPosition(item, this, kind, Array.from(game.user.targets ?? [], target => target.document));
      if (blocked) {
        ui.notifications.warn(`${item.name} cannot be fired at an adjacent target.`);
        return null;
      }
      const ignoreImprovised = item.type === "weapon" && item.system.isRanged && kind === "melee"
        && hasCombatEdge(this, "close-quarters-combat");
      if (penalty || vulnerable || ignoreImprovised) options = {...options, betterCombatVulnerable: vulnerable,
        betterCombatIgnoreImprovised: ignoreImprovised, additionalMods: [...options.additionalMods ?? [],
          ...(penalty ? [{label: "Oversized Weapon", value: penalty}] : [])]};
      const roll = config => withItemAction(item, action, () => {
        // SWADE applies default attack modifiers only to its Weapon document type.
        if (item.type !== "shield" || !kind || !skill) return original(trait, config, ...args);
        const source = actingToken(this);
        const target = game.user.targets.first()?.document;
        const ranged = kind === "ranged", melee = kind === "melee";
        const {additionalMods, bestNonStackingMods} = game.swade.util.getDefaultAttackModifiers(source, target, item, ranged, melee);
        Hooks.call("swadeCalculateDefaultAttackMods", source, target, skill, item, ranged, melee, additionalMods, bestNonStackingMods);
        const native = [...additionalMods, ...Object.values(bestNonStackingMods).filter(Boolean)];
        return original(trait, {...config, additionalMods: [...config.additionalMods ?? [], ...native]}, ...args);
      });
      if (!usesBetterCombatAmmo(item) && !data.powered) return roll(options);
      const includeAmmo = attackUsesAmmo(item, kind);
      const rounds = includeAmmo ? ammoCost(item, action, kind === "ranged" ? options.rof : 1) : 0;
      const power = powerState(item, action, event);
      if (!canUse(item, action, {event, power})) return null;
      if (openRolls.has(item)) { ui.notifications.warn(`${item.name} already has a roll in progress.`); return null; }
      openRolls.add(item);
      try {
        if (rounds && !await loadAttackAmmo(item, rounds)) {
          ui.notifications.warn(`${item.name} needs ${rounds} loaded round(s).`);
          void playWeaponSound(item, "dry");
          void openReload(item).catch(report);
          return null;
        }
        const profiles = combatProfile(item, includeAmmo, event, action, power);
        const boost = poweredRollChanges(power.rules);
        const mods = [...options.additionalMods ?? []];
        const added = profiles.filter(profile => profile.attack).map(profile => ({label: profile.name, value: profile.attack}));
        const effectFlags = [...options.effectFlags ?? [], ...profiles.flatMap(profile => profile.flags), ...boost.flags];
        mods.push(...added, ...boost.mods);
        return await roll({...options, sbsTargetingAction: action, additionalMods: mods, effectFlags,
          betterCombatProfiles: profiles, betterCombatRounds: rounds, betterCombatPoweredResistance: resistance});
      } finally { openRolls.delete(item); }
    });
  }
  Hooks.on("swadeCalculateDefaultAttackMods", recordDefaultModifiers);
  Hooks.on("swadePreRollSkill", captureTrait);
  Hooks.on("swadePreRollAttribute", (actor, _attribute, roll, modifiers, options) => captureTrait(actor, null, roll, modifiers, options));
  wrapMethod(CONFIG.Dice.TraitRoll.prototype, "toMessage", async function (original, data = {}, options = {}) {
    if (suppressionTerms.has(this.terms[0])) return undefined;
    const source = sources.get(this.terms[0]);
    const saved = data.flags?.[MODULE_ID]?.attack;
    if (!source && !saved) return original(data, options);
    const castingRate = this.terms[0]?.options?.sbpPowerCast?.rateOfFire;
    const maneuvers = source && (source.freeAttack ? [] : selectedManeuvers(this, source.kind === "melee"));
    const attack = source ? {id: source.id, itemUuid: source.item?.uuid, action: source.action, kind: source.kind, profiles: source.profiles,
      ranges: source.ranges, shotgun: source.shotgun, skillId: source.skillId, rof: castingRate ?? source.rof,
      fighting: source.fighting, sourceTokenUuid: source.sourceTokenUuid, reactionOnly: source.reactionOnly, touchAttack: source.touchAttack,
      ...(source.berserk && {berserk: true}),
      ...(source.meleeReach != null && {meleeReach: source.meleeReach}),
      ...(source.freeAttack && {freeAttack: source.freeAttack}),
      targets: targetNumbers(source, this, maneuvers), maneuvers,
      rounds: source.rounds, ammoCode: source.ammoCode, ammoVariant: source.ammoVariant, packId: source.packId, powerCost: source.powerCost,
      hitCost: source.hitCost, powerRequired: source.powerRequired, powerRules: source.powerRules, burnout: source.burnout, stunCharge: source.stunCharge} : {...saved};
    const payload = () => foundry.utils.mergeObject(data, {flags: {[MODULE_ID]: {attack}}}, {inplace: false});
    if (options.create === false) return original(payload(), options);
    if (source?.freeAttack && !this.rerollMode && !await verifyFreeAttack(source.freeAttack, source.item)) {
      ui.notifications.warn(t(`${MODULE_ID}.Reactions.Unavailable`));
      return null;
    }
    // Validate and spend resources before publishing a successful roll.
    if (source?.fantasyDoubleShot && !this.rerollMode && !await source.fantasyDoubleShot()) {
      ui.notifications.warn(game.i18n.localize("swade-better-setting.Fantasy.UseFailed"));
      return null;
    }
    const hit = !!attack.hitCost && successfulAttack(attack, this, data);
    const item = source?.item ?? resolve(attack.itemUuid);
    attack.burnedOut = await commitAttack(item, attack, this, {hit}) ?? null;
    if (attack.hitCost) {
      attack.stunOnHit ??= attack.stunCharge;
      attack.stunCharge = attack.powerPaidOnHit && attack.stunOnHit;
    }
    if (!this.rerollMode && source?.kind && item?.actor && item.isOwner && item.type === "weapon")
      void playAttackSound(item, source.action, source.rof, source.kind, source.sound);
    const message = await original(payload(), options);
    if (message && source?.vulnerable && !this.rerollMode) await exposeRangedAttacker(source.actor).catch(report);
    if (message && source?.actor.isOwner && attack.maneuvers.includes("wildAttack") && !source.actor.statuses.has("wild-attack")) {
      await source.actor.toggleStatusEffect("vulnerable", {active: true});
    }
    return message;
  });
  Hooks.on("preCreateChatMessage", message => {
    const attack = message.getFlag(MODULE_ID, "attack");
    const damage = message.getFlag(MODULE_ID, "damage");
    const targets = (message.flags?.["swade-better-called-shots"]?.shot || attack?.reactionOnly ? null : attack?.targets) ?? damage?.targets;
    if (targets?.length) message.updateSource({"flags.swade.targets": targets.map(({uuid, name}) => ({uuid, name}))});
  });

  wrapMethod(CONFIG.Item.documentClass.prototype, "rollDamage", async function (original, options = {}) {
    const linked = options.betterCombatAttack;
    if (linked?.touchAttack && !options.betterCombatAllowTouchDamage) {
      if (!options.suppressChat) ui.notifications.warn("A Touch Attack does not deal ordinary weapon damage.");
      return null;
    }
    const action = getActionKey(this, options, "damage");
    const expected = powerState(this, action, "damage");
    const boost = poweredRollChanges(expected.rules);
    const profiles = damageRollProfiles(this, action, linked);
    if (!linked && !canUse(this, action, {event: "damage", notify: !options.suppressChat})) return null;
    if (linked && !linkedDamageAllowed(this, action, profiles)) {
      ui.notifications.warn("The required power pack was unavailable for this attack.");
      return null;
    }
    const configured = {...damageOptions(this, options, profiles)};
    const usable = this.type === "weapon" ? usableDamageEffects(this) : [];
    if (usable.length) {
      configured.additionalMods = [...configured.additionalMods ?? [], ...usable.filter(effect => effect.bonus)
        .map(effect => ({label: effect.name.replace(/[\[\]]/g, ""), value: String(effect.bonus)}))];
      configured.effectFlags = [...new Set([...configured.effectFlags ?? [], ...usable.flatMap(effect => effect.flags)])];
    }
    const base = weaponDamageFormula(this, options, profiles);
    if (base) configured.dmgOverride = base;
    if (boost.damage.length) configured.dmgOverride = poweredDamageFormula(base, boost);
    if (boost.ap) configured.ap = Math.max(0, (configured.ap ?? this.system.ap ?? 0) + boost.ap);
    if (boost.heavy) configured.isHeavyWeapon = true;
    if (boost.flags.length) configured.effectFlags = [...configured.effectFlags ?? [], ...boost.flags];
    const sourceFlags = [...profiles.flatMap(profile => profile.flags ?? []), ...usable.flatMap(effect => effect.flags), ...boost.flags];
    const inferred = globalThis.game?.modules?.get("swade-better-effects")?.api?.inferredDamageFlags?.(sourceFlags, this.flags?.["swade-better-effects"]?.excludedTags);
    if (inferred?.length) configured.effectFlags = [...new Set([...configured.effectFlags ?? [], ...inferred])];
    if (boost.raiseDie) profiles.unshift({kind: "powered-action", name: "Powered Action", raiseDie: boost.raiseDie, ap: 0, flags: []});
    const raiseFormula = bonusDamageFormula(this, profiles);
    if (options.betterCombatRaise && !linked?.suppression)
      configured.additionalMods = [...configured.additionalMods ?? [], {label: bonusDamageLabel(), value: raiseFormula}];
    const shot = options["swade-better-called-shots"];
    if (shot?.raisedAttack) configured["swade-better-called-shots"] = {...shot, raiseFormula};
    const committing = !options.suppressChat || options.betterCombatAutoDamage;
    const spends = committing && (!linked?.powerApplied || expected.actionCost)
      && (expected.cost || expected.rules && expected.burnout) && expected.available && this.actor && this.isOwner;
    const guard = committing && !spends && (expected.rules?.length
      || expected.required && (!linked || !linked.powerPaidOnHit && !linked.powerCost && !linked.powerApplied));
    const stunCharge = !!linked?.stunCharge || !expected.rules && !!spends && stunChargeArmed(this, equipmentData(this), expected);
    if (spends && openDamageRolls.has(this)) {
      ui.notifications.warn(`${this.name} already has a damage roll in progress.`);
      return null;
    }
    if (spends) openDamageRolls.add(this);
    let committed;
    const spend = spends || guard ? () => committed ??= (spends
      ? spendPower(this, action, {event: "damage", expected})
      : Promise.resolve().then(() => {
        const current = powerState(this, action, "damage");
        if (!current.allowed || current.pack?.id !== expected.pack?.id || expected.rules?.length && !current.available)
          throw new Error(`${this.name} needs the same charged power pack to finish this roll.`);
      })) : null;
    try {
      const roll = await original({...configured, betterCombatDamage: {itemUuid: this.uuid, profiles,
        suppression: !!linked?.suppression,
        ...(linked?.meleeReach != null && {meleeReach: linked.meleeReach}),
        attackId: linked?.id ?? options.betterCombatAttackId, sourceTokenUuid: linked?.sourceTokenUuid,
        flags: configured.effectFlags, stunCharge, powerRules: expected.rules,
        targets: options.betterCombatTargets ?? linked?.targets}, betterCombatSpendPower: spend});
      if (roll && options.betterCombatAutoDamage) {
        const globalAP = (this.actor?.system.stats?.globalMods?.ap ?? []).reduce((total, mod) => total + Number(mod.value), 0);
        roll.ap = Math.max(0, Number(configured.ap ?? this.system.ap ?? 0) + globalAP);
        roll.isHeavyWeapon = !!(this.system.isHeavyWeapon || configured.isHeavyWeapon);
        await roll.evaluate({allowInteractive: false});
      }
      if (roll) await spend?.();
      return roll;
    } finally { if (spends) openDamageRolls.delete(this); }
  });
  Hooks.on("swadeRollDamage", (_actor, _item, roll, modifiers, options) => {
    const damage = options.betterCombatDamage;
    if (!damage || !roll.terms[0]) return;
    roll.terms[0].options[MODULE_ID] = {damage};
    const directDamage = options.betterCombatAutoDamage && !options.sbeInlineTargetUuid;
    if (options.betterCombatSpendPower) damagePowerUses.set(roll.terms[0], options.betterCombatSpendPower);
    if (options.sbeInlineTargetUuid || options["swade-better-called-shots"] || !damage.targets?.length) return;
    const current = game.user.targets.first()?.document;
    const target = resolve(damage.targets[0].uuid);
    if (target && current?.uuid !== target.uuid) {
      const replaced = new Set(current?.actor?.system.stats?.globalMods.targetDamage ?? []);
      for (let index = modifiers.length - 1; index >= 0; index--) if (replaced.has(modifiers[index])) modifiers.splice(index, 1);
      modifiers.push(...target.actor.system.stats?.globalMods.targetDamage ?? []);
    }
    if (directDamage) {
      autoDamageBaseTerms.set(roll.terms[0], roll.terms.length);
      for (let index = modifiers.length - 1; index >= 0; index--) {
        const mod = modifiers[index];
        const value = String(mod.value ?? "").trim();
        if (!value || mod.ignore) modifiers.splice(index, 1);
        else if (!/^[-+@]/.test(value)) modifiers[index] = {...mod, value: "+" + value};
      }
    }
  });
  wrapMethod(CONFIG.Dice.DamageRoll, "fromTerms", function (original, terms, ...args) {
    const offset = autoDamageBaseTerms.get(terms[0]);
    const first = terms[offset];
    const {OperatorTerm, NumericTerm} = foundry.dice.terms;
    if (first && !(first instanceof OperatorTerm)) {
      const negative = first instanceof NumericTerm && first.number < 0;
      const term = negative ? new NumericTerm({number: -first.number, options: first.options}) : first;
      terms = [...terms.slice(0, offset), new OperatorTerm({operator: negative ? "-" : "+"}), term, ...terms.slice(offset + 1)];
    }
    return original(terms, ...args);
  });
  wrapMethod(CONFIG.Dice.DamageRoll.prototype, "toMessage", async function (original, data = {}, options = {}) {
    if (options.create !== false && !this.rerollMode) await damagePowerUses.get(this.terms[0])?.();
    const damage = this.terms[0]?.options?.[MODULE_ID]?.damage;
    return original(damage ? foundry.utils.mergeObject(data, {flags: {[MODULE_ID]: {damage}}}, {inplace: false}) : data, options);
  });

  const macroAction = async (item, action, execute) => {
    if (isAttachmentToggle(action)) return toggleAttachment(item, action);
    if (isGearToggle(item, action)) {
      await toggleGear(item);
      return null;
    }
    const variant = item?.system.actions?.additional?.[action];
    if (variant?.uuid === aimMacroUuid) {
      const macro = await foundry.utils.fromUuid(aimMacroUuid).catch(() => null);
      return macro?.canExecute ? execute() : aim(item.actor);
    }
    if (variant?.uuid === suppressionMacroUuid) {
      const macro = await foundry.utils.fromUuid(suppressionMacroUuid).catch(() => null);
      return macro?.canExecute ? execute() : suppressiveFire(item.actor, item.type === "weapon" ? {weapon: item} : {});
    }
    if (usesStunCharge(variant)) {
      await runStunChargeMacro({item, action}).catch(report);
      return null;
    }
    if (variant?.type !== "macro" || !equipmentData(item).powered) return execute();
    if (!canUse(item, action)) return null;
    const expected = powerState(item, action);
    if (!expected.cost && !expected.rules?.length) return execute();
    const macro = variant.uuid && await foundry.utils.fromUuid(variant.uuid);
    if (!macro || macro.canExecute === false || variant.macroActor === "target" && !game.user.targets.size) return execute();
    if (runningMacros.has(item)) {
      ui.notifications.warn(`${item.name} already has an action in progress.`);
      return null;
    }
    if (!expected.allowed) {
      canUse(item, action);
      return null;
    }
    runningMacros.add(item);
    try {
      const result = await execute();
      await spendPower(item, action, {expected});
      if (expected.rules?.length) {
        const source = item.actor?.token ?? item.actor?.getActiveTokens?.(false, true).find(token => token.object?.controlled)
          ?? item.actor?.getActiveTokens?.(false, true)[0];
        await runPoweredBehaviors(expected.rules, {item, source, target: game.user.targets.first()?.document}).catch(report);
      }
      return result;
    } finally { runningMacros.delete(item); }
  };
  const openIfBlocked = (item, action) => {
    if (!usesBetterCombatAmmo(item)) return false;
    const variant = item.system.actions?.additional?.[action];
    if (action !== "formula" && variant?.type !== "trait") return false;
    if (item.canExpendResources(variant?.resourcesUsed ?? 1)) return false;
    if (powerState(item, action).allowed) void playWeaponSound(item, "dry");
    void openReload(item).catch(report);
    return true;
  };
  wrapMethod(game.swade.itemChatCardHelper, "handleFormulaAction", (original, item, ...args) =>
    openIfBlocked(item, "formula") ? null : original(item, ...args));
  wrapMethod(game.swade.itemChatCardHelper, "handleAdditionalActions", (original, item, actor, action, ...args) =>
    openIfBlocked(item, action) ? null : macroAction(item, action,
      () => withItemAction(item, action, () => original(item, actor, action, ...args))));
  const itemCard = CONFIG.ChatMessage.dataModels.itemCard.prototype;
  wrapMethod(itemCard, "_hideMacroButtons", async function (original, html) {
    const group = html.querySelector(".card-buttons.macros");
    const buttons = this._item?.isOwner && Array.from(group?.querySelectorAll("button[data-action]") ?? [])
      .filter(button => isAttachmentToggle(button.dataset.action) || isGearToggle(this._item, button.dataset.action)
        || [aimMacroUuid, suppressionMacroUuid].includes(this._item.system.actions?.additional?.[button.dataset.action]?.uuid));
    if (!buttons?.length) return original(html);
    const container = group.parentElement, next = group.nextSibling;
    // SWADE filters out macro buttons without a Macro document. Equipment toggles are built-in actions.
    for (const button of buttons) button.remove();
    await original(html);
    if (!group.parentElement) {
      group.querySelectorAll("button").forEach(button => button.remove());
      container.insertBefore(group, next);
    }
    group.append(...buttons);
  });
  wrapMethod(itemCard, "_handleButtonClick", function (original, event, button, ...args) {
    const item = this._item, action = button.dataset.action;
    if (isAttachmentToggle(action) || isGearToggle(item, action)) {
      event.preventDefault();
      const toggle = isGearToggle(item, action) ? toggleGear(item) : toggleAttachment(item, action);
      return toggle.then(() => ui.chat.updateMessage(this.parent, false)).catch(report);
    }
    if (openIfBlocked(item, action)) return null;
    return macroAction(item, action, () => withItemAction(item, action, () => original(event, button, ...args)));
  });
}

export function attackDamageOptions(message, {action = "damage", raise = false, token, item = attackSource(message)} = {}) {
  if (!item?.isOwner) return null;
  const variant = item.system.actions?.additional?.[action];
  const formula = variant?.type === "damage" && variant.override || item.system.damage;
  const attack = message.getFlag(MODULE_ID, "attack") ?? {profiles: []};
  if (attack.touchAttack) return null;
  const profiles = damageRollProfiles(item, action, attack);
  if (!linkedDamageAllowed(item, action, profiles)) return null;
  const mods = maneuverDamageModifiers(message, item.actor);
  const base = game.swade.itemChatCardHelper.getDamageMod(item);
  if (base) mods.push(base);
  if (variant?.modifier) mods.push({label: variant.name, value: variant.modifier});
  const targets = token ? [token] : tokensFor(message);
  if (!weaponDamageFormula(item, {dmgOverride: formula, betterCombatAttack: attack,
    betterCombatTargets: targets, sbsTargetingAction: action}, profiles)?.trim()) return null;
  return {item, options: {additionalMods: mods, dmgOverride: formula, ap: variant?.ap, isHeavyWeapon: variant?.isHeavyWeapon,
    flavour: variant?.name, sbsTargetingAction: action, betterCombatAttack: attack, betterCombatRaise: raise,
    betterCombatAttackId: attack.id ?? message.id,
    betterCombatTargets: targets.map(({uuid, name}) => ({uuid, name}))}};
}

export async function rollAttackDamage(message, options) {
  const result = attackDamageOptions(message, options);
  return result?.item.rollDamage(result.options);
}

export function renderAttack(message, html) {
  const attack = message.getFlag(MODULE_ID, "attack");
  if (!attack || attack.reactionOnly || message.isContentVisible === false) return;
  const card = html.querySelector(".swade-roll-message");
  if (!card) return;
  if (attack.burnedOut && !card.querySelector(".better-combat-burnout")) {
    const outcome = document.createElement("p");
    outcome.className = "better-combat-burnout";
    outcome.textContent = `${attack.burnedOut} burned out. Replacing it takes an action.`;
    card.append(outcome);
  }
  if (!attack.kind || card.querySelector(".better-combat-targets")) return;
  if (message.flags?.["swade-better-called-shots"]?.shot || game.modules.get("swade-better-effects")?.api?.managesAttackRows?.(message)) return;
  const tokens = tokensFor(message);
  if (!tokens.length) return;
  const section = document.createElement("section");
  section.className = "better-combat-targets";
  const item = attackSource(message);
  const targetData = new Map(attack.targets?.map(target => [target.uuid, target]));
  const hitsFor = attackHitEvaluator(message, attack);
  const applied = new Set(message.flags?.[MODULE_ID]?.automaticDamage?.map(result => `${result.uuid}:${result.shot}`));
  const byRange = attack.kind === "ranged" && (attack.shotgun
    || attack.profiles?.some(profile => profile.kind === "ammo" && typeof profile.damageOverride === "object"));
  const rangeActions = byRange ? new Map() : null;
  const actions = item?.isOwner ? [["damage", "Roll damage"], ...Object.entries(item.system.actions?.additional ?? {})
    .filter(([, action]) => action.type === "damage").map(([key, action]) => [key, action.name])]
    .filter(([action]) => byRange || attackDamageOptions(message, {action, item, token: tokens[0]})) : [];
  for (const token of tokens) {
    if (token.hidden && !game.user.isGM && !token.isOwner) continue;
    const target = targetData.get(token.uuid);
    if (!Number.isFinite(target?.tn) && !target?.accidentalHits?.length) continue;
    const {band} = target;
    const hits = hitsFor(target);
    const row = document.createElement("div");
    row.textContent = `${token.name} · ${target.outOfReach ? t(`${MODULE_ID}.OutOfReach`) : hits.some(shot => shot.raise) ? "Raise" : hits.length ? "Hit" : "Miss"}`;
    const shots = target.outOfReach ? [] : hits.length ? hits.filter(shot => !applied.has(`${token.uuid}:${shot.shot}`)) : [{raise: false}];
    let available = actions;
    if (rangeActions) {
      const key = band ?? token.uuid;
      available = rangeActions.get(key) ?? actions.filter(([action]) => attackDamageOptions(message, {action, item, token}));
      rangeActions.set(key, available);
    }
    for (const [action, label] of available) {
      for (const shot of shots) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = hits.length > 1 ? `${label} · Hit ${shot.shot + 1}` : label;
        button.addEventListener("click", async () => {
          button.disabled = true;
          try { await rollAttackDamage(message, {token, action, raise: shot.raise}); }
          catch (error) { report(error); }
          finally { button.disabled = false; }
        });
        row.append(button);
      }
    }
    section.append(row);
  }
  if (section.children.length) card.append(section);
}
