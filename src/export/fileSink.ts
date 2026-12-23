import { createWriteStream } from 'node:fs';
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

  const partial = `${uri.fsPath}.partial`;
  const stream = createWriteStream(partial, 'utf8');
  let failure: Error | undefined;
  stream.on('error', (error) => {
    failure = error;
  });

  let buffer = '';
  const flush = (): Promise<void> => {
    const text = buffer;
    buffer = '';
    return new Promise((resolve, reject) => {
      if (failure) {
        reject(failure);
        return;
      }
      stream.write(text, (error) => (error ? reject(error) : resolve()));
    });
  };

  try {
    const result = await produce(async (text) => {
      buffer += text;
      if (buffer.length >= BUFFER_SIZE) {
        await flush();
      }
    });
    await flush();
    await new Promise<void>((resolve, reject) => {
      stream.once('error', reject);
      stream.end(resolve);
    });
    await fs.rename(partial, uri.fsPath);
    return result;
  } catch (error) {
    stream.destroy();
    await fs.rm(partial, { force: true });
    throw error;
  }
}
