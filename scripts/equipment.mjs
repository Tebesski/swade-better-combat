import {MODULE_ID, attackSkill, combatActionTaken, hasCombatEdge, isAttackWeapon, report, wrapMethod} from "./shared.mjs";
import {addChassisSkillModifiers, applyAttachments, attachedItems, chassisCarryMultiplier, mountParent, requiresTwoHands} from "./attachments.mjs";
import {chassisConfig, chassisExpiry, chassisMod, chassisOperating, chassisPowerUnit} from "./chassis.mjs";
import {playBurnoutSound, playPoweredSounds, playWeaponSound} from "./weapon-sfx.mjs";
import {legacyPoweredActions, poweredActionAvailability, poweredRollChanges, selectPoweredActions} from "./powered-actions.mjs";
import {addRunningReloadPenalty, approveRunningReload, requiresRunningReload} from "./running-reload.mjs";
import {shotgunDefaults, supplyDamageOverride} from "./range-damage.mjs";
import {applyShotToMagazine, magazineNames, shotOverrides} from "./magazine-profile.mjs";
import {ChargeDeadlines} from "./charge-deadlines.mjs";
import {parseReach} from "./targeting-range.mjs";
import {ammoBehaviors} from "./ammunition-behaviors.mjs";

export const equipmentData = item => item?.getFlag?.(MODULE_ID, "equipment") ?? {};
export function shotgunDamage(item) {
  const data = equipmentData(item);
  if (item?.type !== "weapon" || !item.system.isRanged || !data.shotgun) return null;
  return Object.fromEntries(Object.entries(shotgunDefaults).map(([band, formula]) =>
    [band, String(data.shotgunDamage?.[band] ?? "").trim() || formula]));
}
export function usesBetterCombatAmmo(item) {
  if (item?.type !== "weapon") return false;
  const data = equipmentData(item);
  return item.system.isRanged ? data.disableAmmo !== true : data.trackAmmo === true;
}

export function attackUsesAmmo(item, kind) {
  return usesBetterCombatAmmo(item) && !!kind && (item.system.isRanged
    ? kind === "ranged" && !!(ammoCapacity(item) || ammoState(item).rounds)
    : kind === "melee");
}

const autoReloadEnabled = item => usesBetterCombatAmmo(item) && equipmentData(item).autoReload === true;
export const ammoCapacity = item => whole(item.system.shots) || (autoReloadEnabled(item) ? 1 : 0);

export const AMMUNITION_TYPE = `${MODULE_ID}.ammunition`;
export const isAmmunition = item => item?.type === AMMUNITION_TYPE;
export const isCharge = item => isAmmunition(item) && item.system.subtype === "charge";
export const isShot = item => isAmmunition(item) && item.system.subtype === "loose";
export const isAmmunitionSupply = item => isAmmunition(item) || supplyData(item).kind === "ammo";
export const isCombatSupply = item => isAmmunition(item) || ["gear", "consumable"].includes(item?.type);
export function supplyData(item) {
  const data = item?.getFlag?.(MODULE_ID, "supply") ?? {};
  return isAmmunition(item) ? {...data, kind: isCharge(item) ? "pack" : "ammo", code: data.code ?? item.system.ammoCode} : data;
}

function identifySupply(item, data, legacy) {
  if (!item || !data.kind && !legacy) return null;
  return {kind: data.kind ?? "ammo", code: data.code ?? "native:" + item.name};
}

export function supplyIdentity(item, {legacy = false} = {}) {
  return identifySupply(item, supplyData(item), legacy);
}

export function ammoRangeBands(value) {
  if (typeof value !== "string" || !/^\s*\d+(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?){2}\s*$/.test(value)) return null;
  const [short, medium, long] = value.split("/").map(Number);
  return short > 0 && medium > short && long > medium && Number.isFinite(long) ? {short, medium, long} : null;
}

export function loadedAmmoRange(item, baseRange = item?.system?.range) {
  if (!usesBetterCombatAmmo(item)) return "";
  const {rounds, profile} = ammoState(item);
  return rounds ? profileAmmoRange(profile, baseRange) : "";
}

function profileAmmoRange(profile, baseRange) {
  if (ammoRangeBands(profile?.range)) return profile.range;
  const bands = profile?.rangeScale && ammoRangeBands(baseRange);
  return bands ? Object.values(bands).map(range => range * profile.rangeScale).join("/") : "";
}

export function weaponRangeInput(item, action, {includeAmmo = true} = {}) {
  const extra = item?.system?.actions?.additional?.[action];
  const range = extra?.range?.trim() || item?.system?.range || "";
  const rules = powerState(item, action, "attack").rules;
  const powered = rules?.length ? poweredRollChanges(rules).range : "";
  const ammunition = includeAmmo && !powered && autoReloadEnabled(item)
    ? autoReloadChoice(item, ammoCost(item, action))?.profile : null;
  const effective = powered || (includeAmmo && (ammunition ? profileAmmoRange(ammunition, range) : loadedAmmoRange(item, range))) || range;
  const trait = extra?.override || item?.system?.actions?.trait;
  return item?.type === "weapon" && hasCombatEdge(item.actor, "brute") &&
    attackSkill({name: trait}, {includeAthletics: true}) === "athletics" ? bruteThrowRange(effective) : effective;
}

export function reachFromFlags(flags) {
  let reach = null;
  for (const flag of flags) {
    const match = /^reach(?:-(\d+))?$/i.exec(String(flag).trim());
    if (!match) continue;
    const extension = Number(match[1] ?? 0) + 1;
    if (Number.isSafeInteger(extension + 1)) reach = Math.max(reach ?? 0, extension);
  }
  return reach;
}

const localizedReach = () => globalThis.game?.i18n?.localize("SWADE.Reach");

export function addWeaponFlags(item, flags, {skipWeaponRangeFlag = false} = {}) {
  if (!isAttackWeapon(item)) return;
  if (requiresTwoHands(item)) flags.push("two-handed");
  if (skipWeaponRangeFlag) return;
  const reach = parseReach(item.system.range, localizedReach());
  if (reach !== null) flags.push(reach === 1 ? "reach" : `reach-${reach - 1}`);
}

export function weaponMeleeReach(item, action = "formula") {
  if (!isAttackWeapon(item)) return null;
  const scope = "swade-better-effects";
  const stored = item.flags?.[scope];
  const tags = input => (Array.isArray(input) ? input : String(input ?? "").split(","))
    .map(flag => String(flag).trim().toLowerCase());
  const excluded = tags(stored?.excludedTags);
  const flags = globalThis.game?.modules?.get(scope)?.api?.getFlags?.(item, undefined, {skipWeaponRangeFlag: true})
    ?? tags(stored?.tags).filter(flag => !excluded.includes(flag));
  // Reach is the extension beyond the adjacent space. Legacy Range text
  // remains the fallback, including action-specific and powered ranges.
  return reachFromFlags(flags) ?? parseReach(weaponRangeInput(item, action, {includeAmmo: false}), localizedReach());
}

export function bruteThrowRange(range) {
  const bands = ammoRangeBands(range);
  if (!bands) return range;
  const short = bands.short + 1;
  return [short, short * 2, short * 4].join("/");
}
export const whole = value => Math.max(0, Math.trunc(Number(value) || 0));
export const SUCCESSFUL_ATTACK = "successful-attack";
const worldTime = () => globalThis.game?.time?.worldTime ?? 0;
export const chargeExpired = (pack, time = worldTime()) => pack?.remainingDuration === 0
  || Number.isFinite(pack?.expiresAt) && time >= pack.expiresAt;
function chargeExpiry(item, pack) {
  return Number.isFinite(pack?.expiresAt) && chassisConfig(item)
    ? chassisExpiry(item, attachedItems(item), pack) : pack?.expiresAt;
}
const installedChargeExpired = (item, pack) => chargeExpired({
  expiresAt: chargeExpiry(item, pack), remainingDuration: pack?.remainingDuration
});

export function gearChargeTimer(pack, running) {
  if (!pack?.profile.duration) return pack;
  if (running && !Number.isFinite(pack.remainingDuration)) return pack;
  if (!running && Number.isFinite(pack.remainingDuration)) return pack;
  const now = worldTime();
  const remaining = pack.remainingDuration ?? Math.max(0, (pack.expiresAt ?? now + pack.profile.duration) - now);
  return running ? {...pack, expiresAt: now + remaining, remainingDuration: null}
    : {...pack, expiresAt: null, remainingDuration: remaining};
}
const defaultCharge = item => item.system.charges?.default ?? item.system.charges?.charges?.[0];
const path = key => `flags.${MODULE_ID}.${key}`;
const queues = new WeakMap();
const itemActions = new WeakMap();

export function withInventory(actor, work) {
  const previous = queues.get(actor) ?? Promise.resolve();
  const pending = previous.catch(() => {}).then(work);
  queues.set(actor, pending);
  return pending.finally(() => {
    if (queues.get(actor) === pending) queues.delete(actor);
  });
}

