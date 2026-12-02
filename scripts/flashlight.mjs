import {MODULE_ID} from "./shared.mjs";

const name = "Flashlight";
const img = "icons/sundries/lights/lantern-bullseye-signal-copper.webp";
const description = "<p>A weapon-mounted light with a cool-white 50° beam. It sheds bright light out to 20 feet and dim light out to 40 feet.</p>";

export function flashlightAttachment() {
  return {_id: "bcFlashlight0001", name, img, type: `${MODULE_ID}.attachment`,
    system: {quantity: 1, description}, flags: {[MODULE_ID]: {attachment: {slot: "underbarrel"}}},
    effects: [{_id: "bcFlashlightFx01", type: "base", name, img: "icons/svg/light.svg", description,
      transfer: false, system: {changes: [{key: "token.light", type: "override", phase: "initial", priority: null,
        value: {angle: 50, color: "#cde8ff", bright: 20, dim: 40, alpha: 0.45, luminosity: 0.5}}]},
      flags: {[MODULE_ID]: {attachmentEffectSource: {distanceUnit: "ft"}}}}]};
}

