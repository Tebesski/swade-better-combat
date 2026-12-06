export const soundTriggers = Object.freeze({
  wound: "Actor takes a wound",
  attacked: "Actor is attacked",
  effect: "Actor receives an effect",
  incapacitated: "Actor becomes incapacitated",
  attack: "Actor attacks",
  action: "Actor takes an action",
  moveStart: "Actor starts moving",
  moveEnd: "Actor finishes moving",
  turn: "Actor begins their turn"
});

export const soundFlagSources = Object.freeze({
  roll: "Roll flags",
  opposed: "Opposed roll flags",
  actor: "Actor flags",
  attacker: "Attacker flags",
  target: "Target flags",
  item: "Item flags"
});

const cleanName = value => String(value ?? "").trim().toLowerCase();
const noRules = Object.freeze([]);

export function actorPatterns(value) {
  return [...new Set(String(value ?? "").split(",").map(name => name.trim()).filter(Boolean))];
}

function glob(pattern) {
  const [prefix, ...parts] = cleanName(pattern).split(/\*+/);
  if (!parts.length) return name => name === prefix;
  const suffix = parts.pop();
  return name => {
    const limit = name.length - suffix.length;
    if (prefix.length > limit || !name.startsWith(prefix) || !name.endsWith(suffix)) return false;
    let index = prefix.length;
    for (const part of parts) {
      const start = name.indexOf(part, index);
      if (start === -1 || start + part.length > limit) return false;
      index = start + part.length;
    }
    return true;
  };
}

export function missingActorPatterns(value, names) {
  return actorPatterns(value).filter(pattern => {
    const normalized = cleanName(pattern);
    if (!normalized.includes("*")) return !names.has(normalized);
    const matches = glob(normalized);
    for (const name of names) if (matches(name)) return false;
    return true;
  });
}

function flagPredicate(source, expression) {
  const alternatives = String(expression ?? "").split(";").map(group => group.split(",").flatMap(raw => {
    const flag = raw.trim();
    const negate = flag.startsWith("!");
    const value = negate ? flag.slice(1).trim() : flag;
    if (!/[a-z0-9*]/i.test(value.normalize("NFKD"))) return [];
    const node = {op: "flag", source, flag: value};
    return [negate ? {op: "not", child: node} : node];
  })).filter(group => group.length);
  if (!alternatives.length) return null;
  return {op: "any", children: alternatives.map(children => ({op: "all", children}))};
}

export function compileSoundRules(entries) {
  const byTrigger = new Map();
  for (const entry of entries ?? []) {
    const patterns = [...new Set(actorPatterns(entry.actors).map(cleanName))];
    if (!patterns.length) continue;
    for (const sound of entry.sounds ?? []) {
      const src = String(sound.src ?? "").trim();
      if (!src || !Object.hasOwn(soundTriggers, sound.trigger)) continue;
      const delay = Math.min(2_147_483_647, Math.max(0, Math.trunc(Number(sound.delay) || 0)));
      const predicates = Object.entries(sound.flags ?? {}).flatMap(([source, expression]) => {
        if (!Object.hasOwn(soundFlagSources, source)) return [];
        const predicate = flagPredicate(source, expression);
        return predicate ? [{source, predicate}] : [];
      });
      const effect = cleanName(sound.effect);
      const rule = {src, delay, predicates, result: sound.result || "", shield: sound.shield || "",
        needsOutcome: !!sound.result || predicates.some(({source}) => source === "roll"),
        effect: effect ? glob(effect) : null};
      let index = byTrigger.get(sound.trigger);
      if (!index) {
        index = {exact: new Map(), wildcard: [], cache: new Map()};
        byTrigger.set(sound.trigger, index);
      }
      const wildcards = patterns.filter(pattern => pattern.includes("*")).map(glob);
      if (wildcards.length) index.wildcard.push({rule, wildcards});
      for (const name of patterns.filter(pattern => !pattern.includes("*"))) {
        let rules = index.exact.get(name);
        if (!rules) index.exact.set(name, rules = []);
        rules.push(rule);
      }
    }
  }

  return {
    has: trigger => byTrigger.has(trigger),
    forActor(trigger, name) {
      const index = byTrigger.get(trigger);
      if (!index || !name) return noRules;
      const key = cleanName(name);
      const exact = index.exact.get(key) ?? noRules;
      if (!index.wildcard.length) return exact;
      if (index.cache.has(key)) return index.cache.get(key);
      const matches = new Set(exact);
      for (const {rule, wildcards} of index.wildcard) {
        if (wildcards.some(match => match(key))) matches.add(rule);
      }
      if (index.cache.size >= 256) index.cache.delete(index.cache.keys().next().value);
      const rules = [...matches];
      index.cache.set(key, rules);
      return rules;
    }
  };
}

export function chooseSound(rules, event, testPredicate, random = Math.random) {
  const matches = rules.filter(rule => {
    if (rule.result && rule.result !== event.result) return false;
    if (rule.shield && event.hasShield() !== (rule.shield === "equipped")) return false;
    if (rule.effect && ![event.effect?.name, ...event.effect?.statuses ?? []].some(name => name && rule.effect(cleanName(name)))) return false;
    return rule.predicates.every(({source, predicate}) => testPredicate?.(predicate, event.flagContext(source)));
  });
  return matches.length && matches[Math.floor(random() * matches.length)] || undefined;
}
