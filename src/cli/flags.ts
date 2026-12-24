// The words as `--flag value` pairs. A repeated or unknown flag, or a flag without a value, is undefined.
export function flagsOf(words: readonly string[], allowed: readonly string[]): Map<string, string> | undefined {
  const flags = new Map<string, string>();
  for (let index = 0; index < words.length; index += 2) {
    const flag = words[index];
    const value = words[index + 1];
    if (flag === undefined || value === undefined || !allowed.includes(flag) || flags.has(flag)) {
      return undefined;
    }
    flags.set(flag, value);
  }
  return flags;
}
