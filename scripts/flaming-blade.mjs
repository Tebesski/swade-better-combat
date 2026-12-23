import {MODULE_ID} from "./shared.mjs";

export const flamingBladeEffect = Object.freeze({_id: "bcFlameTemplate1", name: "Flaming Blade", img: "icons/svg/fire.svg",
  type: "base", disabled: true, transfer: false, duration: {value: 5, units: "rounds", expiry: null},
  flags: {[MODULE_ID]: {usableDamage: {bonus: 4, flags: ["fire"]}}}});
