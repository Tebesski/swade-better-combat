import {t} from "./i18n.mjs";
import {wrapMethod} from "./shared.mjs";

const recoilLabel = () => t("swade-better-combat.Recoil");
const moved = new WeakMap();

function turnOf(token, combat) {
  if (!token || !combat?.started || combat.system?.awaitingNextRound || combat.combatant?.token?.uuid !== token.uuid) return null;
  return `${combat.id}:${combat.round}:${combat.combatant.id ?? combat.turn}`;
}

export function noteRecoilMovement(token, movement, combat) {
  const turn = turnOf(token, combat);
  if (!turn) return;
  const path = [movement.origin, ...(movement.passed?.waypoints ?? []), movement.destination].filter(Boolean);
  const [origin] = path;
  if (path.some(point => ["x", "y", "elevation"].some(key => (origin[key] ?? 0) !== (point[key] ?? 0)))) moved.set(token, turn);
}

export function installRecoilTracking() {
  wrapMethod(CONFIG.Token.documentClass.prototype, "_onUpdate", function (original, changes, options, ...args) {
    if (options?._clearMovementHistory || changes._movementHistory?.length === 0) moved.delete(this);
    return original(changes, options, ...args);
  });
  Hooks.on("moveToken", (token, movement) => noteRecoilMovement(token, movement, game.combat));
}

export function stationaryRecoil(source, attachment, combat = globalThis.game?.combat) {
  const turn = turnOf(source, combat);
  if (!turn || moved.get(source) === turn || source.movementHistory?.length > 1) return attachment;
  const edges = source.actor?.itemTypes?.edge ?? source.actor?.items ?? [];
  return edges.some(item => item.type === "edge" && (["rock-and-roll", "rock-n-roll"].includes(item.system.swid)
    || /^rock\s*(?:and|&|['’]?n['’]?)\s*roll!?$/i.test(item.name))) ? Math.max(2, attachment) : attachment;
}

function isRecoil(modifier) {
  if (Array.isArray(modifier.tags) && modifier.tags.includes("recoil")) return true;
  const label = modifier.label?.trim().toLowerCase();
  return ["recoil", "swade.recoil", "swadetools.recoil", recoilLabel().toLowerCase(),
    t("SWADE.Recoil").toLowerCase(), t("SWADETOOLS.Recoil").toLowerCase()].includes(label);
}

export function withRecoil(options, adjustment, action) {
  const additionalMods = [...options.additionalMods ?? []];
  if (action?.type === "trait" && Number(action.resourcesUsed) > 0) {
    const index = additionalMods.findIndex(mod => mod.label === action.name && Number(mod.value) < 0
      && Number(mod.value) === Number(action.modifier));
    if (index >= 0) {
      const mod = additionalMods[index];
      const tags = Array.isArray(mod.tags) ? mod.tags : typeof mod.tags === "string" ? [mod.tags] : [];
      additionalMods[index] = {...mod, tags: [...new Set([...tags, "recoil"])]};
    }
  }
  if (!additionalMods.some(isRecoil)) additionalMods.push({label: recoilLabel(), value: -2, fallbackRecoil: true});
  return {...options, additionalMods, betterCombatRecoil: adjustment};
}

export function adjustRecoil(modifiers, adjustment) {
  if (adjustment === undefined) return;
  const recoil = modifiers.filter(isRecoil);
  const chosen = recoil.find(mod => !mod.fallbackRecoil) ?? recoil[0];
  for (const mod of recoil) if (mod !== chosen) modifiers.splice(modifiers.indexOf(mod), 1);
  if (!chosen || !Number.isFinite(Number(chosen.value))) return;
  const value = Math.min(0, Number(chosen.value) + adjustment);
  const index = modifiers.indexOf(chosen);
  if (!value) modifiers.splice(index, 1);
  else modifiers[index] = {...chosen, value};
}