export function supplyProfile(item, {legacy = false, includeApplications = true} = {}) {
  const data = supplyData(item);
  const identity = identifySupply(item, data, legacy);
  if (!identity) return null;
  const applications = includeApplications && item.effects?.size
    ? globalThis.game?.modules?.get("swade-better-effects")?.api?.snapshotItemApplications?.(item) : null;
  const damageOverride = identity.kind === "ammo" && supplyDamageOverride(data);
  const behaviors = identity.kind === "ammo" && ammoBehaviors(data.behaviors);
  const ammoFlags = identity.kind === "ammo" ? parseAmmunitionFlags(data.ammoFlags) : [];
  return {
    ...identity, name: item.name,
    attack: Number(data.attack) || 0, damage: data.damage?.trim() || "", ap: Number(data.ap) || 0,
    heavy: data.heavy === true, armor: Number(data.armor) || 0, toughness: Number(data.toughness) || 0,
    flags: data.flags ?? [], range: data.range?.trim() || "",
    ...(ammoFlags.length ? {ammoFlags} : {}),
    attackNote: data.attackNote?.trim() || "", damageNote: data.damageNote?.trim() || "",
    raiseDie: whole(data.raiseDie), expendable: data.expendable === true,
    ...(isAmmunition(item) ? {destroyWhenEmpty: item.system.destroyWhenEmpty !== false} : {}),
    capacity: whole(isCharge(item) ? defaultCharge(item)?.max : data.capacity),
    duration: isCharge(item) ? whole(Number(data.durationHours) * 3600) : 0, weight: Number(item.system.weight) || 0,
    ...(applications?.length ? {applications} : {}),
    ...(behaviors && Object.keys(behaviors).length ? {ammoBehaviors: behaviors} : {}),
    ...(Number.isFinite(Number(data.rangeScale)) && Number(data.rangeScale) > 0 && Number(data.rangeScale) !== 1
      ? {rangeScale: Number(data.rangeScale)} : {}),
    ...(Number.isSafeInteger(data.damageDieSteps) && data.damageDieSteps ? {damageDieSteps: data.damageDieSteps} : {}),
    ...(damageOverride ? {damageOverride} : {})
  };
}

// A compatibility code may be shared by different ammunition variants.
export function ammoVariant(profile) {
  if (!profile) return null;
  const values = [profile.code, profile.name, profile.attack ?? 0, profile.damage || "", profile.ap ?? 0, !!profile.heavy,
    [...(profile.flags ?? [])].sort(), profile.weight ?? 0, profile.range || "", profile.attackNote || "", profile.damageNote || "",
    profile.destroyWhenEmpty !== false];
  if (profile.applications?.length) values.push(profile.applications);
  if (profile.damageOverride) values.push(["damageOverride", profile.damageOverride]);
  if (profile.rangeScale) values.push(["rangeScale", profile.rangeScale]);
  if (profile.damageDieSteps) values.push(["damageDieSteps", profile.damageDieSteps]);
  if (profile.ammoBehaviors) values.push(["behaviors", profile.ammoBehaviors]);
  if (profile.shotVariant) values.push(["magazineShot", profile.shotVariant]);
  if (profile.ammoFlags?.length) values.push(["ammoFlags", [...profile.ammoFlags].sort()]);
  return JSON.stringify(values);
}

export function ammoState(item) {
  const saved = equipmentData(item).ammo;
  let batches = saved?.batches;
  if (!Array.isArray(batches)) {
    const rounds = whole(saved?.rounds ?? item.system.currentShots);
    batches = [];
    if (rounds) {
      const oldAmmo = !saved && item.system.ammo && item.actor?.items.find(entry => entry.name === item.system.ammo
        && isCombatSupply(entry) && supplyData(entry).kind !== "pack");
      const profile = saved?.profile ?? (oldAmmo ? supplyProfile(oldAmmo, {legacy: true}) : null);
      batches.push({rounds, profile, sourceId: saved?.sourceId ?? oldAmmo?.id ?? null});
    }
  }
  if (item.system.reloadType === "magazine" && batches.some(batch => batch.profile && !batch.itemData && !batch.magazine)) {
    batches = batches.map(batch => batch.profile && !batch.itemData ? {...batch, magazine: true} : batch);
  }
  return ammoBatchState(batches);
}

function ammoBatchState(batches) {
  return {batches, rounds: batches.reduce((total, batch) => total + batch.rounds, 0),
    profile: batches[0]?.profile ?? null, sourceId: batches[0]?.sourceId, magazine: !!batches[0]?.magazine};
}

export function loadedAmmoInfo(item) {
  if (!usesBetterCombatAmmo(item)) return null;
  const {rounds, profile, batches, magazine} = ammoState(item);
  const capacity = ammoCapacity(item);
  if (!rounds && !magazine && !capacity) return null;
  const batch = batches[0];
  const document = batch?.itemData ? item.actor?.items.get(batch.sourceId)
    : profile && findSupplyVariant(item.actor?.items, profile, batch?.sourceId);
  const source = batch?.itemData ?? document;
  return {rounds, capacity, profile, name: profile?.name, shotName: rounds ? profile?.shotName : undefined, uuid: document?.uuid, img: source?.img,
    description: source?.system?.description};
}

const magazineCapacity = batch => whole(magazineCharge(batch?.itemData)?.max);

export function ammoStockSnapshot(state) {
  return {rounds: state.rounds, variant: ammoVariant(state.profile), magazine: state.magazine,
    sourceId: state.magazine ? state.sourceId : undefined,
    capacity: state.magazine ? magazineCapacity(state.batches[0]) : undefined};
}

function sameAmmoStock(current, expected) {
  return current.rounds === expected.rounds && current.variant === expected.variant
    && (!Object.hasOwn(expected, "magazine") || current.magazine === expected.magazine
      && current.sourceId === expected.sourceId && current.capacity === expected.capacity);
}

export function canManageCharge(item) {
  if (!item?.isOwner || !item.actor?.isOwner || !equipmentData(item).powered) return false;
  return ["weapon", "armor", "shield"].includes(item.type) || item.type === "gear" && item.getFlag(MODULE_ID, "gearToggle")?.enabled === true;
}

export function loadedChargeInfo(item) {
  if (!equipmentData(item).powered) return null;
  const {pack, active, expired, charging, expiresAt} = powerState(item);
  const document = item.actor?.items.get(pack?.sourceId);
  const source = pack?.itemData ?? document;
  const unit = chassisConfig(item) && chassisPowerUnit(item, attachedItems(item));
  const profile = unit && pack ? {...pack.profile, duration: unit.duration} : pack?.profile;
  const capacity = whole(profile?.capacity);
  return {rounds: active ? (capacity ? whole(pack.charge) : 1) : 0, capacity, profile,
    name: profile?.name, uuid: document?.uuid, img: source?.img, description: source?.system?.description,
    status: !pack ? "Empty" : pack.burned ? "Burned out" : charging ? "Charging" : expired ? "Expired" : active ? "Ready" : "Depleted",
    ...(charging && {charging: true}),
    paused: Number.isFinite(pack?.remainingDuration),
    timeLeft: pack?.remainingDuration ?? Math.max(0, (charging ? pack.readyAt : expiresAt ?? 0) - worldTime())};
}

export function armedPoweredActions(item) {
  const data = equipmentData(item);
  if (!data.powered || !Array.isArray(data.poweredActions)
    || !data.poweredActions.some(rule => rule.armed && rule.enabled !== false)) return [];
  if (!powerState(item).active) return [];
  return poweredActionAvailability(item, data, true)
    .filter(rule => rule.armed && !rule.blocked)
    .map(rule => ({id: rule.id, name: rule.name, description: rule.description?.trim() || "", cost: rule.chargeCost}));
}

function splitAmmo(batches, count, {firing = false} = {}) {
  const taken = [], remaining = [];
  for (const batch of batches) {
    const rounds = Math.min(batch.rounds, count);
    if (rounds || !firing && batch.magazine && !batch.rounds) taken.push({...batch, rounds});
    if (batch.rounds > rounds || firing && batch.magazine && batch.profile?.destroyWhenEmpty === false)
      remaining.push({...batch, rounds: batch.rounds - rounds});
    count -= rounds;
  }
  return {taken, remaining};
}

function ammoUpdate(item, batches) {
  const update = {_id: item.id, [path("equipment.ammo")]: {batches},
    "system.currentShots": batches.reduce((total, batch) => total + batch.rounds, 0)};
  if (autoReloadEnabled(item)) {
    const variant = ammoVariant(batches[0]?.profile ?? ammoState(item).profile);
    if (variant && equipmentData(item).preferredAmmoVariant !== variant)
      update[path("equipment.preferredAmmoVariant")] = variant;
  }
  return update;
}

export function supplyFits(item, supply, kind = "ammo") {
  return fitsSupply(item, supply, kind, supplyCompatibility(item, kind));
}

export function parseAmmunitionFlags(value) {
  const flags = Array.isArray(value) ? value : String(value ?? "").split(/[,\n]/);
  return [...new Set(flags.map(flag => String(flag).trim().toLowerCase()).filter(Boolean))];
}

export function ammunitionNameFlag(name) {
  return String(name ?? "").normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
}

