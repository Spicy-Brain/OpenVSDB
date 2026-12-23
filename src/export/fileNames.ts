/** A file name as close to `name` as every file system allows. */
export function sanitizeFileName(name: string): string {
  return (
    name
      // eslint-disable-next-line no-control-regex
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/^\s+|[\s.]+$/g, '') || 'database'
  );
}

/** One file name per name, none of which would overwrite another. */
export function uniqueFileNames(names: string[]): string[] {
  const taken = new Set<string>();
  // Names that differ in case only are one file on macOS and Windows.
  const claim = (name: string) => {
    const key = name.normalize('NFC').toLowerCase();
    return !taken.has(key) && Boolean(taken.add(key));
  };
  return names.map((name) => {
    const base = sanitizeFileName(name);
    let unique = base;
    for (let number = 2; !claim(unique); number += 1) {
      unique = `${base} (${number})`;
    }
    return unique;
  });
}
