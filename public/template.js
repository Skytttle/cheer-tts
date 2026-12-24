// Used by both the bot (what is said) and the alert (what is shown).

/** Takes out [key words] and [sound tags], leaving only the words of the message. */
export function stripTags(text) {
  return text.replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Fills in {name}, {bits} and {message}. */
export function fillTemplate(template, { name = '', bits = 0, message = '' }) {
  const values = { name, bits: bits.toLocaleString('en-US'), message };
  return (bits === 1 ? template.replace(/\{bits\} bits\b/g, '{bits} bit') : template)
    .replace(/\{(name|bits|message)\}/g, (_, key) => values[key])
    .replace(/\s+/g, ' ')
    .trim();
}