function matchesAmmoWildcard(flag, parts) {
  // Consume literal parts in order without backtracking through multiple wildcards.
  const start = parts[0], end = parts.at(-1);
  const boundary = flag.length - end.length;
  let offset = start.length;
  if (offset > boundary || !flag.startsWith(start) || !flag.endsWith(end)) return false;
  for (let i = 1; i < parts.length - 1; i++) {
    const part = parts[i];
    const index = flag.indexOf(part, offset);
    if (index < 0 || index + part.length > boundary) return false;
    offset = index + part.length;
  }
  return true;
}

function supplyCompatibility(item, kind) {
  const data = equipmentData(item);
  const entries = kind === "pack" ? data.packs : data.ammunition;
  const codes = entries?.length ? new Set(entries.map(entry => compatibleCode(entry.code, kind))) : null;
  const flags = kind === "ammo" ? parseAmmunitionFlags(magazineNames(data.acceptedAmmoFlags)) : [];
  if (!codes && !flags.length) return null;
  const exact = new Set(flags.filter(flag => !flag.includes("*")));
  const wildcards = flags.filter(flag => flag.includes("*")).map(flag => flag.split(/\*+/));
  return {codes, matchesFlags: flags.length ? (name, supply) => {
    const candidates = [ammunitionNameFlag(name), name?.trim().toLowerCase(),
      ...parseAmmunitionFlags(supply.ammoFlags), ...parseAmmunitionFlags(supply.flags)];
    return candidates.some(flag => flag && (exact.has(flag) || wildcards.some(pattern => matchesAmmoWildcard(flag, pattern))));
  } : null};
}

function compatibleCode(code, kind) {
  if (kind !== "ammo") return code;
  return globalThis.game?.modules?.get("swade-modern-arms")?.api?.canonicalAmmoCode?.(code) ?? code;
}

const hasMagazineFeed = item => item.system.reloadType === "magazine" || ammoState(item).magazine;

function fitsSupply(item, supply, kind, compatibility, usesMagazine = () => hasMagazineFeed(item)) {
  if (supply === item || !isCombatSupply(supply)) return false;
  const data = supplyData(supply);
  const identity = identifySupply(supply, data, kind === "ammo" && supply.name === item.system.ammo);
  if (identity?.kind !== kind) return false;
  if (compatibility && !compatibility.codes?.has(compatibleCode(identity.code, kind))
    && !compatibility.matchesFlags?.(supply.name, data)) return false;
  if (kind === "ammo" && isShot(supply) && magazineNames(data.forMagazines).length && usesMagazine()) return false;
  return true;
}

export function compatibleSupplies(item, kind) {
  const items = item.actor?.items;
  if (!items) return [];
  const compatibility = supplyCompatibility(item, kind);
  let magazine;
  const usesMagazine = () => magazine ??= hasMagazineFeed(item);
  return items.filter(supply => fitsSupply(item, supply, kind, compatibility, usesMagazine));
}

export function chargeTrigger(item) {
  const data = equipmentData(item);
  return data.chargeTrigger ?? (data.chargeOnHit ? "damage" : "action");
}

export function powerState(item, action = "formula", event = "action") {
  const data = equipmentData(item);
  const pack = data.pack;
  const expiresAt = chargeExpiry(item, pack);
  const charging = pack?.readyAt > worldTime();
  const rule = data.actions?.[action];
  const expired = pack?.remainingDuration === 0 || Number.isFinite(expiresAt) && worldTime() >= expiresAt;
  const active = !!(data.powered && pack && !pack.burned && !charging && !expired && (!pack.profile.capacity || pack.charge > 0));
  if (data.powered && Array.isArray(data.poweredActions))
    return {pack, active, expired, charging, expiresAt, ...selectPoweredActions(data, action, event, active)};
  const trigger = chargeTrigger(item);
  const actionCost = data.powered ? whole(rule?.cost) : 0;
  const suspended = !!(data.automaticDisabled && trigger !== "action" && !actionCost
    && (event !== "action" || !rule?.required && !rule?.pack));
  const automatic = !suspended && data.powered && trigger === event && trigger !== "action" && pack?.profile.capacity;
  const cost = actionCost || (automatic ? whole(data.chargeCost ?? 1) : 0);
  const hitCost = !suspended && !actionCost && data.powered && trigger === SUCCESSFUL_ATTACK && event === "attack" && pack?.profile.capacity
    ? whole(data.chargeCost ?? 1) : 0;
  const required = !!(data.powered && (data.requiresPower || rule?.required || rule?.pack || actionCost));
  const matches = !rule?.pack || pack?.profile.code === rule.pack;
  const available = active && !suspended && matches && (!(cost || hitCost) || pack.charge >= (cost || hitCost));
  return {active, available, required, cost, hitCost, actionCost, pack, expired, charging, expiresAt, suspended, allowed: !required || available};
}

export function getActionKey(item, options, fallback = "formula") {
  return options?.sbsTargetingAction ?? itemActions.get(item) ?? Object.entries(item?.system?.actions?.additional ?? {}).find(([, action]) =>
    options?.flavour && action.name === options.flavour)?.[0] ?? fallback;
}

export function withItemAction(item, action, execute) {
  if (!item || !item.system.actions?.additional?.[action]) return execute();
  // SWADE passes the action's label to its roll methods. Capture the selected key as they start.
  const previous = itemActions.get(item);
  itemActions.set(item, action);
  try {
    return execute();
  } finally {
    if (previous === undefined) itemActions.delete(item);
    else itemActions.set(item, previous);
  }
}

export function combatProfile(item, includeAmmo = usesBetterCombatAmmo(item), event = "action", action, power = powerState(item, action, event)) {
  const ammo = includeAmmo && ammoState(item);
  const trigger = chargeTrigger(item);
  const powered = power.available && (power.rules || power.actionCost || !["attack", "damage"].includes(trigger) || trigger === event || !power.pack.profile.capacity);
  return [powered && power.pack.profile, ammo?.rounds > 0 && ammo.profile].filter(Boolean);
}

export function damageRollProfiles(item, action, linked) {
  const current = combatProfile(item, !linked && usesBetterCombatAmmo(item), "damage", action);
  if (!linked) return current;
  const power = powerState(item, action, "damage");
  if (power.rules) {
    const snapshot = (linked.profiles ?? []).filter(profile => profile.kind !== "pack"
      || !power.available && (linked.powerCost || linked.powerPaidOnHit || linked.powerApplied));
    return [...snapshot, ...current];
  }
  if (power.suspended && !(linked.powerCost || linked.powerPaidOnHit || linked.powerApplied))
    return (linked.profiles ?? []).filter(profile => profile.kind !== "pack");
  const trigger = chargeTrigger(item);
  const reapplies = trigger === "damage" && !linked.powerApplied || trigger === SUCCESSFUL_ATTACK && !linked.powerPaidOnHit;
  const timed = (linked.profiles ?? []).some(profile => profile.kind === "pack" && profile.duration);
  if (!power.actionCost && !reapplies && (!timed || linked.powerCost || linked.powerPaidOnHit))
    return linked.profiles ?? [];
  return [...(linked.profiles ?? []).filter(profile => profile.kind !== "pack"), ...current];
}

export function bonusDamageFormula(item, profiles) {
  const die = profiles?.find(profile => profile.raiseDie)?.raiseDie || item?.system.bonusDamageDie || 6;
  return `+${item?.system.bonusDamageDice ?? 1}d${die}x`;
}

export function damageOptions(item, options, profiles) {
  if (!profiles?.length) return options;
  const ap = profiles.reduce((total, entry) => total + entry.ap, Number(options.ap ?? item.system.ap) || 0);
  return {...options, ap: Math.max(0, ap), isHeavyWeapon: (options.isHeavyWeapon ?? item.system.isHeavyWeapon) || profiles.some(entry => entry.heavy),
    additionalMods: [...options.additionalMods ?? [], ...profiles.filter(entry => entry.damage).map(entry => ({label: entry.name, value: entry.damage}))],
    effectFlags: [...options.effectFlags ?? [], ...profiles.flatMap(entry => entry.flags)]};
}

export function ammoCost(item, action, rof) {
  const variant = item.system.actions?.additional?.[action];
  if (variant) return whole(variant.resourcesUsed ?? 1);
  return whole(rof) || 1;
}

export function firstTraitDieIsOne(roll) {
  const term = roll.terms[0];
  const dice = term?.rolls ? term.rolls.flatMap(entry => entry.dice) : roll.dice;
  const WildDie = game.swade.dice.WildDie;
  return dice.some(die => !(die instanceof WildDie) && die.results?.[0]?.result === 1);
}

export function canUse(item, action, {rounds = 0, notify = true, event = "action", power = powerState(item, action, event)} = {}) {
  let reason;
  const parent = item.type === "weapon" && mountParent(item);
  if (chassisConfig(parent) && !chassisOperating(parent, attachedItems(parent))) reason = `${parent.name} must be worn and powered.`;
  else if (power.actionCost && (!item.actor || !item.isOwner)) reason = "Only the item’s owner can spend charges on this action.";
  else if (!power.allowed) reason = power.suspended ? `${item.name} needs Automatic charge use enabled for this action.`
    : `${item.name} needs a charged power pack for this action.`;
  else if (rounds > 0 && usesBetterCombatAmmo(item) && !hasAttackAmmo(item, rounds)) reason = `${item.name} needs ${rounds} loaded round(s).`;
  if (reason && notify) ui.notifications.warn(reason);
  return !reason;
}

