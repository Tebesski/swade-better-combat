import {MODULE_ID} from "./shared.mjs";
import {t} from "./i18n.mjs";

const checks = new WeakSet();
const text = (key, data) => t(`${MODULE_ID}.RunningReload.${key}`, data);
const runningLabel = () => t("SWADE.Running");

export function requiresRunningReload(item) {
  if (item?.type !== "weapon") return false;
  const actor = item.actor;
  const names = new Set(["running", "swade.running", runningLabel().toLowerCase()]);
  return !!(actor?.statuses?.has("running") || (actor?.appliedEffects ?? actor?.effects ?? []).some(effect =>
    effect.active !== false && !effect.disabled && !effect.duration?.expired
      && (effect.statuses?.has("running") || effect.flags?.["swade-hud"]?.running
        || names.has(effect.name?.trim().toLowerCase()))));
}

export function addRunningReloadPenalty(_actor, attribute, _roll, modifiers, options) {
  if (attribute !== "agility" || !options?.betterCombatRunningReload) return;
  const names = new Set(["running", "swade.running", runningLabel().toLowerCase()]);
  for (let index = modifiers.length - 1; index >= 0; index--)
    if (names.has(modifiers[index].label?.trim().toLowerCase())) modifiers.splice(index, 1);
  modifiers.push({label: runningLabel(), value: -2});
}

export async function approveRunningReload(item) {
  if (!requiresRunningReload(item)) return true;
  const actor = item.actor;
  if (checks.has(actor)) return false;
  checks.add(actor);
  try {
    const escape = foundry.utils.escapeHTML;
    const title = text("Title");
    await ChatMessage.create({speaker: ChatMessage.getSpeaker({actor}),
      content: `<p>${text("Attempt", {actor: escape(actor.name), weapon: escape(item.name)})}</p>`},
    {messageMode: game.settings.get("core", "messageMode")});
    const roll = await actor.rollAttribute("agility", {title, betterCombatRunningReload: true, betterCombatSkipTargeting: true});
    const success = !!roll && !roll.isCritfail && Number(roll.total) >= (roll.targetNumber ?? 4);
    if (roll && !success) ui.notifications.info(text("Failure"));
    return success;
  } finally { checks.delete(actor); }
}
