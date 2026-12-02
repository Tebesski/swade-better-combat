export const MODULE_ID = "swade-better-combat";

export function combatActionTaken(actor) {
  globalThis.Hooks?.callAll?.("swadeBetterCombatActionTaken", actor);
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

export function tokensFor(message) {
  const targets = message.getFlag("swade", "targets") ?? [];
  return [...new Set(targets.map(target => target.uuid))].map(uuid => foundry.utils.fromUuidSync(uuid)).filter(token => token?.actor);
}

export function attackSkill(skill) {
  const id = skill?.system?.swid?.toLowerCase();
  if (["fighting", "shooting"].includes(id)) return id;
  const name = skill?.name?.trim().toLowerCase();
  return ["fighting", "shooting"].find(key => name === key || name === game.i18n.localize(
    "SWADE.Skills." + key[0].toUpperCase() + key.slice(1)
  ).toLowerCase());
}

export function isOffensive(item, action) {
  if (["resist", "macro", "damage"].includes(item.system.actions?.additional?.[action]?.type)) return false;
  return item.type === "weapon" || item.type === "power" && !!item.system.damage
    && !Object.values(item.system.templates ?? {}).some(Boolean);
}