export function linkedDamageAllowed(item, action, profiles) {
  const data = equipmentData(item);
  const rule = data.powered && data.actions?.[action];
  const power = powerState(item, action, "damage");
  if (power.actionCost || power.rules && data.poweredActions.some(rule => rule.trigger === "action" && rule.action === action))
    return power.allowed && !!item.actor && item.isOwner;
  const required = data.powered && (data.requiresPower || rule?.required || rule?.pack);
  return !required || !!profiles?.some(profile => profile.kind === "pack" && (!rule?.pack || profile.code === rule.pack));
}

export async function commitAttack(item, attack, roll, {hit = false} = {}) {
  if (!item?.actor || !item.isOwner) return;
  const {rounds, packId, powerCost, burnout, hitCost, powerRequired} = attack;
  const reroll = !!roll.rerollMode;
  const spendsAmmo = !reroll && rounds;
  attack.ammoUsed = false;
  const usedRules = !reroll && attack.powerRules?.length;
  if (!spendsAmmo && (reroll || !powerCost) && !burnout && !hitCost && !powerRequired && !usedRules) return;
  return withInventory(item.actor, async () => {
    const data = equipmentData(item);
    const change = {_id: item.id};
    let firedAmmo, ammoSource, burnoutName;
    if (spendsAmmo) {
      if (!usesBetterCombatAmmo(item)) throw new Error(`${item.name}’s ammunition tracking changed before the attack was rolled.`);
      const state = ammoState(item);
      ammoSource = state.sourceId;
      if (Object.hasOwn(attack, "ammoVariant") ? ammoVariant(state.profile) !== attack.ammoVariant
        : (state.profile?.code ?? null) !== attack.ammoCode) throw new Error(`${item.name}’s ammunition changed before the attack was rolled.`);
      if (state.rounds < rounds) throw new Error(`${item.name} ran out of ammunition.`);
      firedAmmo = ammoBatchState(splitAmmo(state.batches, rounds, {firing: true}).remaining);
    }
    const pack = data.powered && data.pack?.id === packId ? data.pack : null;
    const priorSpends = pack?.hitSpends ?? [];
    const paid = attack.powerPaidOnHit || priorSpends.includes(attack.id);
    const hitSpend = hit && !paid ? whole(hitCost) : 0;
    const cost = hitSpend + (reroll ? 0 : whole(powerCost));
    const mustHavePower = usedRules || cost || powerRequired && !(reroll && (paid || powerCost));
    const current = mustHavePower ? powerState(item, attack.action, attack.kind ? "attack" : "action") : null;
    if (usedRules) {
      if (current.cost !== powerCost || current.hitCost !== hitCost || !current.available || !samePoweredRules(current, {rules: attack.powerRules}))
        throw new Error(item.name + "’s powered actions changed before the roll was made.");
    }
    if (current?.suspended)
      throw new Error(`${item.name}’s automatic charge use was turned off before the attack was rolled.`);
    if (mustHavePower && (!pack || pack.burned || chargeExpired(pack))) {
      throw new Error(`${item.name}’s power pack changed before the attack was rolled.`);
    }
    if (pack && !pack.burned && !chargeExpired(pack)) {
      const burned = burnout && firstTraitDieIsOne(roll);
      if (pack.charge < cost || powerRequired && mustHavePower && pack.profile.capacity && pack.charge <= 0)
        throw new Error(`${item.name} ran out of power.`);
      if (burned || cost) change[path("equipment.pack")] = {...pack, charge: burned ? 0 : pack.charge - cost, burned,
        ...(hitSpend && attack.id ? {hitSpends: [...priorSpends.slice(-99), attack.id]} : {})};
      if (burned) burnoutName = pack.profile.name || "charge";
    }
    // Spend the shot and refill in the same inventory batch so auto-reload
    // doesn't require a second weapon update before the roll reaches chat.
    const refill = firedAmmo && autoReloadEnabled(item) && planAttackRefill(item, firedAmmo, rounds, attack.ammoVariant, ammoSource);
    let refilled = false;
    if (refill) {
      try {
        await commitAmmoLoad(item, refill.choice.sources[0].id, refill, change);
        refilled = true;
      } catch (error) {
        // Retry just the shot only after the reserve veto was fully rolled back.
        if (!(error instanceof InventoryUpdateRefused) || error.ids.has(item.id)) throw error;
        report(error);
      }
    }
    if (!refilled) {
      if (firedAmmo) Object.assign(change, ammoUpdate(item, firedAmmo.batches));
      if (Object.keys(change).length > 1 && !(await item.actor.updateEmbeddedDocuments("Item", [change]))?.length)
        throw new Error("Foundry or another module prevented the attack from spending its resources.");
    }
    if (hitCost && (paid || hitSpend)) attack.powerPaidOnHit = true;
    if (spendsAmmo) attack.ammoUsed = true;
    if (usedRules || hitSpend) playPoweredSounds((attack.powerRules ?? []).filter(rule =>
      rule.trigger === SUCCESSFUL_ATTACK ? hit && !paid : !reroll), "soundUse");
    if (burnoutName) {
      playBurnoutSound(data.soundBurnout);
      ui.notifications.warn(`${item.name}’s ${burnoutName} burned out. Replacing it takes an action.`);
    }
    return burnoutName;
  });
}

export async function spendPower(item, action, {event = "action", expected} = {}) {
  if (!item.actor || !item.isOwner) return;
  const use = expected ?? powerState(item, action, event);
  if (!use.available || !use.cost && !use.rules?.length) return;
  return withInventory(item.actor, async () => {
    const power = powerState(item, action, event);
    if (!power.available || power.pack?.id !== use.pack.id || power.cost !== use.cost
      || !samePoweredRules(power, use))
      throw new Error(`${item.name}’s power pack changed before the roll was made.`);
    if (use.cost && !await item.update({[path("equipment.pack")]: {...power.pack, charge: power.pack.charge - use.cost}}))
      throw new Error("Foundry or another module prevented the charge from being spent.");
    playPoweredSounds(power.rules, "soundUse");
  });
}

function samePoweredRules(current, expected) {
  return current.rules?.map(rule => rule.id).join(",") === expected.rules?.map(rule => rule.id).join(",");
}

function inventoryItem(item, profile, sourceId) {
  const candidates = item.actor.items;
  const matches = entry => {
    const identity = isCombatSupply(entry) && supplyIdentity(entry);
    return identity?.kind === "pack" && identity.code === profile.code;
  };
  const source = candidates.get(sourceId);
  return matches(source) ? source : candidates.find(matches);
}

function matchesVariant(source, profile, variant, magazine) {
  return isCombatSupply(source) && source.name === profile.name && (magazine === undefined || !!magazineCharge(source) === magazine)
    && supplyIdentity(source, {legacy: true})?.code === profile.code
    && ammoVariant(supplyProfile(source, {legacy: true})) === variant;
}

function findSupplyVariant(items, profile, sourceId, magazine) {
  if (!items) return null;
  const variant = ammoVariant(profile);
  const original = items.get(sourceId);
  const matches = source => matchesVariant(source, profile, variant, magazine);
  return matches(original) ? original : items.find(matches);
}

export function magazineCharge(source) {
  if (!["consumable", AMMUNITION_TYPE].includes(source?.type) || source.system.subtype !== "magazine") return null;
  const charges = source.system.charges;
  return charges?.default ?? charges?.charges?.[0] ?? {value: 0, max: 0};
}

export function magazineShot(item) {
  const shot = item?.getFlag?.(MODULE_ID, "magazineShot");
  return shot?.variant && shot.overrides && shot.itemData ? shot : null;
}

function inventorySnapshot(source) {
  const data = source.toObject();
  delete data._id;
  delete data.ownership;
  if (data.flags?.["swade-grid-inventory"]) delete data.flags["swade-grid-inventory"].placement;
  return data;
}

function shotVariant(shot, profile = supplyProfile(shot)) {
  const data = supplyData(shot);
  return JSON.stringify([ammoVariant(profile), shotOverrides(data, profile), magazineNames(data.forMagazines).sort()]);
}

function shotStock(source) {
  const profile = supplyProfile(source);
  return {name: source.name, sourceId: source.id, variant: shotVariant(source, profile),
    overrides: shotOverrides(supplyData(source), profile), itemData: inventorySnapshot(source)};
}

export function isMagazineShotDrop(magazine, shot) {
  return !!(canEditMagazine(magazine) && isShot(shot) && shot.isOwner
    && shot.actor === magazine.actor && shot.actor.items.get(shot.id) === shot);
}

function canEditMagazine(magazine) {
  return !!(magazine?.isOwner && magazine.actor?.isOwner && magazine.actor.items.get(magazine.id) === magazine
    && whole(magazine.system.quantity) && whole(magazineCharge(magazine)?.max));
}

export function canUnloadMagazine(magazine) {
  return canEditMagazine(magazine) && whole(magazineCharge(magazine).value) > 0;
}

