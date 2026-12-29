import {t} from "./i18n.mjs";
import {MODULE_ID} from "./shared.mjs";

const legacyId = "swade-better-setting";
const levels = ["dim", "dark", "pitch"];
const defaults = [0.5, 0.8, 0.9];
const visualSkills = new Set(["fighting", "shooting", "athletics", "notice", "thievery", "repair", "healing", "survival", "driving", "piloting", "boating"]);
const automatedRolls = new WeakMap();
const text = key => t(`${MODULE_ID}.Illumination.${key}`);
const setting = key => game.settings.get(MODULE_ID, key);

export const LIGHT_FLAGS = Object.freeze(["bright-light", "dim-light", "dark-light", "pitch-dark-light"]);
export function illuminationFlags(penalty, suffersPenalty = true) {
  const flag = LIGHT_FLAGS[Math.min(3, Math.max(0, Math.abs(penalty) / 2))];
  return penalty < 0 && suffersPenalty ? [flag, `${flag}-penalty`] : [flag];
}
const darkDetection = ["seeAll", "senseAll", "feelTremor", "senseInvisibility", "blindsight", "tremorsense"];
const asDocument = token => token?.document ?? token;

function detects(source, target, id, mode) {
  const vision = source.object?.vision;
  const detector = globalThis.CONFIG?.Canvas?.detectionModes?.[id];
  if (!vision?.los || !mode?.enabled || !detector) return false;
  const object = target.object ?? null;
  const level = target.parent?.levels?.get(target.level) ?? canvas.level;
  const points = target.getVisibilityTestPoints?.() ?? [{...target.getCenterPoint(), elevation: target.elevation ?? 0}];
  const tests = points.map(point => ({point, level, los: new Map()}));
  return !!detector.testVisibility(vision, mode, {object, level, tests});
}

export function visionPenalty(actor, penalty, source, target = source) {
  source = asDocument(source);
  target = asDocument(target);
  const result = {value:penalty};
  globalThis.Hooks?.callAll?.("swadeBetterCombatIlluminationPenalty",actor,penalty,source,target,result);
  if (penalty >= 0 || result.value===0) return result.value;
  const fantasy = globalThis.game?.modules?.get("swade-better-setting")?.api?.fantasyVision?.(actor, penalty, source, target) ?? penalty;
  if (penalty >= -4 && globalThis.game?.modules?.get("swade-better-vehicles")?.api?.vehicleNightVision?.(source)) return 0;
  const sight = source?.sight;
  if (sight?.enabled && target) {
    const modes = source.detectionModes ?? {};
    if (darkDetection.some(id => detects(source, target, id, modes[id]))) return 0;
    const vision = source.object?.vision;
    const blinded = vision?.blinded?.darkness || source.hasStatusEffect?.(globalThis.CONFIG?.specialStatusEffects?.BLIND || "blind");
    if (!blinded && sight.visionMode === "darkvision" && modes.basicSight?.enabled !== false) {
      const range = Math.min(sight.range ?? Infinity, modes.basicSight?.range ?? Infinity);
      if (source === target) return 0;
      const canTest = vision?.los && globalThis.CONFIG?.Canvas?.detectionModes?.basicSight;
      if (canTest ? detects(source, target, "basicSight", {enabled: true, range}) :
        (sight.angle ?? 360) >= 360 && (source.parent?.grid?.measurePath([source.getCenterPoint(), target.getCenterPoint()]).distance ?? Infinity) <= range) return 0;
    }
    if (!blinded && penalty >= -4 && ["lowLiVis", "lowLightVision"].includes(sight.visionMode)) return 0;
  }
  if (penalty >= -4 && actor?.items?.some(item => item.system.swid === "low-light-vision")) return 0;
  return Math.max(fantasy,result.value);
}
function sourceToken(actor) {
  if (actor.token?.object) return actor.token.object;
  const tokens = actor.getActiveTokens?.() ?? [];
  return tokens.find(token => token.controlled) ?? tokens[0];
}
export function darknessPenalty(darkness, thresholds = defaults) {
  for (let i = 2; i >= 0; i--) if (darkness >= thresholds[i]) return -2 * (i + 1);
  return 0;
}
export function registerIllumination() {
  const world = game.settings.storage.get("world");
  const register = (key, options) => {
    const previous = world.getSetting(`${legacyId}.${key}`)?.value;
    game.settings.register(MODULE_ID, key, {scope: "world", config: true, ...options, default: previous ?? options.default});
  };
  register("illuminationEnabled", {name: text("Enable"), type: Boolean, default: true});
  levels.forEach((level, index) => register(`illumination-${level}`, {
    name: text(level), ...(level === "dim" ? {hint: text("AmbientDimHint")} : {}),
    type: Number, default: defaults[index], range: {min: 0, max: 1, step: 0.05}
  }));
  Hooks.on("renderSettingsConfig", (_app, html) => {
    const root = html instanceof HTMLElement ? html : html?.[0];
    if (!root || root.querySelector(".better-combat-illumination-settings")) return;
    const rows = ["illuminationEnabled", ...levels.map(level => `illumination-${level}`)].map(key =>
      root.querySelector(`[name="${MODULE_ID}.${key}"]`)?.closest(".form-group")).filter(Boolean);
    if (!rows.length) return;
    const accordion = document.createElement("details"), summary = document.createElement("summary");
    summary.textContent = text("Title"); accordion.className = "better-combat-illumination-settings";
    rows[0].before(accordion); accordion.append(summary, ...rows);
    const toggle = rows[0].querySelector("input");
    const refresh = () => rows.slice(1).forEach(row => row.hidden = !toggle.checked);
    toggle.addEventListener("change", refresh); refresh();
  });
}

