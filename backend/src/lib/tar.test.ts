import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { makeTar } from './tar.js';

it('makes an archive that the real tar reads, with the permissions of each file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pki-tar-'));
  const big = 'é'.repeat(700);
  writeFileSync(join(dir, 'kit.tar'), makeTar([
    { path: 'kit/server.conf', content: big, mode: 0o644 },
    { path: 'kit/secrets/token.env', content: 'VAULT_TOKEN=x\n', mode: 0o600 },
    { path: 'kit/empty', content: '', mode: 0o644 },
  ]));
  execFileSync('sh', ['-c', 'umask 077; tar -xpf kit.tar'], { cwd: dir });
  expect(statSync(join(dir, 'kit/secrets')).mode & 0o777).toBe(0o755);
  expect(readFileSync(join(dir, 'kit/server.conf'), 'utf8')).toBe(big);
  expect(readFileSync(join(dir, 'kit/secrets/token.env'), 'utf8')).toBe('VAULT_TOKEN=x\n');
  expect(statSync(join(dir, 'kit/secrets/token.env')).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, 'kit/server.conf')).mode & 0o777).toBe(0o644);
  expect(statSync(join(dir, 'kit/empty')).size).toBe(0);
});

it('refuses a path that does not fit in the header', () => {
  expect(() => makeTar([{ path: 'a'.repeat(101), content: '', mode: 0o644 }])).toThrow('too long');
});
