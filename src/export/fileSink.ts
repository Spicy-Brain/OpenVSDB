import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as vscode from 'vscode';

const BUFFER_SIZE = 64 * 1024;

/**
 * Write a file piece by piece. The target only appears once `produce` has
 * finished, so a failed or cancelled export never leaves half a file that
 * looks like a whole one, or destroys the file it was going to replace.
 */
export async function writeFile<T>(
  uri: vscode.Uri,
  produce: (write: (text: string) => Promise<void>) => Promise<T>,
): Promise<T> {
  if (uri.scheme !== 'file') {
    // Virtual file systems only take whole files.
    const chunks: string[] = [];
    const result = await produce(async (text) => {
      chunks.push(text);
    });
    await vscode.workspace.fs.writeFile(uri, Buffer.from(chunks.join(''), 'utf8'));
    return result;
  }

  // A link stays a link, and a private file stays private.
  const target = await fs.realpath(uri.fsPath).catch(() => uri.fsPath);
  const mode = (await fs.stat(target).catch(() => undefined))?.mode;
  const partial = `${target}.${randomUUID().slice(0, 8)}.partial`;
  const file = await fs.open(partial, 'wx', mode);
  if (mode !== undefined) {
    // Creating it applied the umask. Not every file system knows modes.
    await file.chmod(mode).catch(() => undefined);
  }

  let buffer = '';
  const flush = async () => {
    const text = buffer;
    buffer = '';
    await file.appendFile(text);
  };

  try {
    const result = await produce(async (text) => {
      buffer += text;
      if (buffer.length >= BUFFER_SIZE) {
        await flush();
      }
    });
    await flush();
    await file.close();
    await fs.rename(partial, target);
    return result;
  } catch (error) {
    await file.close().catch(() => undefined);
    await fs.rm(partial, { force: true });
    throw error;
  }
}
