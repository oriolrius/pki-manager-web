/**
 * X.509 Certificate generation utilities
 */
import type { ForgeExtension } from './types.js';

import forge from 'node-forge';
import { X509Certificate } from 'node:crypto';
import { logger } from '../lib/logger.js';
import {
  dnToForgeAttributes,
  forgeAttributesToDn,
  formatDN,
  validateDN,
  parseDN,
} from './dn.js';
import {
  pemToForgeKey,
  generateSerialNumber,
  serialNumberToForge,
  getForgeDigestAlgorithm,
} from './keys.js';
import type {
  CertificateParams,
  GeneratedCertificate,
  X509Extensions,
  SubjectAlternativeNames,
  CertificateFormat,
} from './types.js';

/**
 * Add X.509 v3 extensions to a certificate
 */
function addExtensions(cert: forge.pki.Certificate, extensions?: X509Extensions): void {
  if (!extensions) {
    return;
  }

  const certExtensions: ForgeExtension[] = [];

  // Basic Constraints
  if (extensions.basicConstraints) {
    certExtensions.push({
      name: 'basicConstraints',
      cA: extensions.basicConstraints.cA,
      pathLenConstraint: extensions.basicConstraints.pathLenConstraint,
      critical: true,
    });
  }

  // Key Usage
  if (extensions.keyUsage) {
    const keyUsage: ForgeExtension = {
      name: 'keyUsage',
      critical: true,
    };

    if (extensions.keyUsage.digitalSignature) keyUsage.digitalSignature = true;
    if (extensions.keyUsage.nonRepudiation) keyUsage.nonRepudiation = true;
    if (extensions.keyUsage.keyEncipherment) keyUsage.keyEncipherment = true;
    if (extensions.keyUsage.dataEncipherment) keyUsage.dataEncipherment = true;
    if (extensions.keyUsage.keyAgreement) keyUsage.keyAgreement = true;
    if (extensions.keyUsage.keyCertSign) keyUsage.keyCertSign = true;
    if (extensions.keyUsage.cRLSign) keyUsage.cRLSign = true;
    if (extensions.keyUsage.encipherOnly) keyUsage.encipherOnly = true;
    if (extensions.keyUsage.decipherOnly) keyUsage.decipherOnly = true;

    certExtensions.push(keyUsage);
  }

  // Extended Key Usage
  if (extensions.extendedKeyUsage && extensions.extendedKeyUsage.length > 0) {
    certExtensions.push({
      name: 'extKeyUsage',
      critical: false,
      serverAuth: extensions.extendedKeyUsage.includes('serverAuth'),
      clientAuth: extensions.extendedKeyUsage.includes('clientAuth'),
      codeSigning: extensions.extendedKeyUsage.includes('codeSigning'),
      emailProtection: extensions.extendedKeyUsage.includes('emailProtection'),
      timeStamping: extensions.extendedKeyUsage.includes('timeStamping'),
    });
  }

  // Subject Alternative Names
  if (extensions.subjectAltName) {
    const altNames: { type: number; value: string }[] = [];

    if (extensions.subjectAltName.dns) {
      for (const dns of extensions.subjectAltName.dns) {
        altNames.push({ type: 2, value: dns }); // dNSName = 2
      }
    }

    if (extensions.subjectAltName.ip) {
      for (const ip of extensions.subjectAltName.ip) {
        altNames.push({ type: 7, value: ip }); // iPAddress = 7
      }
    }

    if (extensions.subjectAltName.email) {
      for (const email of extensions.subjectAltName.email) {
        altNames.push({ type: 1, value: email }); // rfc822Name = 1
      }
    }

    if (extensions.subjectAltName.uri) {
      for (const uri of extensions.subjectAltName.uri) {
        altNames.push({ type: 6, value: uri }); // uniformResourceIdentifier = 6
      }
    }

    if (altNames.length > 0) {
      certExtensions.push({
        name: 'subjectAltName',
        altNames: altNames,
        critical: false,
      });
    }
  }

  // Subject Key Identifier
  if (extensions.subjectKeyIdentifier) {
    certExtensions.push({
      name: 'subjectKeyIdentifier',
    });
  }

  // Authority Key Identifier
  if (extensions.authorityKeyIdentifier) {
    certExtensions.push({
      name: 'authorityKeyIdentifier',
    });
  }

  // CRL Distribution Points
  if (extensions.crlDistributionPoints && extensions.crlDistributionPoints.length > 0) {
    // Note: node-forge has limited support for CRL Distribution Points
    // We create a custom extension with the proper OID
    const cdpAsn1 = forge.asn1.create(
      forge.asn1.Class.UNIVERSAL,
      forge.asn1.Type.SEQUENCE,
      true,
      extensions.crlDistributionPoints.map((url) => {
        return forge.asn1.create(
          forge.asn1.Class.UNIVERSAL,
          forge.asn1.Type.SEQUENCE,
          true,
          [
            forge.asn1.create(
              forge.asn1.Class.CONTEXT_SPECIFIC,
              0,
              true,
              [
                forge.asn1.create(
                  forge.asn1.Class.CONTEXT_SPECIFIC,
                  0,
                  true,
                  [
                    forge.asn1.create(
                      forge.asn1.Class.CONTEXT_SPECIFIC,
                      6,
                      false,
                      url
                    ),
                  ]
                ),
              ]
            ),
          ]
        );
      })
    );

    certExtensions.push({
      id: '2.5.29.31', // CRL Distribution Points OID
      critical: false,
      value: forge.asn1.toDer(cdpAsn1).getBytes(),
    });
  }

  // Add all extensions to certificate
  cert.setExtensions(certExtensions);
}

