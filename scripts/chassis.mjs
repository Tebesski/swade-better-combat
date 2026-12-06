import {MODULE_ID} from "./shared.mjs";

export const MOD_SLOT = "power-armour-mod";
export const chassisConfig = item => item?.type === "armor" ? item.getFlag?.(MODULE_ID, "chassis") : undefined;
export const chassisMod = item => item?.type === MODULE_ID + ".attachment" ? item.getFlag?.(MODULE_ID, "chassisMod") : undefined;
const now = () => globalThis.game?.time?.worldTime ?? 0;

export const chassisMounts = items => items.filter(item => chassisMod(item)?.group === "weapon-mount").length;
export const chassisWorn = item => Number(item?._source?.system?.equipStatus) === 3;

export function checkChassisFit(item, other) {
  if (item.type === "weapon") return other.filter(entry => entry.type === "weapon").length < chassisMounts(other);
  const mod = chassisMod(item);
  if (!mod) return false;
  if (other.filter(entry => chassisMod(entry)?.group === mod.group).length >= (mod.limit ?? Infinity)) return false;
  return other.filter(entry => entry.type === "weapon").length <= chassisMounts([...other, item]);
}

export function chassisPowerUnit(item, children) {
  const chassis = chassisConfig(item);
  const upgrade = children.map(chassisMod).find(mod => mod?.battery);
  return upgrade?.battery ?? chassis?.battery;
}

export function chassisExpiry(item, children, pack) {
  const base = chassisConfig(item)?.battery;
  if (!base || !Number.isFinite(pack?.expiresAt)) return pack?.expiresAt;
  return pack.expiresAt + Math.max(0, chassisPowerUnit(item, children).duration - base.duration);
}

export function chassisOperating(item, children) {
  const pack = item.getFlag(MODULE_ID, "equipment")?.pack;
  return chassisWorn(item) && !!pack && !pack.burned && pack.charge > 0
    && pack.remainingDuration !== 0 && !(now() < pack.readyAt) && (chassisExpiry(item, children, pack) ?? Infinity) > now();
}
