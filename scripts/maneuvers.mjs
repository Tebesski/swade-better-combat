import {MODULE_ID} from "./shared.mjs";
import {t} from "./i18n.mjs";

const maneuvers = {
  wildAttack: {label: "SWADE.WildAttack", attack: 2, damage: 2},
  theDrop: {label: "The Drop", attack: 4, damage: 4},
  desperate2: {label: "SWADE.DesperateAttack.2", attack: 2, damage: -2},
  desperate4: {label: "SWADE.DesperateAttack.4", attack: 4, damage: -4}
};

function label(id) {
  const key = maneuvers[id].label;
  const translated = game.i18n.localize(key);
  if (id === "wildAttack" && translated === key) return t(`${MODULE_ID}.WildAttack`);
  if (id === "theDrop") return t(`${MODULE_ID}.TheDrop`);
  return translated;
}

function matchesManeuver(mod, id) {
  const maneuver = maneuvers[id];
  return !mod.ignore && [maneuver.label, label(id), ...(id.startsWith("desperate") ? ["Desperate Attack"] : [])].includes(mod.label)
    && Number(mod.value) === maneuver.attack;
}

export function forceWildAttack(modifiers) {
  const current = modifiers.find(mod => matchesManeuver({...mod, ignore: false}, "wildAttack"));
  if (current) current.ignore = false;
  else modifiers.push({label: label("wildAttack"), value: maneuvers.wildAttack.attack});
  for (const mod of modifiers) {
    if (matchesManeuver(mod, "desperate2") || matchesManeuver(mod, "desperate4")) mod.ignore = true;
  }
}

export function isWildAttackModifier(mod) {
  return !!mod && matchesManeuver(mod, "wildAttack");
}

export function hasTheDrop(modifiers) {
  return modifiers.some(mod => matchesManeuver(mod, "theDrop"));
}

export function selectedManeuvers(roll, melee) {
  const matched = Object.keys(maneuvers).filter(id => (melee || id === "theDrop") &&
    roll.modifiers.some(mod => matchesManeuver(mod, id)));
  if (matched.includes("wildAttack")) return matched.filter(id => !id.startsWith("desperate"));
  return matched.includes("desperate4") ? matched.filter(id => id !== "desperate2") : matched;
}

export function maneuverDamageModifiers(message, actor) {
  const attack = message.getFlag(MODULE_ID, "attack");
  const legacy = message.flags?.["swade-better-called-shots"]?.maneuvers;
  return (attack?.maneuvers ?? legacy?.selected ?? []).filter(id => Object.hasOwn(maneuvers, id))
    .flatMap(id => {
      if (id !== "wildAttack") return [{label: label(id), value: maneuvers[id].damage}];
      const native = actor?.statuses?.has("wild-attack") && actor.system.stats?.globalMods?.damage?.some(mod =>
        [label(id), maneuvers[id].label].includes(mod.label));
      if (native) return [];
      const value = Number(actor?.getFlag?.("swade", "wildAttackDamage"));
      return [{label: label(id), value: Number.isFinite(value) && value > 0 ? value : maneuvers[id].damage}];
    });
}

export function registerManeuvers() {
  const groups = CONFIG.SWADE.rollModifiers;
  for (const [id, maneuver] of Object.entries(maneuvers)) {
    groups.attack.modifiers[id] = {label: label(id), value: maneuver.attack};
    groups.damage.modifiers[id] = {label: label(id), value: maneuver.damage};
  }
}
