import english from '../lang/en.json' with {type: 'json'};
export function t(key, data = {}) {
  const i18n = globalThis.game?.i18n;
  const translated = i18n?.localize?.(key);
  const text = typeof translated === 'string' && translated !== key ? translated : english[key] ?? key.split('.').reduce((value, part) => value?.[part], english) ?? key;
  return String(text).replace(/\{(\w+)\}/g, (match, name) => Object.hasOwn(data, name) ? String(data[name]) : match);
}


