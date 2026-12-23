export interface TarFile {
  path: string;
  content: string;
  /** File permissions, for example 0o600. */
  mode: number;
}

const BLOCK = 512;
const encoder = new TextEncoder();

/**
 * A POSIX ustar archive of small text files. A browser download of single files loses the
 * permissions; an archive keeps them, so the token file stays private to its owner.
 */
export function makeTar(files: TarFile[], mtime = new Date()): Uint8Array<ArrayBuffer> {
  const blocks: Uint8Array[] = [];
  const entries: (TarFile & { directory?: boolean })[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    // Each directory has an entry of its own: with a strict umask it would be closed to other users.
    const parts = file.path.split('/').slice(0, -1);
    parts.forEach((_, i) => {
      const path = `${parts.slice(0, i + 1).join('/')}/`;
      if (!seen.has(path)) { seen.add(path); entries.push({ path, content: '', mode: 0o755, directory: true }); }
    });
    entries.push(file);
  }
  for (const file of entries) {
    const path = encoder.encode(file.path);
    if (path.length > 100) throw new Error(`Path too long for the archive: ${file.path}`);
    const data = encoder.encode(file.content);
    const header = new Uint8Array(BLOCK);
    const text = (value: string, at: number) => header.set(encoder.encode(value), at);
    const octal = (value: number, at: number, length: number) => text(`${value.toString(8).padStart(length - 1, '0')}\0`, at);
    header.set(path, 0);
    octal(file.mode, 100, 8);
    octal(0, 108, 8);
    octal(0, 116, 8);
    octal(data.length, 124, 12);
    octal(Math.floor(mtime.getTime() / 1000), 136, 12);
    text('        ', 148); // the checksum counts its own field as spaces
    text(file.directory ? '5' : '0', 156);
    text('ustar\0' + '00', 257);
    text(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
    const body = new Uint8Array(Math.ceil(data.length / BLOCK) * BLOCK);
    body.set(data);
    blocks.push(header, body);
  }
  blocks.push(new Uint8Array(BLOCK * 2));
  const out = new Uint8Array(blocks.reduce((sum, block) => sum + block.length, 0));
  let at = 0;
  for (const block of blocks) { out.set(block, at); at += block.length; }
  return out;
}
