import i18n from "./i18n";

/**
 * Translates a text written in English in the page itself. The English text is
 * the key: languages list it as "text.<English>" in lang/*.json, and it is shown
 * as is when they do not. Values go in as {{name}}, never by joining strings, so
 * that each language can put them where its grammar wants them.
 */
export function tr(text: string, values?: Record<string, string | number | undefined>): string {
  return i18n.t(`text.${text}`, { ...values, defaultValue: text, keySeparator: false, nsSeparator: false, interpolation: { skipOnVariables: true, escapeValue: false } });
}
