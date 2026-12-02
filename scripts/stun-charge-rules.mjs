export const STUN_CHARGE_ID = "stunCharge000000";
export const STUN_CHARGE_MACRO = `Compendium.swade-better-combat.macros.Macro.${STUN_CHARGE_ID}`;
export const BREACHING_ACCUMULATOR = "breaching-sledge-accumulator";
export const SLEDGE_CHARGED_DAMAGE = "Rolling its damage expends a Breaching Accumulator and grants AP 2 and Heavy Weapon for that roll. If the target takes damage, Stun Charge triggers.";
export const SLEDGE_NOTES = "Two-Handed; Mana-Tech; Charge grants AP 2, Heavy Weapon, and Stun Charge.";
export const STUN_CHARGE_ACTION = Object.freeze({name: "Stun Charge", type: "macro", uuid: STUN_CHARGE_MACRO, macroActor: "self"});
export const STUN_CHARGE_COST = Object.freeze({required: true, cost: 1, pack: BREACHING_ACCUMULATOR});
export const stunEffect = actor => actor?.effects?.find(effect => effect.active && effect.flags?.["swade-better-combat"]?.stunCharge);
export const usesStunCharge = action => action?.type === "macro" && action.uuid === STUN_CHARGE_MACRO;

export function stunChargeArmed(item, equipment, use) {
  if (!use.available || !use.cost) return false;
  return Object.entries(item.system.actions?.additional ?? {}).some(([id, action]) => {
    const rule = equipment.actions?.[id];
    return usesStunCharge(action) && rule?.cost > 0 && use.cost >= rule.cost && (!rule.pack || rule.pack === use.pack.profile.code);
  });
}

export function stunOutcome(roll) {
  if (roll.isCritfail || roll.total < 4) return "failure";
  return roll.total >= 8 ? "raise" : "success";
}
