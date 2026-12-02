import {MODULE_ID} from "./shared.mjs";

export const aimActionId = "bcAimAction00001";
const macroId = "bcAimMacro000001";
export const aimMacroUuid = `Compendium.${MODULE_ID}.action-macros.Macro.${macroId}`;
const img = "systems/swade/assets/icons/status/status_aiming.svg";

export const aimAction = {_id: aimActionId, type: "action", name: "Aim", img,
  system: {swid: "aim", description: "<p>Spend your turn aiming at one target. Your first attack on the next turn gains +2 or ignores up to 4 points of Range, Cover, Called Shot, Scale, or Speed penalties against that target.</p>",
    actions: {additional: {aim: {type: "macro", name: "Aim", uuid: aimMacroUuid, macroActor: "self", resourcesUsed: 0}}}},
  flags: {[MODULE_ID]: {actionKind: "aim"}}};

export const aimMacro = {_id: macroId, type: "script", scope: "global", name: "Aim", img,
  command: `return game.modules.get("${MODULE_ID}")?.api?.aim(scope.item?.actor ?? actor);`,
  ownership: {default: 1}, flags: {}, folder: null, sort: 0};
