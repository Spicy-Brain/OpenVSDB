/** A tab closes within a few milliseconds after its document was saved under another name. */
const CLOSES_WITHIN_MS = 1000;

interface Named {
  toString(): string;
}

/**
 * Recognises a document that goes on under another name: an untitled one that
 * was saved, or the file of a Save As. VS Code reports those as one document
 * being saved and another one closing. That both have the same text is not
 * enough, because then any copy that happens to be open would do.
 */
export class SaveAsTracker<Uri extends Named> {
  /** By the document being saved: those that have the same text. */
  private readonly candidates = new Map<string, Uri[]>();
  /** By the document that may be about to close: what it was saved as. */
  private readonly targets = new Map<string, { uri: Uri; at: number }>();

  /** Called before anything formats the text; from then on it may differ. */
  willSave(target: Uri, text: string, others: Array<{ uri: Uri; text: string }>): void {
    this.candidates.set(target.toString(), sameText(target, text, others));
  }

  /** VS Code does not announce a save that formats nothing, so then the texts still tell. */
  didSave(target: Uri, text: string, others: Array<{ uri: Uri; text: string }>, now = Date.now()): void {
    for (const source of this.candidates.get(target.toString()) ?? sameText(target, text, others)) {
      this.targets.set(source.toString(), { uri: target, at: now });
    }
    this.candidates.delete(target.toString());
  }

  /** The name under which a document that closes now goes on, if it does. */
  targetOf(closed: Uri, now = Date.now()): Uri | undefined {
    const target = this.targets.get(closed.toString());
    this.targets.delete(closed.toString());
    return target && now - target.at < CLOSES_WITHIN_MS ? target.uri : undefined;
  }
}

function sameText<Uri extends Named>(target: Uri, text: string, others: Array<{ uri: Uri; text: string }>): Uri[] {
  return others
    .filter((other) => other.text === text && other.uri.toString() !== target.toString())
    .map(({ uri }) => uri);
}
