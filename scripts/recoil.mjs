import {t} from "./i18n.mjs";

const recoilLabel = () => t("swade-better-combat.Recoil");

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
