export const ammoBehaviorLabels = {macro: "Execute macro", effect: "Apply Effect"};
export const ammoBehaviorTriggers = {use: "On use", shaken: "On inflicting Shaken", wounded: "On inflicting a Wound"};

export function ammoBehaviors(data) {
  return Object.fromEntries(Object.keys(ammoBehaviorLabels).flatMap(type => {
    const entry = data?.[type];
    const uuid = String(entry?.uuid ?? "").trim();
    return entry?.enabled && uuid && Object.hasOwn(ammoBehaviorTriggers, entry.when) ? [[type, {uuid, when: entry.when}]] : [];
  }));
}

export async function ammoBehaviorDocument(type, uuid) {
  const doc = await foundry.utils.fromUuid(uuid);
  if (!doc?.testUserPermission(game.user, "LIMITED")) return null;
  if (type === "macro") return doc.documentName === "Macro" && doc.canExecute ? doc : null;
  return doc.documentName === "ActiveEffect" || doc.documentName === "Item" && doc.effects?.size ? doc : null;
}

export function ammoBehaviorRules(profile, result) {
  const behaviors = Object.entries(profile?.ammoBehaviors ?? {}).flatMap(([type, {uuid, when}]) => {
    const matches = result ? (when === "shaken" && result.shaken || when === "wounded" && result.wounds > 0) : when === "use";
    return matches && Object.hasOwn(ammoBehaviorLabels, type) && uuid ? [{id: type, type, uuid}] : [];
  });
  return behaviors.length ? [{id: "ammunition", name: profile.shotName ?? profile.name, behaviors}] : [];
}
