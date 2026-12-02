import {equipmentData} from "./equipment.mjs";
import {MODULE_ID, report} from "./shared.mjs";
import {BREACHING_ACCUMULATOR, SLEDGE_CHARGED_DAMAGE, STUN_CHARGE_ACTION, STUN_CHARGE_COST, usesStunCharge} from "./stun-charge-rules.mjs";

const sledgeUuid = "Compendium.swade-better-combat.weapons.Item.b02e845f60c8df38";
const previousCharge = "Rolling its damage expends an installed Breaching Accumulator and grants AP 2, Heavy Weapon, and a d10 Raise die for that roll.";
const previousHit = "On a hit against a selected target, an installed Breaching Accumulator is expended to grant AP 2, Heavy Weapon, and a d10 Raise die.";
const previousUnwieldy = "Unwieldy gives −2 to conceal and requires an action and an Agility roll to draw.";

export function breachingSledgeUpdate(item) {
  const prefix = `flags.${MODULE_ID}`;
  const supply = item.getFlag(MODULE_ID, "supply");
  if (supply?.code === BREACHING_ACCUMULATOR && supply.raiseDie) return {[`${prefix}.supply.raiseDie`]: 0};
  const data = equipmentData(item);
  const stockSledge = item._stats?.compendiumSource === sledgeUuid || /^breach(?:ing)? sledge$/i.test(item.name);
  if (item.type !== "weapon" || !stockSledge || !data.packs?.some(pack => pack.code === BREACHING_ACCUMULATOR)) return {};
  const update = {};
  if (data.pack?.profile?.code === BREACHING_ACCUMULATOR && data.pack.profile.raiseDie)
    update[`${prefix}.equipment.pack.profile.raiseDie`] = 0;
  const actions = item._source.system.actions?.additional ?? {};
  const key = Object.keys(actions).find(id => usesStunCharge(actions[id])) ?? (actions.stunCharge ? "bcStunCharge" : "stunCharge");
  if (!usesStunCharge(actions[key])) update[`system.actions.additional.${key}`] = STUN_CHARGE_ACTION;
  if (!data.actions?.[key]) update[`${prefix}.equipment.actions.${key}`] = STUN_CHARGE_COST;
  const description = item._source.system.description ?? "", notes = item._source.system.notes ?? "";
  const newNotes = notes.replace(/^Unwieldy\s*;\s*|;\s*Unwieldy(?=\s*;|$)|^Unwieldy$/ig, "")
    .replace("Charge grants AP 2, Heavy Weapon, and d10 Raise damage.", "Charge grants AP 2, Heavy Weapon, and Stun Charge.");
  const newDescription = description.replace(previousCharge, SLEDGE_CHARGED_DAMAGE).replace(previousHit, SLEDGE_CHARGED_DAMAGE)
    .replace(previousUnwieldy + " ", "").replace(previousUnwieldy, "")
    .replace(/Unpowered (?:damage|hits) use[s]? Str\+d10 and the normal d6 Raise die\./, "Base damage is Str+d10 with the normal d6 Raise die.");
  if (newNotes !== notes) update["system.notes"] = newNotes;
  if (newDescription !== description) update["system.description"] = newDescription;
  return update;
}

export function registerBreachingSledgeMigration() {
  const authority = () => game.users.activeGM?.id === game.user.id;
  const migrate = async items => {
    if (!authority()) return;
    for (const item of items) {
      const update = breachingSledgeUpdate(item);
      if (Object.keys(update).length) await item.update(update).catch(report);
    }
  };
  Hooks.once("ready", () => migrate([...game.items, ...[...game.actors].flatMap(actor => actor.items.contents)]).catch(report));
  Hooks.on("canvasReady", canvas => {
    const actors = canvas.tokens.placeables.filter(token => !token.document.actorLink).map(token => token.actor).filter(Boolean);
    void migrate(actors.flatMap(actor => actor.items.contents)).catch(report);
  });
  Hooks.on("createItem", item => { if (!item.pack) void migrate([item]).catch(report); });
}