function magazineSnapshot(magazine) {
  const charge = magazineCharge(magazine);
  return JSON.stringify([whole(magazine.system.quantity), whole(charge.value), whole(charge.max), magazineShot(magazine)?.variant]);
}

export function magazineShotPlan(magazine, source) {
  if (!isMagazineShotDrop(magazine, source)) return null;
  const names = magazineNames(supplyData(source).forMagazines);
  if (!names.includes("*") && !names.includes(magazine.name)) return {error: `${source.name} is not compatible with ${magazine.name}.`};
  const count = whole(source.system.quantity);
  if (!count) return {error: `${source.name} has no rounds left.`};
  const charge = magazineCharge(magazine);
  const rounds = whole(charge.value), capacity = whole(charge.max);
  const variant = shotVariant(source), loaded = magazineShot(magazine);
  const swap = rounds > 0 && loaded?.variant !== variant;
  const available = capacity - (swap ? 0 : rounds);
  if (count > available) return {error: available > 0
    ? `${magazine.name} has room for ${available} rounds. Split the Shot stack before loading it.`
    : `${magazine.name} is full.`};
  return {count, swap, variant, snapshot: magazineSnapshot(magazine)};
}

function standardMagazineRounds(magazine) {
  const code = `magazine-rounds:${supplyIdentity(magazine, {legacy: true}).code}`;
  const itemData = {name: `${magazine.name} · Standard rounds`, type: AMMUNITION_TYPE,
    system: {subtype: "loose", ammoCode: code, quantity: 1, destroyWhenEmpty: true},
    flags: {[MODULE_ID]: {supply: {kind: "ammo", code, forMagazines: [magazine.name]}}}};
  return shotStock({...itemData, getFlag: () => itemData.flags[MODULE_ID].supply, toObject: () => structuredClone(itemData)});
}

async function changeMagazineShots(magazine, source, plan) {
  const actor = magazine.actor;
  const rounds = whole(magazineCharge(magazine).value), quantity = whole(magazine.system.quantity);
  const old = magazineShot(magazine);
  const next = source ? shotStock(source) : null;
  const value = source ? (plan.swap ? 0 : rounds) + plan.count : 0;
  const updates = [], returned = [], removed = [];
  if (rounds && (!source || plan.swap)) {
    const oldShot = old ?? standardMagazineRounds(magazine);
    const matches = item => isShot(item) && item.name === oldShot.name && shotVariant(item) === oldShot.variant;
    const original = actor.items.get(oldShot.sourceId);
    const stack = matches(original) ? original : actor.items.find(matches);
    if (stack) updates.push({_id: stack.id, "system.quantity": whole(stack.system.quantity) + rounds});
    else {
      const data = structuredClone(oldShot.itemData);
      data.system.quantity = rounds;
      returned.push(data);
    }
  }
  const data = inventorySnapshot(magazine);
  const charges = data.system.charges.charges;
  charges[0].value = value;
  if (quantity > 1) {
    updates.push({_id: magazine.id, "system.quantity": quantity - 1});
    data.system.quantity = 1;
    const flags = ((data.flags ??= {})[MODULE_ID] ??= {});
    if (next) flags.magazineShot = next;
    else delete flags.magazineShot;
    returned.push(data);
  } else {
    updates.push({_id: magazine.id, "system.charges.charges": charges, [path("magazineShot")]: next
      ? foundry.data.operators.ForcedReplacement.create(next) : null});
  }
  if (source) {
    const remaining = whole(source.system.quantity) - plan.count;
    updates.push({_id: source.id, "system.quantity": remaining});
    if (!remaining && source.system.destroyWhenEmpty !== false) removed.push(source.id);
  }
  await commitStock(actor, updates, returned, removed, "The magazine update could not be completed.");
  return true;
}

export async function loadMagazineShots(magazine, source, expected) {
  if (!isMagazineShotDrop(magazine, source)) return false;
  const loaded = await withInventory(magazine.actor, () => {
    const plan = magazineShotPlan(magazine, source);
    if (!plan || plan.error || !expected || plan.snapshot !== expected.snapshot
      || plan.variant !== expected.variant || plan.count !== expected.count || plan.swap !== expected.swap) return false;
    return changeMagazineShots(magazine, source, plan);
  });
  if (loaded) void globalThis.game?.modules?.get("swade-grid-inventory")?.api?.playSound?.(source, "equip");
  return loaded;
}

export async function unloadMagazineShots(magazine) {
  if (!canUnloadMagazine(magazine)) return false;
  const expected = magazineSnapshot(magazine);
  return withInventory(magazine.actor, () => canUnloadMagazine(magazine)
    && magazineSnapshot(magazine) === expected && changeMagazineShots(magazine));
}

function stockRollback(actor, updates) {
  return updates.map(({_id, ...changes}) => {
    const source = actor.items.get(_id)?._source;
    return {_id, ...Object.fromEntries(Object.keys(changes).map(key =>
      [key, foundry.utils.deepClone(foundry.utils.getProperty(source, key))]))};
  });
}

class InventoryUpdateRefused extends Error {
  constructor(ids) {
    super("Foundry or another module prevented the inventory update.");
    this.ids = ids;
  }
}

export async function commitStock(actor, updates, returned, removed, errorMessage, {placeReturns = true} = {}) {
  const grid = globalThis.game?.modules?.get("swade-grid-inventory")?.api;
  const prepared = placeReturns && returned.length && grid?.prepareCarriedItems
    ? grid.prepareCarriedItems(actor, returned, {quantities: new Map(updates
      .filter(update => "system.quantity" in update).map(update => [update._id, update["system.quantity"]]))}) : returned;
  const created = prepared.length ? await actor.createEmbeddedDocuments("Item", prepared) : [];
  let keepReturns = false;
  try {
    if (created.length !== returned.length) throw new Error(errorMessage);
    const restore = stockRollback(actor, updates);
    // Foundry can omit individual documents if a pre-update hook vetoes them.
    const updated = updates.length ? await actor.updateEmbeddedDocuments("Item", updates, {diff: false}) : [];
    if (updated.length !== updates.length) {
      const ids = new Set(updated.map(doc => doc.id));
      const {ForcedDeletion, ForcedReplacement} = foundry.data.operators;
      const changed = restore.filter(entry => ids.has(entry._id)).map(({_id, ...fields}) => ({_id,
        ...Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, value === undefined
          ? ForcedDeletion.create() : foundry.utils.isPlainObject(value) ? ForcedReplacement.create(value) : value]))}));
      if (changed.length) {
        keepReturns = true;
        const restored = await actor.updateEmbeddedDocuments("Item", changed, {diff: false});
        if (restored.length !== changed.length) {
          throw new Error("The inventory update and its reversal were refused. Review the affected ammunition or charge before retrying.");
        }
        keepReturns = false;
      }
      throw new InventoryUpdateRefused(new Set(updates.filter(update => !ids.has(update._id)).map(update => update._id)));
    }
  } catch (error) {
    if (!keepReturns && created.length) {
      await actor.deleteEmbeddedDocuments("Item", created.map(doc => doc.id));
      if (created.some(doc => actor.items.has(doc.id)))
        throw new Error("Foundry or another module prevented the new inventory item from being removed. Review the inventory before retrying.", {cause: error});
    }
    throw error;
  }
  // Stock is already committed. A failed cleanup must not invite a second load.
  if (removed.length) {
    try { await actor.deleteEmbeddedDocuments("Item", removed); }
    catch (error) { report(error); }
  }
  return created;
}

function magazineChoice(source, charge, limit, includeBlocked = false) {
  const quantity = whole(source.system.quantity), rounds = whole(charge.value);
  const capacity = whole(charge.max), exceedsLimit = Math.max(capacity, rounds) > limit;
  if (!quantity || !capacity || exceedsLimit && !includeBlocked) return null;
  const profile = applyShotToMagazine(supplyProfile(source, {legacy: true}), rounds ? magazineShot(source) : null);
  return {key: source.id, variant: ammoVariant(profile), profile, sources: [source], reserve: rounds * quantity,
    rounds, capacity, quantity, magazine: true, ...(exceedsLimit && {exceedsLimit: true})};
}

export function ammoChoices(item, {includeBlocked = false} = {}) {
  const variants = new Map();
  const limit = ammoCapacity(item);
  for (const source of compatibleSupplies(item, "ammo")) {
    const charge = magazineCharge(source);
    if (charge) {
      const choice = magazineChoice(source, charge, limit, includeBlocked);
      if (choice) variants.set(source.id, choice);
      continue;
    }
    const quantity = whole(source.system.quantity);
    if (!quantity) continue;
    const profile = supplyProfile(source, {legacy: true});
    const variant = ammoVariant(profile);
    if (!variants.has(variant)) variants.set(variant, {key: variant, variant, profile, sources: [], reserve: 0});
    const choice = variants.get(variant);
    choice.sources.push(source);
    choice.reserve += quantity;
  }
  return [...variants.values()];
}

