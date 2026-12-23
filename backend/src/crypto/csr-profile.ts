/**
 * What a CSR asks for, read from the extensions that the certificate builder signs.
 *
 * A route that checks a CSR must use this view. A second parser can read the same bytes in a
 * different way, and then the check and the certificate do not agree.
 */
import { TAG, child, decodeOid, parseDer, pemToDer, derToPem } from './der.js';
import { CSRProfileError, parseCertificateDer, parseCsr } from './x509-builder.js';
import { OID } from './x509-extensions.js';

const CSR_PEM = /-----BEGIN (?:NEW )?CERTIFICATE REQUEST-----([\s\S]+?)-----END (?:NEW )?CERTIFICATE REQUEST-----/;

/** Bits of the KeyUsage extension that only a CA uses. */
const KEY_CERT_SIGN = 5;
const CRL_SIGN = 6;

export interface CsrProfile {
  /** The one CSR of the request, encoded again: check this text and sign this text. */
  pem: string;
  /** Object identifiers of all the requested extensions. */
  extensionOids: string[];
  hasBasicConstraints: boolean;
  /** keyCertSign or cRLSign is requested. */
  caKeyUsage: boolean;
  extendedKeyUsage: string[];
  sanDns: string[];
  sanIp: string[];
  sanEmail: string[];
  sanUri: string[];
  /** Names of other types (otherName, directoryName, ediPartyName, x400Address, registeredID). */
  sanOther: string[];
}

const OTHER_NAMES: Record<number, string> = {
  0xa0: 'otherName', 0xa3: 'x400Address', 0xa4: 'directoryName', 0xa5: 'ediPartyName', 0x88: 'registeredID',
};

function ipText(value: Buffer): string {
  if (value.length === 4) return [...value].join('.');
  if (value.length !== 16) throw new CSRProfileError('Invalid IP address in subjectAltName');
  const groups = Array.from({ length: 8 }, (_, i) => value.readUInt16BE(i * 2).toString(16)).join(':');
  return new URL(`http://[${groups}]/`).hostname.slice(1, -1); // RFC 5952 short form
}

function ia5(value: Buffer): string {
  if (value.length === 0 || value.some((b) => b < 0x20 || b > 0x7e)) throw new CSRProfileError('Invalid character in subjectAltName');
  return value.toString('latin1');
}

/** Read the requested extensions of one PEM CSR. It also checks the CSR signature and key. */
export function readCsrProfile(csrPem: string): CsrProfile {
  const blocks = csrPem.match(/-----BEGIN [^-]*-----/g) ?? [];
  if (blocks.length !== 1) throw new CSRProfileError('Send exactly one PEM block: the CSR');
  const der = pemToDer(csrPem, CSR_PEM);
  const { extensions } = parseCsr(der);
  const out: CsrProfile = {
    pem: derToPem(der, 'CERTIFICATE REQUEST'), extensionOids: extensions.map((e) => e.oid), hasBasicConstraints: false, caKeyUsage: false,
    extendedKeyUsage: [], sanDns: [], sanIp: [], sanEmail: [], sanUri: [], sanOther: [],
  };
  for (const ext of extensions) {
    const node = parseDer(ext.value);
    if (ext.oid === OID.basicConstraints) {
      out.hasBasicConstraints = true; // parseCsr accepts only CA:FALSE without a path length
    } else if (ext.oid === OID.keyUsage) {
      if (node.tag !== TAG.BIT_STRING || node.value.length < 2) throw new CSRProfileError('Invalid key usage');
      const bit = (n: number) => ((node.value[1 + (n >> 3)] ?? 0) & (0x80 >> (n & 7))) !== 0;
      out.caKeyUsage = bit(KEY_CERT_SIGN) || bit(CRL_SIGN);
    } else if (ext.oid === OID.extendedKeyUsage) {
      if (node.tag !== TAG.SEQUENCE || node.children.length === 0) throw new CSRProfileError('Invalid extended key usage');
      out.extendedKeyUsage = node.children.map((_, i) => decodeOid(child(node, i, TAG.OID).value));
    } else if (ext.oid === OID.subjectAltName) {
      if (node.tag !== TAG.SEQUENCE || node.children.length === 0) throw new CSRProfileError('Invalid subjectAltName');
      for (const name of node.children) {
        if (name.tag === 0x81) out.sanEmail.push(ia5(name.value));
        else if (name.tag === 0x82) out.sanDns.push(ia5(name.value));
        else if (name.tag === 0x86) out.sanUri.push(ia5(name.value));
        else if (name.tag === 0x87) out.sanIp.push(ipText(name.value));
        else if (OTHER_NAMES[name.tag]) out.sanOther.push(OTHER_NAMES[name.tag]);
        else throw new CSRProfileError('Unsupported name type in subjectAltName');
      }
    }
  }
  return out;
}

/** A SPIFFE ID is an identity of a trust domain: only the domain's own issuer may certify it. */
export const isSpiffeId = (uri: string): boolean => /^\s*spiffe:/i.test(uri);

/** URI names of a certificate, or null. For certificates stored before the names were recorded. */
export function uriNamesOf(certificatePem: string): string[] | null {
  const san = parseCertificateDer(pemToDer(certificatePem, 'CERTIFICATE')).extensions.find((e) => e.oid === OID.subjectAltName);
  const uris = san ? parseDer(san.value).children.filter((n) => n.tag === 0x86).map((n) => n.value.toString('latin1')) : [];
  return uris.length ? uris : null;
}
