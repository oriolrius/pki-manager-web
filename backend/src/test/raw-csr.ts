/**
 * CSR builder for tests: it writes the PKCS#10 DER by hand, so a test controls the attributes
 * and the exact bytes of each requested extension (OpenSSL and node-forge normalise both).
 */
import { generateKeyPairSync, sign } from 'node:crypto';
import { TAG, bitString, derToPem, oid, octetString, seq, set, smallInteger, tlv } from '../crypto/der.js';
import { encodeName } from '../crypto/x509-builder.js';
import { encodeExtension, type EncodedExtension } from '../crypto/x509-extensions.js';

export const PKCS9_EXTENSION_REQUEST = '1.2.840.113549.1.9.14';
export const MICROSOFT_EXTENSION_REQUEST = '1.3.6.1.4.1.311.2.1.14';

/** GeneralName with an IA5String or an opaque value: 1 email, 2 DNS, 6 URI, 7 IP. */
export const generalName = (type: number, value: string | Buffer): Buffer => tlv(0x80 | type, Buffer.from(value as string, 'latin1'));
export const san = (...names: Buffer[]): EncodedExtension => ({ oid: '2.5.29.17', critical: false, value: seq(...names) });
/** keyCertSign and cRLSign. */
export const caKeyUsage: EncodedExtension = { oid: '2.5.29.15', critical: true, value: tlv(TAG.BIT_STRING, Buffer.from([1, 0x06])) };
export const basicConstraints = (value: Buffer): EncodedExtension => ({ oid: '2.5.29.19', critical: true, value });
export const rawExtension = (dotted: string, value: Buffer): EncodedExtension => ({ oid: dotted, critical: false, value: octetString(value) });

export interface RawAttribute { oid: string; extensions: EncodedExtension[] }

export function rawCsr(cn: string | undefined, attributes: RawAttribute[]): string {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const info = seq(
    smallInteger(0),
    cn ? encodeName({ CN: cn }) : seq(),
    publicKey.export({ type: 'spki', format: 'der' }),
    tlv(0xa0, ...attributes.map((a) => seq(oid(a.oid), set(seq(...a.extensions.map(encodeExtension)))))),
  );
  const der = seq(info, seq(oid('1.2.840.10045.4.3.2')), bitString(sign('sha256', info, privateKey)));
  return derToPem(der, 'CERTIFICATE REQUEST');
}