function autoReloadChoice(item, rounds, state = ammoState(item)) {
  if (!item.isOwner || !item.actor?.isOwner || !autoReloadEnabled(item)
    || rounds <= state.rounds || rounds > ammoCapacity(item) || state.rounds && !state.profile) return null;
  const variant = ammoVariant(state.profile);
  const {defaultAmmoVariant, preferredAmmoVariant} = equipmentData(item);
  const choices = ammoChoices(item).filter(choice => choice.magazine ? choice.rounds >= rounds
    : choice.reserve >= rounds - (!state.magazine && choice.variant === variant ? state.rounds : 0));
  return choices.find(choice => choice.variant === defaultAmmoVariant)
    ?? choices.find(choice => choice.variant === (variant ?? preferredAmmoVariant)) ?? choices[0] ?? null;
}

export function hasAttackAmmo(item, rounds) {
  const state = ammoState(item);
  return state.rounds >= rounds || !!autoReloadChoice(item, rounds, state);
}

export async function loadAttackAmmo(item, rounds) {
  const state = ammoState(item);
  if (state.rounds >= rounds) return true;
  const choice = autoReloadChoice(item, rounds, state);
  if (!choice) return false;
  const loaded = ammoStockSnapshot(state);
  const count = choice.magazine ? choice.rounds
    : rounds - (!state.magazine && choice.variant === loaded.variant ? state.rounds : 0);
  return reloadAmmo(item, choice.sources[0].id, count,
    {automatic: true, loaded, variant: choice.variant, capacity: choice.capacity, exact: true});
}

function planAttackRefill(item, state, roundsSpent, firedVariant, firedSource) {
  const variant = ammoVariant(state.profile);
  const {defaultAmmoVariant, preferredAmmoVariant} = equipmentData(item);
  if (state.magazine && state.rounds && (!defaultAmmoVariant || defaultAmmoVariant === variant)) return;
  const preferredVariant = defaultAmmoVariant ?? variant ?? firedVariant ?? preferredAmmoVariant;
  const source = item.actor.items.get(state.sourceId ?? firedSource);
  const capacity = ammoCapacity(item);
  if (source && preferredVariant === (variant ?? firedVariant) && supplyFits(item, source)) {
    const charge = magazineCharge(source);
    const choice = charge ? magazineChoice(source, charge, capacity) : looseAmmoChoice(item, source, true);
    const count = state.rounds && !state.magazine ? roundsSpent : state.rounds + roundsSpent;
    if (choice?.variant === preferredVariant && choice.reserve > 0) {
      const plan = ammoLoadAmount(state, choice, capacity, count);
      if (plan && (choice.magazine || plan.count === count)) return plan;
    }
  }
  const choices = ammoChoices(item).filter(choice => choice.reserve > 0);
  const preferred = choices.find(choice => choice.variant === defaultAmmoVariant);
  const choice = preferred ?? choices.find(choice => choice.variant === (variant ?? firedVariant ?? preferredAmmoVariant))
    ?? (!state.rounds ? choices[0] : null);
  if (!choice || state.rounds && state.magazine && (!preferred || choice.variant === variant)) return;
  const count = !state.magazine && choice.variant === variant ? roundsSpent : state.rounds + roundsSpent;
  return ammoLoadAmount(state, choice, capacity, count);
}

function stockUpdates(item) {
  const updates = new Map(), returns = new Map();
  const edit = source => {
    if (!updates.has(source.id)) updates.set(source.id, {_id: source.id});
    return updates.get(source.id);
  };
  const quantity = source => updates.get(source.id)?.["system.quantity"] ?? whole(source.system.quantity);
  const change = (source, delta) => { edit(source)["system.quantity"] = quantity(source) + delta; };

  function returnMagazine(batch, excludedSourceId) {
    if (batch.itemData && batch.profile.shotVariant) {
      const data = structuredClone(batch.itemData);
      data.system.quantity = 1;
      data.system.charges.charges[0].value = batch.rounds;
      if (!batch.rounds) delete data.flags[MODULE_ID].magazineShot;
      returns.set(Symbol(), data);
      return;
    }
    const variant = ammoVariant(batch.profile);
    const savedCapacity = magazineCapacity(batch);
    const matching = item.actor.items.filter(source => !magazineShot(source) && matchesVariant(source, batch.profile, variant, true)
      && (!savedCapacity || whole(magazineCharge(source)?.max) === savedCapacity));
    const template = batch.itemData ?? (matching[0] && inventorySnapshot(matching[0]));
    const capacity = whole(template?.system.charges?.charges?.[0]?.max) || ammoCapacity(item) || batch.rounds;
    let remaining = batch.rounds;
    for (const source of matching) {
      if (!remaining) break;
      if (source.id === excludedSourceId) continue;
      const charge = magazineCharge(source);
      const rawCharges = source.toObject().system.charges.charges;
      const value = updates.get(source.id)?.["system.charges.charges"]?.[0]?.value ?? whole(charge.value);
      const room = whole(charge.max) - value;
      if (room <= 0) continue;
      while (remaining && quantity(source)) {
        const add = Math.min(room, remaining);
        remaining -= add;
        if (quantity(source) === 1) {
          edit(source)["system.charges.charges"] = [{...rawCharges[0], value: value + add}, ...rawCharges.slice(1)];
          break;
        }
        // A SWADE stack shares its charge value. Split off the magazine being topped up.
        change(source, -1);
        const filled = inventorySnapshot(source);
        filled.system.quantity = 1;
        filled.system.charges.charges[0].value = value + add;
        returns.set(Symbol(), filled);
      }
    }
    // Destroy-on-empty is handled when the last round is fired. A magazine
    // still present in the weapon can always be returned to inventory.
    let returnEmpty = !batch.rounds;
    while (remaining || returnEmpty) {
      returnEmpty = false;
      const rounds = Math.min(remaining, capacity);
      const data = template ? structuredClone(template) : {
        name: batch.profile.name, type: "consumable",
        system: {subtype: "magazine", weight: batch.profile.weight,
          charges: {hasCharges: true, charges: [{max: capacity, rechargeType: "finite"}]}},
        flags: {[MODULE_ID]: {supply: {...batch.profile, kind: "ammo"}}}
      };
      data.system.quantity = 1;
      data.system.charges.charges[0].value = rounds;
      returns.set(Symbol(), data);
      remaining -= rounds;
    }
  }

  function returnAmmo(batches, excludedSourceId) {
    const magazines = new Map();
    for (const batch of batches) {
      if (!batch.profile) throw new Error("Discard the untyped rounds before switching ammunition.");
      if (batch.magazine) {
        if (batch.profile.shotVariant) {
          returnMagazine(batch, excludedSourceId);
          continue;
        }
        const key = JSON.stringify([ammoVariant(batch.profile), magazineCapacity(batch)]);
        const existing = magazines.get(key);
        magazines.set(key, {...batch, rounds: batch.rounds + (existing?.rounds ?? 0)});
        continue;
      }
      const source = findSupplyVariant(item.actor.items, batch.profile, batch.sourceId, false);
      if (source) {
        change(source, batch.rounds);
      } else {
        const key = batch.sourceId ?? ammoVariant(batch.profile);
        const existing = returns.get(key);
        if (existing) existing.system.quantity += batch.rounds;
        else {
          const data = batch.itemData ? structuredClone(batch.itemData) : {
            name: batch.profile.name, type: AMMUNITION_TYPE,
            system: {subtype: "loose", ammoCode: batch.profile.code, weight: batch.profile.weight,
              destroyWhenEmpty: batch.profile.destroyWhenEmpty !== false},
            flags: {[MODULE_ID]: {supply: {...batch.profile, kind: "ammo"}}}
          };
          data.system.quantity = batch.rounds;
          returns.set(key, data);
        }
      }
    }
    for (const batch of magazines.values()) returnMagazine(batch, excludedSourceId);
  }
  async function commit(batches, weaponUpdate) {
    const removed = [...updates.values()].filter(update => {
      const source = item.actor.items.get(update._id);
      return update["system.quantity"] === 0 && (magazineCharge(source) || source?.system.destroyWhenEmpty !== false);
    });
    await commitStock(item.actor, [...updates.values(), {...weaponUpdate, ...ammoUpdate(item, batches)}], [...returns.values()],
      removed.map(update => update._id), "The returned ammunition could not be added to inventory.");
  }
  return {change, returnAmmo, commit};
}

export function ammoLoadPlan(item, sourceId, requested = Infinity, expected = {}) {
  const source = item.actor.items.get(sourceId);
  if (!supplyFits(item, source)) return null;
  const capacity = ammoCapacity(item);
  const charge = magazineCharge(source);
  const choice = charge ? magazineChoice(source, charge, capacity) : looseAmmoChoice(item, source, expected.onlySource);
  if (!choice || (expected.variant !== undefined && choice.variant !== expected.variant)
    || (expected.capacity !== undefined && choice.capacity !== expected.capacity)) return null;
  const state = ammoState(item);
  const loaded = ammoStockSnapshot(state);
  if (expected.loaded && !sameAmmoStock(loaded, expected.loaded)) return null;
  const plan = ammoLoadAmount(state, choice, capacity, requested);
  if (!plan || expected.exact && plan.count !== requested) return null;
  return {...plan, loaded};
}

