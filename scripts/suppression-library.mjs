import {MODULE_ID} from "./shared.mjs";

export const suppressionActionId = "bcSuppressAction";
const macroId = "bcSuppressMacro1";
export const suppressionMacroUuid = `Compendium.${MODULE_ID}.action-macros.Macro.${macroId}`;
const img = "icons/weapons/ammunition/ammo-clip-piercing.webp";
export const suppressionAction = {_id: suppressionActionId, name: "Suppressive Fire", type: "action", img,
  system: {swid: "suppressive-fire", description: "<p>Place a Medium Blast and resolve a Shooting roll against each target. Suppressive Fire spends three times the ammunition for the selected RoF.</p>",
    actions: {additional: {suppress: {type: "macro", name: "Suppressive Fire", uuid: suppressionMacroUuid, macroActor: "self", resourcesUsed: 0}}}},
  flags: {[MODULE_ID]: {actionKind: "suppressive-fire"}}};
export const suppressionMacro = {_id: macroId, name: "Suppressive Fire", type: "script", scope: "global", img,
  command: `return game.modules.get("${MODULE_ID}")?.api?.suppressiveFire(scope.item?.actor ?? actor, scope.item?.type === "weapon" ? {weapon: scope.item} : {});`,
  ownership: {default: 1}, flags: {}, folder: null, sort: 0};
