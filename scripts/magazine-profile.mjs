import {damageBands} from "./range-damage.mjs";

export function magazineNames(value) {
  const names = Array.isArray(value) ? value : [...String(value ?? "").matchAll(/"((?:[^"]|"")*)"|([^,;\n"]+)/g)]
    .map(([, quoted, unquoted]) => quoted?.replaceAll('""', '"') ?? unquoted);
  const unique = [...new Set(names.map(name => String(name).trim()).filter(Boolean))];
  return unique.includes("*") ? ["*"] : unique;
}

export function formatMagazineNames(value) {
  return magazineNames(value).map(name => /[,;"\n]/.test(name) ? `"${name.replaceAll('"', '""')}"` : name).join(", ");
}

export function shotOverrides(data, profile) {
  const overrides = {};
  for (const key of ["damage", "range", "attackNote", "damageNote"]) {
    if (profile[key]) overrides[key] = profile[key];
  }
  for (const key of ["attack", "ap", "damageDieSteps", "rangeScale"]) {
    const value = data[key];
    if (value !== undefined && value !== null && value !== "" && Number.isFinite(Number(value))
      && (key !== "rangeScale" || Number(value) > 0)) overrides[key] = Number(value);
  }
  if (typeof data.heavy === "boolean") overrides.heavy = data.heavy;
  for (const key of ["flags", "applications"]) {
    if (profile[key]?.length) overrides[key] = profile[key];
  }
  if (profile.ammoBehaviors) overrides.ammoBehaviors = profile.ammoBehaviors;
  if (profile.damageOverride) overrides.damageOverride = profile.damageOverride;
  return overrides;
}

export function applyShotToMagazine(profile, shot) {
  if (!shot) return profile;
  const {overrides} = shot;
  const combined = {...profile, ...overrides, shotName: shot.name, shotVariant: shot.variant};
  if (overrides.ammoBehaviors) combined.ammoBehaviors = {...profile.ammoBehaviors, ...overrides.ammoBehaviors};
  if (overrides.damageOverride && typeof overrides.damageOverride === "object") {
    const inherited = typeof profile.damageOverride === "string"
      ? Object.fromEntries(damageBands.map(band => [band, profile.damageOverride])) : profile.damageOverride;
    combined.damageOverride = {...inherited, ...overrides.damageOverride};
  }
  return combined;
}
