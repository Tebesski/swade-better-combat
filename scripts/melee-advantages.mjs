import {mountParent} from "./attachments.mjs";
import {isAttackWeapon, optionalFlag} from "./shared.mjs";

const naturalWeaponText = /\bnatural weapons?\b/i;
const naturalWeaponName = /^(?:bite|claws?|fangs?|talons?|horns?|gore)$/i;
const unarmedName = /^(?:unarmed(?:[ -](?:attack|strike))?|fists?)$/i;

export function isDefaultUnarmed(item) {
  return item.flags?.["swade-better-setting"]?.defaultUnarmed === true;
}

function isNaturalWeapon(item) {
  if (isDefaultUnarmed(item)) return false;
  const {isNaturalWeapon, category, notes, swid} = item.system;
  return isNaturalWeapon || optionalFlag(item, "swade-grid-inventory", "naturalWeapon")
    || naturalWeaponText.test(category ?? "") || naturalWeaponText.test(notes ?? "")
    || [swid, item.name].some(value => naturalWeaponName.test(value?.trim()));
}

function isHeldWeapon(item) {
  return item.isReadied && !item.system.isVehicular && !isDefaultUnarmed(item)
    && ![item.system.swid, item.name].some(value => unarmedName.test(value?.trim()));
}

export function isArmedForMelee(item) {
  return isAttackWeapon(item) && item.system.isMelee && (isHeldWeapon(item) || isNaturalWeapon(item));
}

export function wieldsTwoMeleeWeapons(actor) {
  const {MAIN_HAND, OFF_HAND} = CONFIG.SWADE.CONST.EQUIP_STATE;
  const hands = new Set();
  for (const item of [...actor.itemTypes?.weapon ?? [], ...actor.itemTypes?.shield ?? []]) {
    if (isArmedForMelee(item) && !isNaturalWeapon(item)) {
      hands.add((mountParent(item) ?? item).system.equipStatus);
    }
  }
  return hands.has(MAIN_HAND) && hands.has(OFF_HAND);
}

export function defenderWeaponCount(actor) {
  if (!actor || actor.itemTypes?.shield?.some(item => item.isReadied)) return null;
  if (actor.itemTypes?.edge?.some(item => [item.system.swid, item.name]
    .some(value => /^martial[ -](?:artist|warrior)$/i.test(value?.trim())))) return null;
  if (actor.itemTypes?.ability?.some(item => [item.system.swid, item.name]
    .some(value => /^natural[ -]weapons?$/i.test(value?.trim()) || naturalWeaponName.test(value?.trim())))) return null;
  const weapons = actor.itemTypes?.weapon ?? [];
  if (weapons.some(isNaturalWeapon)) return null;
  return new Set(weapons.filter(isHeldWeapon).map(item => mountParent(item) ?? item)).size;
}
