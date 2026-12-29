export const MODULE_ID = "swade-better-combat";

const slug = value => String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-");
export const hasCombatEdge = (actor, id) => actor?.itemTypes?.edge?.some(item =>
  [slug(item.name), slug(item.system.swid)].includes(id)) ?? false;

export function combatActionTaken(actor, detail) {
  globalThis.Hooks?.callAll?.("swadeBetterCombatActionTaken", actor, detail);
}

export function optionalFlag(document, scope, key) {
  const stored = document?.flags?.[scope]?.[key];
  if (stored !== undefined) return stored;
  // Foundry v14's getFlag throws for disabled module scopes. Inline chat
  // messages can proxy their flags through getFlag while the module is active.
  const scopes = globalThis.game?.getPackageScopes?.();
  return scopes && !scopes.includes(scope) ? undefined : document?.getFlag?.(scope, key);
}

export function calledShotFor(message) {
  const scope = "swade-better-called-shots";
  if (message?.flags?.[MODULE_ID]?.attack?.bystandersApplied && !message.flags?.[scope]?.shot) return undefined;
  return optionalFlag(message, scope, "shot") ?? message?.significantRoll?.options?.[scope];
}

export function wrapMethod(object, key, wrapper) {
  const original = object?.[key];
  if (typeof original !== "function") return;
  object[key] = function (...args) {
    return wrapper.call(this, original.bind(this), ...args);
  };
}

export function report(error) {
  ui.notifications.error(error.message, {console: true});
}

export function tokensFor(message, targets = message.getFlag("swade", "targets") ?? []) {
  return [...new Set(targets.map(target => target.uuid))].map(uuid => foundry.utils.fromUuidSync(uuid)).filter(token => token?.actor);
}

export function attackSkill(skill, {includeAthletics = false} = {}) {
  const types = includeAthletics ? ["fighting", "shooting", "athletics"] : ["fighting", "shooting"];
  const id = skill?.system?.swid?.toLowerCase();
  if (types.includes(id)) return id;
  const name = skill?.name?.trim().toLowerCase();
  return types.find(key => name === key || name === game.i18n.localize(
    "SWADE.Skills." + key[0].toUpperCase() + key.slice(1)
  ).toLowerCase());
}

export const isAttackWeapon = item => item?.type === "weapon" || item?.type === "shield" && !!item.system?.damage?.trim();

export function attackKind(item, skill, action) {
  if (item.type === "power") return "ranged";
  const trait = item.system.actions?.additional?.[action]?.override || item.system.actions?.trait;
  const kind = attackSkill(skill, {includeAthletics: true}) ?? attackSkill({name: trait}, {includeAthletics: true});
  return (item.system.isMelee && !item.system.isRanged) || kind === "fighting" ? "melee" : "ranged";
}

export function isOffensive(item, action) {
  if (["resist", "macro", "damage"].includes(item.system.actions?.additional?.[action]?.type)) return false;
  return isAttackWeapon(item) || item.type === "power" && !!item.system.damage
    && !Object.values(item.system.templates ?? {}).some(Boolean);
}