function ammoLoadAmount(state, choice, capacity, requested) {
  const same = !choice.magazine && !state.magazine && ammoVariant(state.profile) === choice.variant;
  const current = same ? state.rounds : 0;
  const count = choice.magazine ? choice.rounds : Math.min(capacity - current, choice.reserve, requested);
  if (!Number.isSafeInteger(count) || count < 0 || (!choice.magazine && count === 0)) return null;
  return {choice, state, same, count};
}

function looseAmmoChoice(item, source, onlySource) {
  const quantity = whole(source.system.quantity);
  if (!quantity) return null;
  const profile = supplyProfile(source, {legacy: true});
  const variant = ammoVariant(profile);
  const choice = {variant, profile, reserve: quantity, sources: [source]};
  if (onlySource) return choice;
  const compatibility = supplyCompatibility(item, "ammo");
  for (const other of item.actor.items.filter(entry => entry !== source && entry.name === source.name)) {
    const available = whole(other.system.quantity);
    if (!available || magazineCharge(other) || !fitsSupply(item, other, "ammo", compatibility)
      || ammoVariant(supplyProfile(other, {legacy: true})) !== variant) continue;
    choice.sources.push(other);
    choice.reserve += available;
  }
  return choice;
}

export async function reloadAmmo(item, sourceId, requested = Infinity, expected = {}) {
  if (!item.actor?.isOwner || !item.isOwner || !usesBetterCombatAmmo(item)) return false;
  const prepare = () => ammoLoadPlan(item, sourceId, requested, expected);
  let prior;
  if (!autoReloadEnabled(item) && requiresRunningReload(item)) {
    prior = prepare();
    if (!prior) return false;
    if (!await approveRunningReload(item)) return null;
  }
  return withInventory(item.actor, async () => {
    if (expected.automatic && !autoReloadEnabled(item)) return false;
    const plan = prepare();
    if (!plan || prior && (plan.count !== prior.count || !sameAmmoStock(plan.loaded, prior.loaded)
      || plan.choice.variant !== prior.choice.variant || plan.choice.capacity !== prior.choice.capacity)) return false;
    await commitAmmoLoad(item, sourceId, plan);
    if (!expected.automatic) combatActionTaken(item.actor, {item, action: "Reload"});
    return true;
  });
}

async function commitAmmoLoad(item, sourceId, {choice, state, same, count}, weaponUpdate) {
  const stock = stockUpdates(item);
  if (!same && (state.rounds || state.magazine)) stock.returnAmmo(state.batches, choice.magazine ? sourceId : undefined);
  const batches = same ? [...state.batches] : [];
  if (choice.magazine) {
    const [source] = choice.sources;
    stock.change(source, -1);
    batches.push({rounds: count, profile: choice.profile, sourceId, magazine: true, itemData: inventorySnapshot(source)});
  } else {
    const sources = [...choice.sources].sort((a, b) => Number(b.id === sourceId) - Number(a.id === sourceId));
    let remaining = count;
    for (const source of sources) {
      if (!remaining) break;
      const rounds = Math.min(remaining, whole(source.system.quantity));
      stock.change(source, -rounds);
      const last = batches.at(-1);
      if (last?.sourceId === source.id) batches[batches.length - 1] = {...last, rounds: last.rounds + rounds};
      else batches.push({rounds, profile: choice.profile, sourceId: source.id, itemData: inventorySnapshot(source)});
      remaining -= rounds;
    }
  }
  await stock.commit(batches, weaponUpdate);
  void playWeaponSound(item, "reload");
}

export async function unloadAmmo(item, {amount = Infinity, discardUntyped = false, loaded} = {}) {
  if (!item.actor?.isOwner || !item.isOwner || !usesBetterCombatAmmo(item)) return false;
  return withInventory(item.actor, async () => {
    const state = ammoState(item);
    if (loaded && !sameAmmoStock(ammoStockSnapshot(state), loaded)) return false;
    const count = state.magazine ? state.rounds : Math.min(amount, state.rounds);
    if (!Number.isSafeInteger(count) || (!count && !state.magazine) || count < 0 || (!state.profile && !discardUntyped)) return false;
    const {taken, remaining} = splitAmmo(state.batches, count);
    const stock = stockUpdates(item);
    if (state.profile) stock.returnAmmo(taken);
    await stock.commit(remaining);
    combatActionTaken(item.actor, {item, action: "Unload"});
    return true;
  });
}

export function chargeSupply(source, options) {
  const profile = supplyProfile(source, options);
  const quantity = whole(source.system.quantity);
  const {partialCharges = [], expiresAt, remainingDuration, readyAt} = supplyData(source);
  const native = isCharge(source);
  // Keep the battery's original deadline so reinstalling it does not add the upgrade's runtime twice.
  const effectiveExpiry = chargeExpiry(options?.host, {expiresAt});
  const charge = native ? chargeExpired({expiresAt: effectiveExpiry, remainingDuration}) ? 0 : Math.min(profile.capacity, whole(defaultCharge(source)?.value))
    : quantity > partialCharges.length ? profile.capacity : whole(partialCharges[0]);
  const usable = quantity > 0 && (!native || charge > 0 || !profile.expendable && profile.destroyWhenEmpty === false);
  return {profile, quantity, charge, usable, remainingDuration: Number.isFinite(remainingDuration) ? remainingDuration : null,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : null, effectiveExpiry, ...(Number.isFinite(readyAt) && {readyAt})};
}

export function discardablePack(pack, item) {
  if (!pack) return false;
  const disposable = pack.itemData ? pack.profile.destroyWhenEmpty !== false : pack.profile.expendable;
  return pack.burned || !!(disposable && (installedChargeExpired(item, pack) || !pack.charge));
}

function returnCharge(pack, expired) {
  const data = structuredClone(pack.itemData);
  data.system.quantity = 1;
  data.system.charges.charges[0].value = expired ? 0 : pack.charge;
  data.flags ??= {};
  data.flags[MODULE_ID] ??= {};
  data.flags[MODULE_ID].supply = {...data.flags[MODULE_ID].supply, expiresAt: pack.expiresAt ?? null,
    remainingDuration: pack.remainingDuration ?? null, ...(Number.isFinite(pack.readyAt) && {readyAt: pack.readyAt})};
  return data;
}

export async function servicePack(item, operation, sourceId, expectedPackId) {
  if (!item.actor?.isOwner || !item.isOwner || !equipmentData(item).powered) return false;
  const install = operation === "install" || operation === "replace";
  const remove = operation === "remove" || operation === "replace";
  if (install && requiresRunningReload(item)) {
    const {pack} = equipmentData(item);
    if (expectedPackId !== undefined && (pack?.id ?? null) !== expectedPackId || pack && !discardablePack(pack, item) && !remove) return false;
    const source = item.actor.items.get(sourceId);
    if (!supplyFits(item, source, "pack") || !chargeSupply(source, {host: item, includeApplications: false}).usable) return false;
    if (!await approveRunningReload(item)) return null;
    expectedPackId = pack?.id ?? null;
  }
  return withInventory(item.actor, async () => {
    const data = equipmentData(item);
    const pack = data.pack;
    const expired = installedChargeExpired(item, pack);
    const disposable = discardablePack(pack, item);
    const chassis = chassisConfig(item);
    const toggleable = item.type === "gear" && item.getFlag(MODULE_ID, "gearToggle")?.enabled;
    const running = !toggleable || !!item.getFlag(MODULE_ID, "gearToggleState")?.id;
    if (expectedPackId !== undefined && (pack?.id ?? null) !== expectedPackId) return false;
    const update = {_id: item.id};
    const updates = [update];
    let source, supply;
    const returned = [], removed = [];
    if (install) {
      if (pack && !disposable && !remove) throw new Error("Remove the installed charge first.");
      source = item.actor.items.get(sourceId);
      if (!supplyFits(item, source, "pack")) return false;
      supply = chargeSupply(source, {host: item});
      if (!supply.usable) return false;
    }
    if (operation === "recharge") {
      if (!pack || pack.burned || !pack.profile.capacity || pack.profile.expendable) return false;
      if (pack.readyAt > worldTime()) return false;
      const unit = chassis && chassisPowerUnit(item, attachedItems(item));
      const readyAt = unit ? worldTime() + unit.recharge : worldTime();
      const charged = {...pack, charge: pack.profile.capacity, remainingDuration: null,
        expiresAt: pack.profile.duration ? readyAt + pack.profile.duration : null, ...(unit && {readyAt})};
      update[path("equipment.pack")] = running ? charged : gearChargeTimer(charged, false);
    } else if (remove) {
      if (!pack) return false;
      if (!disposable) {
        if (pack.itemData) returned.push(returnCharge(toggleable ? gearChargeTimer(pack, false) : pack, expired));
        else {
          const original = inventoryItem(item, pack.profile, pack.sourceId);
          const partial = [...supplyData(original).partialCharges ?? []];
          if (pack.charge < pack.profile.capacity) partial.push(pack.charge);
          if (original) updates.push({_id: original.id, "system.quantity": whole(original.system.quantity) + 1, [path("supply.partialCharges")]: partial});
          else returned.push({name: pack.profile.name, type: "gear", system: {quantity: 1, weight: pack.profile.weight ?? 0},
            flags: {[MODULE_ID]: {supply: {...pack.profile, kind: "pack", partialCharges: partial}}}});
        }
      }
      update[path("equipment.pack")] = null;
      if (pack.burned || expired || pack.itemData && !pack.charge) update[path("equipment.needsReplacement")] = true;
    } else if (!install) return false;
    if (install) {
      const {profile, charge, quantity, expiresAt, remainingDuration, readyAt} = supply;
      const prior = updates.find(entry => entry._id === source.id);
      const stock = prior ?? {_id: source.id, "system.quantity": quantity};
      stock["system.quantity"]--;
      const installed = {id: foundry.utils.randomID(), sourceId, profile, charge, burned: false,
        itemData: null, expiresAt: null, hitSpends: [], chargeEvents: [], ...(Number.isFinite(readyAt) && {readyAt})};
      if (isCharge(source)) {
        installed.itemData = inventorySnapshot(source);
        installed.remainingDuration = remainingDuration;
        installed.expiresAt = expiresAt ?? (profile.duration && remainingDuration === null ? worldTime() + profile.duration : null);
        if (quantity === 1) removed.push(source.id);
      } else {
        const partial = [...supplyData(source).partialCharges ?? []];
        stock[path("supply.partialCharges")] = (quantity > partial.length ? partial : partial.slice(1))
          .concat(prior && pack.charge < profile.capacity ? [pack.charge] : []);
      }
      if (!prior) updates.push(stock);
      update[path("equipment.pack")] = gearChargeTimer(installed, running);
      update[path("equipment.needsReplacement")] = false;
    }
    await commitStock(item.actor, updates, returned, removed, "The unloaded charge could not be added to inventory.");
    const matchingRules = profile => legacyPoweredActions(item, data).filter(rule => rule.enabled !== false
      && (!rule.pack || rule.pack === profile.code) && (rule.mode !== "continuous" || profile.duration > 0));
    if (pack && (remove || install)) playPoweredSounds(matchingRules(pack.profile), "soundUncharge");
    if (source || operation === "recharge") playPoweredSounds(matchingRules(update[path("equipment.pack")].profile), "soundCharge");
    if (source) void globalThis.game?.modules?.get("swade-grid-inventory")?.api?.playSound?.(source, "equip");
    const action = install ? "Install charge" : operation === "recharge" ? "Recharge" : "Remove charge";
    combatActionTaken(item.actor, {item, action});
    return true;
  });
}

