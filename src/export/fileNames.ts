/** A file name as close to `name` as every file system allows. */
export function sanitizeFileName(name: string): string {
  return (
    name
      // eslint-disable-next-line no-control-regex
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/^\s+|[\s.]+$/g, '') || 'database'
  );
}

/** Names that differ in case only are one file on macOS and Windows. */
function fileKey(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

/** Which of `names` would replace one of the files that exist already. */
export function namesInUse(names: string[], existing: string[]): string[] {
  const taken = new Set(existing.map(fileKey));
  return names.filter((name) => taken.has(fileKey(name)));
}

/** One file name per name, none of which would overwrite another. */
export function uniqueFileNames(names: string[]): string[] {
  const taken = new Set<string>();
  const claim = (name: string) => !taken.has(fileKey(name)) && Boolean(taken.add(fileKey(name)));
  return names.map((name) => {
    const base = sanitizeFileName(name);
    let unique = base;
    for (let number = 2; !claim(unique); number += 1) {
      unique = `${base} (${number})`;
    }
    return unique;
  });
}
