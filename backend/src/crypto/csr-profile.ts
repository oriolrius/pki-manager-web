/**
 * What a CSR asks for, read from the extensions that the certificate builder signs.
 *
 * A route that checks a CSR must use this view. A second parser can read the same bytes in a
 * different way, and then the check and the certificate do not agree.
 */
import { TAG, child, parseDer, pemToDer, derToPem, type DerNode } from './der.js';
import { CSRProfileError, exactOid, parseCertificateDer, parseCsr } from './x509-builder.js';
import { OID } from './x509-extensions.js';

const CSR_PEM = /-----BEGIN (?:NEW )?CERTIFICATE REQUEST-----([\s\S]+?)-----END (?:NEW )?CERTIFICATE REQUEST-----/;

/** Bits of the KeyUsage extension that only a CA uses. */
const KEY_CERT_SIGN = 5;
const CRL_SIGN = 6;

export interface CsrProfile {
  /** The one CSR of the request, encoded again: check this text and sign this text. */
  pem: string;
  subjectDn: string;
  cn: string;
  /** The CSR has only one extension request, in the PKCS#9 attribute, as other CSR parsers expect. */
  plainRequest: boolean;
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
  /** otherName values, for example `UPN:user@example.org`. The other name types are refused. */
  sanOther: string[];
}

const SUBJECT_TYPES: Record<string, string> = {
  '2.5.4.3': 'CN', '2.5.4.10': 'O', '2.5.4.11': 'OU', '2.5.4.6': 'C', '2.5.4.8': 'ST', '2.5.4.7': 'L',
  '1.2.840.113549.1.9.1': 'E', '2.5.4.5': 'serialNumber', '0.9.2342.19200300.100.1.1': 'UID', '0.9.2342.19200300.100.1.25': 'DC',
};
const SUBJECT_ORDER = ['CN', 'O', 'OU', 'C', 'ST', 'L'];
const UPN = '1.3.6.1.4.1.311.20.2.3';
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\ufffd]/;

/** Text of a string value, or undefined for another type. */
function stringText(node: DerNode): string | undefined {
  switch (node.tag) {
    case TAG.UTF8_STRING: return node.value.toString('utf8');
    case TAG.PRINTABLE_STRING: case 0x16: case 0x14: case 0x12: return node.value.toString('latin1'); // IA5, T61, Numeric
    case 0x1e: return node.value.length % 2 ? undefined : Buffer.from(node.value).swap16().toString('utf16le'); // BMP
    default: return undefined;
  }
}