export function installEquipment(openReload) {
  const timed = new ChargeDeadlines();
  const batteryMounts = new WeakMap();
  wrapMethod(CONFIG.Actor?.documentClass?.prototype, "calcMaxCarryCapacity", function (original, ...args) {
    return original(...args) * chassisCarryMultiplier(this);
  });
  Hooks.on("swadePreRollAttribute", addRunningReloadPenalty);
  Hooks.on("swadePreRollSkill", addChassisSkillModifiers);
  Hooks.on("preCreateItem", item => {
    const pack = item.actor && chassisConfig(item) && equipmentData(item).pack;
    if (pack?.profile?.duration && pack.expiresAt == null)
      item.updateSource({[path("equipment.pack.expiresAt")]: worldTime() + pack.profile.duration});
  });
  function track(item, initialize = false) {
    const pack = item.actor && equipmentData(item).pack;
    const expiresAt = chargeExpiry(item, pack);
    if (Number.isFinite(expiresAt) && !pack.burned) timed.set(item, expiresAt, pack.readyAt);
    else timed.delete(item);
    if (initialize && item.type === "gear" && Number.isFinite(pack?.expiresAt)) Hooks.callAll("swadeBetterCombatGearChargeTimer", item);
  }
  function batteryMount(item) {
    return chassisMod(item)?.battery ? mountParent(item) : null;
  }
  function trackInventory(actor) {
    for (const item of actor.items) {
      track(item, true);
      const host = batteryMount(item);
      if (host) batteryMounts.set(item, host);
      else batteryMounts.delete(item);
    }
  }
  Hooks.once("ready", () => {
    for (const actor of game.actors) trackInventory(actor);
  });
  function trackToken(token) {
    if (!token.actorLink && token.actor) trackInventory(token.actor);
  }
  Hooks.on("canvasReady", canvas => {
    for (const token of canvas.scene.tokens) trackToken(token);
  });
  Hooks.on("createToken", token => { if (token.parent === globalThis.canvas?.scene) trackToken(token); });
  Hooks.on("updateToken", (token, changes) => {
    if (token.parent !== globalThis.canvas?.scene || !("actorId" in changes || "actorLink" in changes)) return;
    for (const item of timed.keys()) if (item.actor?.token === token) timed.delete(item);
    trackToken(token);
  });
  const trackChassis = (item, removed = false) => {
    const previous = batteryMounts.get(item);
    const current = removed ? null : batteryMount(item);
    if (current) batteryMounts.set(item, current);
    else batteryMounts.delete(item);
    if (previous !== current && chassisConfig(previous)) track(previous);
    if (chassisConfig(current)) track(current);
  };
  for (const hook of ["createItem", "updateItem"]) Hooks.on(hook, item => {
    track(item, hook === "createItem");
    trackChassis(item);
  });
  Hooks.on("deleteItem", item => {
    timed.delete(item);
    trackChassis(item, true);
  });
  Hooks.on("deleteActor", actor => {
    for (const item of timed.keys()) if (item.actor === actor) timed.delete(item);
  });
  Hooks.on("canvasTearDown", () => {
    for (const item of timed.keys()) if (item.actor?.isToken) timed.delete(item);
  });
  Hooks.on("deleteToken", token => {
    for (const item of timed.keys()) if (item.actor?.token === token) timed.delete(item);
  });
  Hooks.on("updateWorldTime", (time, delta) => {
    if (!delta) return;
    const due = new Map();
    for (const item of timed.crossed(time - delta, time)) {
      const actor = item.actor;
      if (!actor || actor.items.get(item.id) !== item) { timed.delete(item); continue; }
      if (!due.has(actor)) due.set(actor, []);
      due.get(actor).push(item);
    }
    for (const [actor, items] of due) {
      actor.reset();
      actor.render(false);
      for (const item of items) {
        item.render(false);
        if (time >= timed.get(item)?.expiresAt
          && (item.type === "gear" || item.type === "weapon" && item.getFlag(MODULE_ID, "gearToggleState")?.id))
          Hooks.callAll("swadeBetterCombatGearChargeTimer", item);
      }
    }
  });
  const prototype = CONFIG.Item.documentClass.prototype;
  wrapMethod(prototype, "canExpendResources", function (original, cost = 1) {
    if (!usesBetterCombatAmmo(this)) return original(cost);
    return this.system.isMelee || !attackUsesAmmo(this, "ranged") || hasAttackAmmo(this, whole(cost));
  });
  wrapMethod(prototype, "consume", function (original, ...args) {
    if (isAmmunition(this)) return this.sheet.render({force: true});
    if (usesBetterCombatAmmo(this)) return true;
    return original(...args);
  });
  wrapMethod(prototype, "reload", async function (original, ...args) {
    if (usesBetterCombatAmmo(this)) return openReload(this);
    if (this.isOwner && this.actor?.isOwner && requiresRunningReload(this) && game.settings.get("swade", "ammoManagement")
      && Number(this.system.currentShots) < Number(this.system.shots) && !await approveRunningReload(this)) return null;
    return original(...args);
  });
  wrapMethod(prototype, "removeAmmo", function (original, ...args) {
    return usesBetterCombatAmmo(this) ? openReload(this, "unload") : original(...args);
  });
  wrapMethod(prototype, "prepareDerivedData", function (original, ...args) {
    const result = original(...args);
    applyAttachments(this);
    const data = equipmentData(this);
    const trackAmmo = usesBetterCombatAmmo(this);
    if (!data.powered && !trackAmmo) return result;
    if (this.type === "armor") {
      const power = Array.isArray(data.poweredActions)
        ? ["hit", "damage-taken"].map(event => powerState(this, null, event)).find(state => state.available) ?? powerState(this, null, "hit")
        : powerState(this, null, chargeTrigger(this));
      if (power.available) {
        this.system.armor = Math.max(0, this.system.armor + (Number(power.pack.profile.armor) || 0));
        this.system.toughness = Math.max(0, this.system.toughness + (Number(power.pack.profile.toughness) || 0));
        this.system.isHeavyArmor ||= power.pack.profile.heavy === true;
      } else if (data.requiresPower) {
        this.system.armor = 0;
        this.system.toughness = 0;
        this.system.isHeavyArmor = false;
      }
    }
    if ("weight" in this.system) {
      const ammo = trackAmmo && ammoState(this);
      const ammoWeight = (ammo?.profile?.weight ?? 0) * (ammo?.magazine ? 1 : ammo?.rounds ?? 0);
      this.system.weight += ((data.powered ? data.pack?.profile.weight ?? 0 : 0) + ammoWeight)
        / Math.max(1, whole(this.system.quantity));
    }
    return result;
  });
}