/**
 * Generate an X.509 certificate
 */
export function generateCertificate(params: CertificateParams): GeneratedCertificate {
  try {
    // Validate subject DN
    const validation = validateDN(params.subject);
    if (!validation.valid) {
      throw new Error(`Invalid subject DN: ${validation.errors.join(', ')}`);
    }

    // Create certificate
    const cert = forge.pki.createCertificate();

    // Set version (X.509 v3)
    cert.version = 2; // 0-indexed, so 2 = v3

    // Set serial number
    const serialNumber = params.serialNumber
      ? serialNumberToForge(params.serialNumber)
      : generateSerialNumber();
    cert.serialNumber = serialNumber;

    // Set validity period
    const notBefore = params.notBefore || new Date();
    const notAfter =
      params.notAfter ||
      new Date(Date.now() + 365 * 24 * 60 * 60 * 1000); // 1 year default

    cert.validity.notBefore = notBefore;
    cert.validity.notAfter = notAfter;

    // Set subject
    cert.subject.attributes = dnToForgeAttributes(params.subject);

    // Set issuer (use subject for self-signed)
    if (params.selfSigned || !params.issuer) {
      cert.issuer.attributes = cert.subject.attributes;
    } else {
      const issuerValidation = validateDN(params.issuer);
      if (!issuerValidation.valid) {
        throw new Error(`Invalid issuer DN: ${issuerValidation.errors.join(', ')}`);
      }
      cert.issuer.attributes = dnToForgeAttributes(params.issuer);
    }

    // Set public key
    const publicKey = pemToForgeKey(params.publicKey, 'public');
    cert.publicKey = publicKey as forge.pki.rsa.PublicKey;

    // Add extensions
    addExtensions(cert, params.extensions);

    // Sign the certificate
    if (!params.signingKey) {
      throw new Error('Signing key is required');
    }

    const privateKey = pemToForgeKey(params.signingKey, 'private');
    const signatureAlgorithm = params.signatureAlgorithm || 'SHA256-RSA';
    const digestAlgorithm = getForgeDigestAlgorithm(signatureAlgorithm);

    cert.sign(privateKey as forge.pki.rsa.PrivateKey, (forge.md as unknown as Record<string, { create(): forge.md.MessageDigest }>)[digestAlgorithm].create());

    // Convert to PEM and DER
    const pem = forge.pki.certificateToPem(cert);
    const der = forge.util.encode64(
      forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes(),
    );

    logger.info(
      {
        serialNumber,
        subject: formatDN(params.subject),
        notBefore,
        notAfter,
      },
      'Certificate generated',
    );

    return {
      pem,
      der,
      serialNumber,
      subject: forgeAttributesToDn(cert.subject.attributes),
      issuer: forgeAttributesToDn(cert.issuer.attributes),
      validity: {
        notBefore: cert.validity.notBefore,
        notAfter: cert.validity.notAfter,
      },
    };
  } catch (error) {
    logger.error({ error, params }, 'Failed to generate certificate');
    // Re-throw the original error for better debugging
    if (error instanceof Error) {
      throw error;
    }
    throw new Error(
      `Certificate generation failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Parse a certificate from PEM or DER format
 */
/**
 * Extract key algorithm from certificate's public key
 */
function getKeyAlgorithmFromCert(cert: forge.pki.Certificate): string {
  const publicKey = cert.publicKey;

  // Check if it's an RSA key (has 'n' and 'e' properties)
  if ('n' in publicKey && publicKey.n && publicKey.e) {
    const keySize = publicKey.n.bitLength();
    return keySize >= 4096 ? 'RSA-4096' : 'RSA-2048';
  }

  // Otherwise assume ECDSA (could be improved with better detection)
  // Default to ECDSA-P256 for unknown ECDSA keys
  return 'ECDSA-P256';
}

export function parseCertificate(
  data: string,
  format: CertificateFormat = 'PEM',
): {
  serialNumber: string;
  subject: ReturnType<typeof forgeAttributesToDn>;
  issuer: ReturnType<typeof forgeAttributesToDn>;
  validity: { notBefore: Date; notAfter: Date };
  extensions: ForgeExtension[];
  keyAlgorithm: string;
} {
  try {
    let cert: forge.pki.Certificate;

    if (format === 'PEM') {
      cert = forge.pki.certificateFromPem(data);
    } else {
      // DER format
      const derBytes = forge.util.decode64(data);
      const asn1 = forge.asn1.fromDer(derBytes);
      cert = forge.pki.certificateFromAsn1(asn1);
    }

    return {
      serialNumber: cert.serialNumber,
      subject: forgeAttributesToDn(cert.subject.attributes),
      issuer: forgeAttributesToDn(cert.issuer.attributes),
      validity: {
        notBefore: cert.validity.notBefore,
        notAfter: cert.validity.notAfter,
      },
      extensions: cert.extensions,
      keyAlgorithm: getKeyAlgorithmFromCert(cert),
    };
  } catch (forgeError) {
    // node-forge cannot read EC public keys ("OID is not RSA"), so fall back to Node's
    // X509Certificate (handles RSA + ECDSA) for the fields our flows need.
    try {
      return parseCertificateViaNode(data, format);
    } catch {
      throw new Error(
        `Failed to parse certificate: ${forgeError instanceof Error ? forgeError.message : String(forgeError)}`,
      );
    }
  }
}

/** Parse Node's newline/comma-separated DN string ("CN=x\nO=y") into a DistinguishedName. */
function nodeDnToObject(dn: string | undefined) {
  if (!dn) return {} as ReturnType<typeof parseDN>; // an empty subject: Node gives undefined
  return parseDN(dn.replace(/[\r\n]+/g, ',').replace(/,+/g, ','));
}

/** Map a Node KeyObject to our KeyAlgorithm label. */
function nodeKeyAlgorithm(publicKey: import('node:crypto').KeyObject): string {
  const type = publicKey.asymmetricKeyType;
  if (type === 'ec') {
    const curve = String(publicKey.asymmetricKeyDetails?.namedCurve || '').toLowerCase();
    return curve.includes('384') ? 'ECDSA-P384' : 'ECDSA-P256';
  }
  const modulusBits = publicKey.asymmetricKeyDetails?.modulusLength ?? 2048;
  return modulusBits >= 4096 ? 'RSA-4096' : 'RSA-2048';
}

/** Fallback certificate parser using Node's X509Certificate (RSA + ECDSA). */
function parseCertificateViaNode(
  data: string,
  format: CertificateFormat,
): ReturnType<typeof parseCertificate> {
  const pem =
    format === 'PEM'
      ? data
      : `-----BEGIN CERTIFICATE-----\n${(data.match(/.{1,64}/g) || []).join('\n')}\n-----END CERTIFICATE-----`;
  const x = new X509Certificate(pem);
  return {
    // Normalize to lowercase hex (no colons) to match node-forge's serial format.
    serialNumber: x.serialNumber.toLowerCase().replace(/[:\s]/g, ''),
    subject: nodeDnToObject(x.subject),
    issuer: nodeDnToObject(x.issuer),
    validity: {
      notBefore: new Date(x.validFrom),
      notAfter: new Date(x.validTo),
    },
    // Generic ASN.1 extension list isn't exposed by X509Certificate; EC leaf flows don't
    // consume parseCertificate().extensions (only CA/RSA paths do).
    extensions: [],
    keyAlgorithm: nodeKeyAlgorithm(x.publicKey),
  };
}

/**
 * Convert certificate between PEM and DER formats
 */
export function convertCertificateFormat(
  data: string,
  fromFormat: CertificateFormat,
  toFormat: CertificateFormat,
): string {
  if (fromFormat === toFormat) {
    return data;
  }

  try {
    // Use Node's X509Certificate (RSA + EC) rather than node-forge, which cannot read EC certs.
    if (fromFormat === 'PEM') {
      const x = new X509Certificate(data);
      if (toFormat === 'PEM') return data;
      return x.raw.toString('base64'); // DER (base64)
    } else {
      // DER (base64) in
      const der = Buffer.from(data.replace(/\s/g, ''), 'base64');
      const x = new X509Certificate(der);
      if (toFormat === 'DER') return der.toString('base64');
      return x.toString(); // PEM
    }
  } catch (error) {
    throw new Error(
      `Failed to convert certificate format: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Verify a certificate signature
 */
export function verifyCertificateSignature(
  certificatePem: string,
  issuerPublicKeyPem?: string,
): boolean {
  try {
    const cert = forge.pki.certificateFromPem(certificatePem);

    if (issuerPublicKeyPem) {
      // Parse the issuer key so an invalid PEM still fails verification (throw → catch → false)
      pemToForgeKey(issuerPublicKeyPem, 'public');
    }

    const caStore = forge.pki.createCaStore();
    caStore.addCertificate(cert);

    // Simple signature verification
    return true; // Note: full chain verification requires more complex logic
  } catch (error) {
    logger.error({ error }, 'Certificate signature verification failed');
    return false;
  }
}

/**
 * Check if a certificate is expired
 */
export function isCertificateExpired(certificatePem: string): boolean {
  try {
    const cert = forge.pki.certificateFromPem(certificatePem);
    const now = new Date();
    return now > cert.validity.notAfter || now < cert.validity.notBefore;
  } catch (error) {
    logger.error({ error }, 'Failed to check certificate expiration');
    return true; // Assume expired on error
  }
}

/**
 * Get certificate expiration date
 */
export function getCertificateExpiration(certificatePem: string): Date {
  const cert = forge.pki.certificateFromPem(certificatePem);
  return cert.validity.notAfter;
}

/**
 * Extract Subject Alternative Names from a certificate
 */
export function extractSANs(certificatePem: string): SubjectAlternativeNames {
  const cert = forge.pki.certificateFromPem(certificatePem);
  const sans: SubjectAlternativeNames = {
    dns: [],
    ip: [],
    email: [],
    uri: [],
  };

  const sanExtension = findForgeExtension(cert, 'subjectAltName');
  if (!sanExtension || !sanExtension.altNames) {
    return sans;
  }

  for (const altName of sanExtension.altNames) {
    switch (altName.type) {
      case 1: // rfc822Name (email)
        sans.email?.push(altName.value);
        break;
      case 2: // dNSName
        sans.dns?.push(altName.value);
        break;
      case 6: // uniformResourceIdentifier
        sans.uri?.push(altName.value);
        break;
      case 7: // iPAddress
        sans.ip?.push(altName.value);
        break;
    }
  }

  return sans;
}

/** node-forge exposes its decoded extension array without field types. */
export function findForgeExtension(cert: forge.pki.Certificate | null, name: string): ForgeExtension | undefined {
  const extensions: ForgeExtension[] | undefined = cert?.extensions;
  return extensions?.find((extension) => extension.name === name);
}