/** All the subject attributes, repeated and unknown types included, with the escapes of RFC 4514. */
function readSubject(der: Buffer): { subjectDn: string; cn: string } {
  const attributes: Array<{ type: string; value: string }> = [];
  for (const rdn of parseDer(der).children) {
    if (rdn.tag !== TAG.SET) throw new CSRProfileError('Invalid subject');
    for (const attribute of rdn.children) {
      const dotted = exactOid(child(attribute, 0, TAG.OID));
      const value = stringText(child(attribute, 1));
      if (value === undefined || CONTROL.test(value)) throw new CSRProfileError('Invalid text in the subject');
      if (value) attributes.push({ type: SUBJECT_TYPES[dotted] ?? dotted, value });
    }
  }
  const names = attributes.filter((a) => a.type === 'CN');
  if (names.length > 1) throw new CSRProfileError('The subject has more than one CN');
  const rank = (type: string) => (SUBJECT_ORDER.indexOf(type) + SUBJECT_ORDER.length + 1) % (SUBJECT_ORDER.length + 1);
  attributes.sort((a, b) => rank(a.type) - rank(b.type));
  const escape = (value: string) => value.replace(/([,+"\\<>;])/g, '\\$1');
  return { subjectDn: attributes.map((a) => `${a.type}=${escape(a.value)}`).join(','), cn: names[0]?.value ?? '' };
}

/** `UPN:user@example.org`, or `<type>:<text or hex value>` for the other otherName types. */
function otherNameText(name: DerNode): string {
  const type = exactOid(child(name, 0, TAG.OID));
  const wrapper = child(name, 1, 0xa0);
  if (name.children.length !== 2 || wrapper.children.length !== 1) throw new CSRProfileError('Invalid otherName in subjectAltName');
  const text = stringText(wrapper.children[0]);
  if (text !== undefined && CONTROL.test(text)) throw new CSRProfileError('Invalid character in subjectAltName');
  return `${type === UPN ? 'UPN' : type}:${text ?? Buffer.from(wrapper.children[0].raw).toString('hex')}`;
}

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
  const { extensions, subjectName, plainRequest } = parseCsr(der);
  const out: CsrProfile = {
    pem: derToPem(der, 'CERTIFICATE REQUEST'), ...readSubject(subjectName), plainRequest,
    extensionOids: extensions.map((e) => e.oid), hasBasicConstraints: false, caKeyUsage: false,
    extendedKeyUsage: [], sanDns: [], sanIp: [], sanEmail: [], sanUri: [], sanOther: [],
  };
  for (const ext of extensions) {
    const node = parseDer(ext.value);
    if (ext.oid === OID.basicConstraints) {
      out.hasBasicConstraints = true; // parseCsr accepts only CA:FALSE without a path length
    } else if (ext.oid === OID.keyUsage) {
      const unused = node.value[0];
      if (node.tag !== TAG.BIT_STRING || node.value.length < 2 || node.value.length > 3 || unused > 7 || (node.value[node.value.length - 1] & ((1 << unused) - 1)) !== 0) throw new CSRProfileError('Invalid key usage');
      const bit = (n: number) => ((node.value[1 + (n >> 3)] ?? 0) & (0x80 >> (n & 7))) !== 0;
      out.caKeyUsage = bit(KEY_CERT_SIGN) || bit(CRL_SIGN);
    } else if (ext.oid === OID.extendedKeyUsage) {
      if (node.tag !== TAG.SEQUENCE || node.children.length === 0) throw new CSRProfileError('Invalid extended key usage');
      out.extendedKeyUsage = node.children.map((_, i) => exactOid(child(node, i, TAG.OID)));
    } else if (ext.oid === OID.subjectAltName) {
      if (node.tag !== TAG.SEQUENCE || node.children.length === 0) throw new CSRProfileError('Invalid subjectAltName');
      for (const name of node.children) {
        if (name.tag === 0x81) out.sanEmail.push(ia5(name.value));
        else if (name.tag === 0x82) out.sanDns.push(ia5(name.value));
        else if (name.tag === 0x86) out.sanUri.push(ia5(name.value));
        else if (name.tag === 0x87) out.sanIp.push(ipText(name.value));
        else if (name.tag === 0xa0) out.sanOther.push(otherNameText(name));
        else throw new CSRProfileError('Unsupported name type in subjectAltName');
      }
    }
  }
  return out;
}

/** A SPIFFE ID is an identity of a trust domain: only the domain's own issuer may certify it. */
export const isSpiffeId = (name: string): boolean => /^\s*spiffe:/i.test(name);

/** The otherName values for a list of certificates: a row that cannot be read has none. */
export function otherNamesOf(certificatePem: string | null): string[] | null {
  if (!certificatePem) return null;
  try { return specialNamesOf(certificatePem).sanOther; } catch { return null; }
}

/** URI and otherName values of a certificate, read from the certificate itself. */
export function specialNamesOf(certificatePem: string): { sanUri: string[] | null; sanOther: string[] | null } {
  const san = parseCertificateDer(pemToDer(certificatePem, 'CERTIFICATE')).extensions.find((e) => e.oid === OID.subjectAltName);
  const names = san ? parseDer(san.value).children : [];
  const uris = names.filter((n) => n.tag === 0x86).map((n) => n.value.toString('latin1'));
  const others = names.filter((n) => n.tag === 0xa0).map((n) => {
    try { return otherNameText(n); } catch { return `otherName:${Buffer.from(n.raw).toString('hex')}`; }
  });
  return { sanUri: uris.length ? uris : null, sanOther: others.length ? others : null };
}
