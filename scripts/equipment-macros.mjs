import {MODULE_ID} from "./shared.mjs";

const macro = (id, name, kind, img) => ({
  _id: id, name, img, type: "script", scope: "global", ownership: {default: 1}, flags: {}, folder: null, sort: 0,
  command: `return game.modules.get("${MODULE_ID}")?.api?.manageEquipment("${kind}", {actor, token, item: scope.item});`
});

export const equipmentMacros = [
  macro("bcManageCharges1", "Manage charges", "charge", "icons/svg/lightning.svg"),
  macro("bcManageAmmo0001", "Manage ammunition", "ammo", "icons/weapons/ammunition/arrows-war-white.webp")
];
