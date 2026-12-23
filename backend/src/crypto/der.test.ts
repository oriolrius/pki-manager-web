import { describe, expect, it } from 'vitest';
import { derToPem, pemToDer } from './der.js';

describe('pemToDer', () => {
  it('reads the first block, with other text around it', () => {
    const der = Buffer.from('a test value that is longer than one line of a PEM block, 64 characters');
    expect(pemToDer(`text - text\n${derToPem(der, 'CERTIFICATE')}\n${derToPem(Buffer.from('b'), 'CERTIFICATE')}`, 'CERTIFICATE')).toEqual(der);
    expect(() => pemToDer(derToPem(der, 'CERTIFICATE'), 'X509 CRL')).toThrow('PEM block not found');
  });

  it('refuses many start markers without an end marker in a short time', () => {
    const start = performance.now();
    expect(() => pemToDer('-----BEGIN CERTIFICATE-----a'.repeat(100_000), 'CERTIFICATE')).toThrow('PEM block not found');
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