function penaltyAt(token) {
  const document = token.document ?? token;
  const point = {...document.getCenterPoint(), elevation: document.elevation};
  const thresholds = levels.map(level => setting(`illumination-${level}`)).sort((a, b) => a - b);
  let penalty = darknessPenalty(canvas.effects.getDarknessLevel(point), thresholds);
  const global = canvas.environment?.globalLightSource;
  const bright = source => source.data.bright > 0 && (source === global
    || Math.hypot(point.x - source.x, point.y - source.y) <= source.data.bright);
  if (penalty < 0) {
    if (canvas.effects.testInsideLight(point, {condition: bright})) penalty = 0;
    else if (penalty < -2 && canvas.effects.testInsideLight(point)) penalty = -2;
  }
  for (const region of document.regions ?? []) for (const behavior of region.behaviors ?? []) {
    if (!behavior.disabled && behavior.type === "attackModifiers") {
      const index = levels.indexOf(behavior.system.illumination);
      if (index >= 0) penalty = Math.min(penalty, -2 * (index + 1));
    }
  }
  return penalty;
}

export function usesAutomaticIllumination(roll) {
  return automatedRolls.has(roll);
}
export function illuminationRelief(roll) {
  return automatedRolls.get(roll);
}

export function installIllumination() {
  // Resolve in token context, so linked copies of one actor can be in different light.
  // The hook is read-only and never writes generated flags back into the document.
  Hooks.on("swadeBetterEffectsDocumentFlags", (document, token, flags) => {
    if (!document || !globalThis.canvas?.ready) return;
    let actor;
    if (document.documentName === "Token") { token = document; actor = document.actor; }
    else if (document.documentName === "Actor") {
      actor = document;
      token ??= sourceToken(actor) ?? actor.token;
    } else return;
    if (!token || (token.document ?? token).parent?.id !== canvas.scene?.id) return;
    const penalty = penaltyAt(token);
    const suffers = setting("illuminationEnabled") && visionPenalty(actor, penalty, token) < 0;
    flags.push(...illuminationFlags(penalty, suffers));
  });
  const apply = (actor, trait, roll, modifiers, options = {}) => {
    if (!setting("illuminationEnabled") || !globalThis.canvas?.ready) return;
    const skill = typeof trait === "object" ? trait : null;
    const swid = skill?.system.swid ?? skill?.name?.toLowerCase();
    const item = typeof options.item === "string" ? actor.items.get(options.item) : options.item;
    if (!visualSkills.has(swid) && item?.type !== "power" && item?.type !== "weapon" && trait !== "agility") return;
    const source = (item?.actor?.type === "vehicle" && item.actor !== actor ? sourceToken(item.actor) : null) ?? sourceToken(actor);
    if (!source) return;
    options.betterCombatAutomaticIllumination = true;
    automatedRolls.set(roll, null);
    const suppression = options.betterCombatSuppression;
    const targets = suppression ? [{getCenterPoint: () => suppression.point, elevation: suppression.point.elevation,
      regions: suppression.regions}] : [...game.user.targets];
    const recipients = targets.length ? targets : [source];
    const catalog = CONFIG.SWADE.rollModifiers.illumination.modifiers;
    const labels = new Set(Object.values(catalog).flatMap(mod => [mod.label, game.i18n.localize(mod.label)]));
    const existing = modifiers.filter(mod => labels.has(mod.label));
    const penalties = recipients.map((target, index) => {
      const local = penaltyAt(target);
      const raw = !suppression && index === 0 ? Math.min(local, ...existing.map(mod => Number(mod.value))) : local;
      return {uuid: asDocument(target)?.uuid, value: visionPenalty(actor, raw, source, target), raw};
    });
    const penalty = Math.min(...penalties.map(result => result.value));
    for (let i = modifiers.length - 1; i >= 0; i--) if (labels.has(modifiers[i].label)) modifiers.splice(i, 1);
    if (!penalty) return;
    const worst = penalties.find(entry=>entry.value===penalty);
    const level = levels[Math.min(2, Math.max(0, Math.ceil(Math.abs(worst.raw) / 2) - 1))];
    const modifier = {...catalog[level], label: game.i18n.localize(catalog[level].label), value: penalty, ignore: false};
    modifiers.push(modifier);
    if (!suppression && penalties.length > 1 && penalties.some(result => result.value !== result.raw)) {
      automatedRolls.set(roll, {modifier, targets: new Map(penalties.map(result => [result.uuid, result.value - penalty]))});
    }
  };
  Hooks.on("swadePreRollSkill", apply);
  Hooks.on("swadePreRollAttribute", apply);
}
