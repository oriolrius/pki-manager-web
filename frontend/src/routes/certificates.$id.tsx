import { useCurrentTime } from '@/lib/use-current-time';
import type { RouterInputs } from '../lib/trpc';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { trpc } from '@/lib/trpc';
import { useState } from 'react';
import { generateExportPassword } from '@/lib/export-password';
import { ExportPasswordField } from '@/components/ExportPasswordField';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faArrowLeft, faDownload, faRotate, faCircleXmark, faTrash, faCalendar, faShield, faKey, faDatabase, faAward } from '@fortawesome/free-solid-svg-icons';
import { useToast, useConfirm } from '@/components/ui';
import { KEY_STORE_NAME, NO_LOCAL_KEY_NOTE, hasLocalPrivateKey } from '@/lib/key-store';

export const Route = createFileRoute('/certificates/$id')({
  component: CertificateDetail,
  // Force component to remount when id changes
  pendingComponent: () => (
    <div className="text-center py-8 text-muted-foreground">
      Loading certificate details...
    </div>
  ),
});

const REVOCATION_REASONS = [
  { value: 'unspecified', label: 'Unspecified' },
  { value: 'keyCompromise', label: 'Key Compromise' },
  { value: 'caCompromise', label: 'CA Compromise' },
  { value: 'affiliationChanged', label: 'Affiliation Changed' },
  { value: 'superseded', label: 'Superseded' },
  { value: 'cessationOfOperation', label: 'Cessation of Operation' },
  { value: 'certificateHold', label: 'Certificate Hold' },
  { value: 'privilegeWithdrawn', label: 'Privilege Withdrawn' },
] as const;

const DOWNLOAD_FORMATS = [
  { value: 'pem', label: 'PEM - Certificate only (ASCII)', requiresPassword: false, hasPrivateKey: false },
  { value: 'crt', label: 'CRT - Certificate only (ASCII)', requiresPassword: false, hasPrivateKey: false },
  { value: 'der', label: 'DER - Certificate only (Binary)', requiresPassword: false, hasPrivateKey: false },
  { value: 'cer', label: 'CER - Certificate only (Binary, Windows)', requiresPassword: false, hasPrivateKey: false },
  { value: 'pem-chain', label: 'PEM Chain - Certificate + CA Chain', requiresPassword: false, hasPrivateKey: false },
  { value: 'pem-key', label: 'PEM with Private Key - ZIP with .pem + .priv files', requiresPassword: false, hasPrivateKey: true, supportsOptionalEncryption: true },
  { value: 'pkcs7', label: 'PKCS#7 - Certificate + CA Chain', requiresPassword: false, hasPrivateKey: false },
  { value: 'p7b', label: 'P7B - Certificate + CA Chain', requiresPassword: false, hasPrivateKey: false },
  { value: 'pkcs12', label: 'PKCS#12 - Certificate + CA + Private Key', requiresPassword: false, hasPrivateKey: true, supportsOptionalEncryption: true },
  { value: 'pfx', label: 'PFX - Certificate + CA + Private Key', requiresPassword: false, hasPrivateKey: true, supportsOptionalEncryption: true },
  { value: 'p12', label: 'P12 - Certificate + CA + Private Key', requiresPassword: false, hasPrivateKey: true, supportsOptionalEncryption: true },
  { value: 'jks-keystore', label: 'JKS Keystore - Certificate + Private Key (for server identity)', requiresPassword: true, hasPrivateKey: true, supportsOptionalEncryption: true },
  { value: 'jks-truststore', label: 'JKS Truststore - CA Certificate only (for trust validation)', requiresPassword: true, hasPrivateKey: false },
  { value: 'docker-volume', label: 'Docker Volume - TAR for Docker volume import', requiresPassword: false, hasPrivateKey: true, supportsOptionalEncryption: true },
  { value: 'all', label: 'All Formats - All formats in one ZIP', requiresPassword: false, hasPrivateKey: true, supportsOptionalEncryption: true },
] as const;

function CertificateDetail() {
  const now = useCurrentTime();
  const { id } = Route.useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const confirm = useConfirm();
  // Disable retries for CONFLICT errors (database and key store disagree) - they won't resolve with retries
  const certQuery = trpc.certificate.getById.useQuery({ id }, {
    retry: (failureCount, error) => {
      // Don't retry CONFLICT errors - they indicate data inconsistency, not transient failures
      if (error.data?.code === 'CONFLICT' || error.data?.code === 'NOT_FOUND') {
        return false;
      }
      // For other errors, retry up to 3 times (default behavior)
      return failureCount < 3;
    },
  });
  const utils = trpc.useUtils();
  const [showRevokeDialog, setShowRevokeDialog] = useState(false);
  const [showRenewDialog, setShowRenewDialog] = useState(false);
  const [renewKeepKey, setRenewKeepKey] = useState(false);
  const [renewRevokeOld, setRenewRevokeOld] = useState(false);
  const [selectedReason, setSelectedReason] = useState<RouterInputs['certificate']['revoke']['reason']>('unspecified');
  const [revokeDetails, setRevokeDetails] = useState('');
  const [showDownloadDialog, setShowDownloadDialog] = useState(false);
  const [legacy, setLegacy] = useState(false);
  const [downloadFormat, setDownloadFormat] = useState<NonNullable<RouterInputs['certificate']['download']['format']>>('pem');
  const supportsLegacy = ['pkcs12', 'p12', 'pfx', 'all'].includes(downloadFormat);
  const [downloadPassword, setDownloadPassword] = useState(generateExportPassword);
  const [lastExport, setLastExport] = useState<{ filename: string; password: string } | null>(null);
  const [encryptPrivateKey, setEncryptPrivateKey] = useState(true);
  const [showPrivateKeyWarning, setShowPrivateKeyWarning] = useState(false);
  const [showJksInfoPopup, setShowJksInfoPopup] = useState(false);
  const [downloadedJksFilename, setDownloadedJksFilename] = useState('');
  const [downloadedJksType, setDownloadedJksType] = useState<'keystore' | 'truststore'>('keystore');
  const [showDockerVolumeInfoPopup, setShowDockerVolumeInfoPopup] = useState(false);
  const [downloadedDockerVolumeFilename, setDownloadedDockerVolumeFilename] = useState('');
  const [showForceDeleteDialog, setShowForceDeleteDialog] = useState(false);
  const [forceDeleteError, setForceDeleteError] = useState<string | null>(null);

  const renewMutation = trpc.certificate.renew.useMutation();
  const revokeMutation = trpc.certificate.revoke.useMutation();
  const deleteMutation = trpc.certificate.delete.useMutation();

  const selectedFormat = DOWNLOAD_FORMATS.find(f => f.value === downloadFormat);

  const handleDownload = () => {
    setDownloadPassword(generateExportPassword());
    setLegacy(false);
    setShowDownloadDialog(true);
  };

  const confirmDownload = async () => {
    // Validate password for formats that require it (without private key, like JKS Truststore)
    if (selectedFormat?.requiresPassword && !downloadPassword) {
      toast.info('Password is required for this format');
      return;
    }

    if (selectedFormat?.requiresPassword && downloadPassword.length < 8) {
      toast.info('Password must be at least 8 characters long');
      return;
    }

    // Validate password only if encryption is enabled for formats with private keys
    if (selectedFormat?.hasPrivateKey && encryptPrivateKey && !downloadPassword) {
      toast.info('Password is required when private key encryption is enabled');
      return;
    }

    if (selectedFormat?.hasPrivateKey && encryptPrivateKey && downloadPassword.length < 8) {
      toast.info('Password must be at least 8 characters long');
      return;
    }

    // Show warning for private key exports
    if (selectedFormat?.hasPrivateKey && !showPrivateKeyWarning) {
      setShowPrivateKeyWarning(true);
      return;
    }

    try {
      const result = await utils.certificate.download.fetch({
        id,
        format: downloadFormat,
        ...(supportsLegacy && legacy && { legacy: true }),
        password: (selectedFormat?.requiresPassword || (selectedFormat?.hasPrivateKey && encryptPrivateKey)) ? downloadPassword : undefined,
        encryptPrivateKey: selectedFormat?.hasPrivateKey ? (selectedFormat.requiresPassword || encryptPrivateKey) : undefined,
      });

      // Decode base64 data for binary formats (including ZIP for 'all' and 'pem-key', TAR for 'docker-volume')
      const isBinaryFormat = ['der', 'cer', 'pkcs7', 'p7b', 'pkcs12', 'pfx', 'p12', 'jks-keystore', 'jks-truststore', 'pem-key', 'docker-volume', 'all'].includes(downloadFormat);
      let blob: Blob;

      if (isBinaryFormat) {
        const binaryData = atob(result.data);
        const bytes = new Uint8Array(binaryData.length);
        for (let i = 0; i < binaryData.length; i++) {
          bytes[i] = binaryData.charCodeAt(i);
        }
        blob = new Blob([bytes], { type: result.mimeType });
      } else {
        blob = new Blob([result.data], { type: result.mimeType });
      }

      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = result.filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);

      // Show format-specific info popup after download
      const wasJksKeystoreFormat = downloadFormat === 'jks-keystore';
      const wasJksTruststoreFormat = downloadFormat === 'jks-truststore';
      const wasDockerVolumeFormat = downloadFormat === 'docker-volume';
      const downloadedFilename = result.filename;

      if (selectedFormat?.requiresPassword || (selectedFormat?.hasPrivateKey && encryptPrivateKey)) {
        setLastExport({ filename: result.filename, password: downloadPassword });
      }

      // Reset dialog state
      setShowDownloadDialog(false);
      setDownloadFormat('pem');
      setDownloadPassword('');
      setEncryptPrivateKey(true);
      setShowPrivateKeyWarning(false);

      // Show format-specific info popup after state reset
      if (wasJksKeystoreFormat) {
        setDownloadedJksFilename(downloadedFilename);
        setDownloadedJksType('keystore');
        setShowJksInfoPopup(true);
      } else if (wasJksTruststoreFormat) {
        setDownloadedJksFilename(downloadedFilename);
        setDownloadedJksType('truststore');
        setShowJksInfoPopup(true);
      } else if (wasDockerVolumeFormat) {
        setDownloadedDockerVolumeFilename(downloadedFilename);
        setShowDockerVolumeInfoPopup(true);
      }
    } catch (error) {
      toast.error(`Failed to download certificate: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const handleRenew = () => {
    setRenewKeepKey(false);
    setRenewRevokeOld(false);
    setShowRenewDialog(true);
  };

  const confirmRenew = async () => {
    try {
      const data = await renewMutation.mutateAsync({
        id,
        generateNewKey: !(renewKeepKey && certQuery.data && hasLocalPrivateKey(certQuery.data)),
        revokeOriginal: renewRevokeOld,
      });
      setShowRenewDialog(false);
      await certQuery.refetch();
      utils.certificate.list.invalidate();
      toast.success(`Certificate renewed successfully. New ID: ${data.id}`);
      navigate({ to: `/certificates/${data.id}` });
    } catch (error) {
      toast.error(`Failed to renew certificate: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const handleRevoke = () => {
    setShowRevokeDialog(true);
  };

  const confirmRevoke = () => {
    revokeMutation.mutate(
      { id, reason: selectedReason, details: revokeDetails || undefined },
      {
        onSuccess: () => {
          certQuery.refetch();
          utils.certificate.list.invalidate();
          setShowRevokeDialog(false);
          setSelectedReason('unspecified');
          setRevokeDetails('');
          toast.success('Certificate revoked successfully');
        },
        onError: (error) => {
          toast.error(`Failed to revoke certificate: ${error.message}`);
        },
      }
    );
  };

  const handleDelete = async () => {
    const { confirmed } = await confirm({
      title: 'Delete this certificate?',
      description: 'This action cannot be undone.',
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (confirmed) {
      deleteMutation.mutate(
        { id },
        {
          onSuccess: () => {
            utils.certificate.list.invalidate();
            toast.success('Certificate deleted successfully');
            navigate({ to: '/certificates' });
          },
          onError: (error) => {
            toast.error(`Failed to delete certificate: ${error.message}`);
          },
        }
      );
    }
  };

  if (certQuery.isPending) {
    return (
      <div className="text-center py-8 text-muted-foreground">
        Loading certificate details...
      </div>
    );
  }

  if (certQuery.isError) {
    // A database record whose stored certificate data cannot be read comes back as CONFLICT (HTTP 409)
    // IMPORTANT: Check CONFLICT first, before NOT_FOUND, because error message may contain "not found"
    const isStoreInconsistency = certQuery.error.data?.code === 'CONFLICT';
    const isNotFound = !isStoreInconsistency && (
      certQuery.error.data?.code === 'NOT_FOUND' ||
      certQuery.error.message.toLowerCase().includes('not found')
    );

    // Inconsistency: the record exists in the database, but its stored certificate data cannot be read
    if (isStoreInconsistency) {
      // Extract metadata from error cause (sent by backend)
      const data = certQuery.error.data;
      const errorCause = (data && 'cause' in data ? data.cause : undefined) as {
        type?: string;
        certId?: string;
        kmsCertificateId?: string;
        subjectDn?: string;
        serialNumber?: string;
      } | undefined;

      const handleForceDelete = () => {
        setShowForceDeleteDialog(true);
      };

      const confirmForceDelete = () => {
        setForceDeleteError(null);
        deleteMutation.mutate(
          { id, forceDelete: true },
          {
            onSuccess: () => {
              utils.certificate.list.invalidate();
              setShowForceDeleteDialog(false);
              toast.success('Certificate record removed from database');
              navigate({ to: '/certificates' });
            },
            onError: (error) => {
              setForceDeleteError(error.message);
            },
          }
        );
      };

      return (
        <div className="max-w-2xl mx-auto py-12 space-y-6">
          {/* Force Delete Confirmation Dialog */}
          {showForceDeleteDialog && (
            <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
              <div className="bg-card border rounded-lg p-6 max-w-md w-full mx-4 shadow-lg">
                <h2 className="text-xl font-bold mb-4 text-destructive">Remove Certificate from Database</h2>
                <div className="space-y-4">
                  <p className="text-sm text-muted-foreground">
                    This will permanently remove the certificate record from the database.
                    Keys in the key store (if any) are not changed.
                  </p>
                  <div className="bg-orange-50 dark:bg-orange-900/20 border border-orange-200 dark:border-orange-800 rounded-md p-3">
                    <p className="text-sm font-medium text-orange-800 dark:text-orange-200">
                      Warning: This action cannot be undone.
                    </p>
                  </div>
                  <div className="text-sm">
                    <span className="text-muted-foreground">Certificate ID:</span>
                    <code className="ml-2 text-xs bg-muted px-2 py-0.5 rounded">{id}</code>
                  </div>
                  {forceDeleteError && (
                    <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-md p-3">
                      <p className="text-sm text-red-800 dark:text-red-300">
                        <strong>Error:</strong> {forceDeleteError}
                      </p>
                    </div>
                  )}
                </div>
                <div className="flex gap-3 mt-6">
                  <button
                    onClick={() => setShowForceDeleteDialog(false)}
                    disabled={deleteMutation.isPending}
                    className="flex-1 px-4 py-2 border rounded-md hover:bg-muted font-medium disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={confirmForceDelete}
                    disabled={deleteMutation.isPending}
                    className="flex-1 px-4 py-2 bg-red-600 text-white rounded-md hover:bg-red-700 font-medium shadow-sm disabled:opacity-50"
                  >
                    {deleteMutation.isPending ? 'Removing...' : 'Remove from Database'}
                  </button>
                </div>
              </div>
            </div>
          )}

          <div className="text-center space-y-2">
            <div className="text-5xl text-orange-500">409</div>
            <h2 className="text-xl font-semibold text-destructive">Certificate Data Not Available</h2>
          </div>

          <div className="bg-orange-50 dark:bg-orange-900/20 border border-orange-200 dark:border-orange-800 rounded-lg p-4 space-y-3">
            <p className="text-sm">
              <strong>Problem:</strong> This certificate exists in the application database but its stored
              certificate data or key could not be read.
            </p>
            <p className="text-sm text-muted-foreground">
              This can happen when:
            </p>
            <ul className="text-sm text-muted-foreground list-disc list-inside space-y-1">
              <li>The key or certificate object was deleted directly from the key store</li>
              <li>The key store or the database was restored from a backup that does not match the other</li>
              <li>There was a partial failure during certificate issuance</li>
              <li>The key store is sealed or temporarily unavailable</li>
            </ul>
          </div>

          <div className="bg-muted/50 rounded-lg p-4 space-y-3">
            <h3 className="text-sm font-semibold">Record Details (from Database)</h3>
            <div className="grid grid-cols-1 gap-2 text-sm">
              <div>
                <span className="text-muted-foreground">Certificate ID:</span>
                <code className="ml-2 text-xs bg-muted px-2 py-0.5 rounded">{id}</code>
              </div>
              {errorCause?.subjectDn && (
                <div>
                  <span className="text-muted-foreground">Subject DN:</span>
                  <code className="ml-2 text-xs bg-muted px-2 py-0.5 rounded break-all">{errorCause.subjectDn}</code>
                </div>
              )}
              {errorCause?.serialNumber && (
                <div>
                  <span className="text-muted-foreground">Serial Number:</span>
                  <code className="ml-2 text-xs bg-muted px-2 py-0.5 rounded">{errorCause.serialNumber}</code>
                </div>
              )}
              {errorCause?.kmsCertificateId && (
                <div>
                  <span className="text-muted-foreground">Stored object ID:</span>
                  <code className="ml-2 text-xs bg-muted px-2 py-0.5 rounded break-all">{errorCause.kmsCertificateId}</code>
                </div>
              )}
            </div>
            <div className="pt-2 border-t border-muted">
              <p className="text-xs text-muted-foreground">
                <strong>Error:</strong> {certQuery.error.message}
              </p>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row gap-3 justify-center">
            <button
              onClick={() => navigate({ to: '/certificates' })}
              className="inline-flex items-center justify-center gap-2 px-4 py-2 border rounded-md hover:bg-muted font-medium"
            >
              <FontAwesomeIcon icon={faArrowLeft} className="h-4 w-4" />
              Back to Certificates
            </button>
            <button
              onClick={() => certQuery.refetch()}
              className="inline-flex items-center justify-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 font-medium"
            >
              Retry
            </button>
            <button
              onClick={handleForceDelete}
              disabled={deleteMutation.isPending}
              className="inline-flex items-center justify-center gap-2 px-4 py-2 bg-red-600 text-white rounded-md hover:bg-red-700 font-medium disabled:opacity-50"
            >
              <FontAwesomeIcon icon={faTrash} className="h-4 w-4" />
              {deleteMutation.isPending ? 'Removing...' : 'Remove from Database'}
            </button>
          </div>
        </div>
      );
    }

    if (isNotFound) {
      return (
        <div className="text-center py-12 space-y-4">
          <div className="text-6xl">404</div>
          <h2 className="text-xl font-semibold">Certificate Not Found</h2>
          <p className="text-muted-foreground max-w-md mx-auto">
            The certificate you're looking for doesn't exist or may have been deleted.
          </p>
          <button
            onClick={() => navigate({ to: '/certificates' })}
            className="inline-flex items-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 font-medium"
          >
            <FontAwesomeIcon icon={faArrowLeft} className="h-4 w-4" />
            Back to Certificates
          </button>
        </div>
      );
    }

    return (
      <div className="text-center py-12 space-y-4">
        <div className="text-destructive text-lg font-semibold">Error Loading Certificate</div>
        <p className="text-muted-foreground max-w-md mx-auto">
          {certQuery.error.message}
        </p>
        <button
          onClick={() => navigate({ to: '/certificates' })}
          className="inline-flex items-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 font-medium"
        >
          <FontAwesomeIcon icon={faArrowLeft} className="h-4 w-4" />
          Back to Certificates
        </button>
      </div>
    );
  }

  const cert = certQuery.data;
  const localKey = hasLocalPrivateKey(cert);
  // A CSR-only record has no private key: offer only the certificate formats.
  const availableFormats = localKey ? DOWNLOAD_FORMATS : DOWNLOAD_FORMATS.filter(f => !f.hasPrivateKey);

  // Extract CN from Subject DN
  const cnMatch = cert.subjectDn.match(/CN=([^,]+)/);
  const commonName = cnMatch ? cnMatch[1] : cert.subjectDn;

  // Calculate days until expiration
  const daysUntilExpiry = Math.ceil((new Date(cert.notAfter).getTime() - now) / (1000 * 60 * 60 * 24));
  const isExpiringSoon = daysUntilExpiry <= 30 && daysUntilExpiry > 0;
  const isExpired = daysUntilExpiry <= 0;

  return (
    <div key={id} className="space-y-4">
      {lastExport && <div className="p-4 border rounded-md bg-muted/50 space-y-2">
        <p className="text-sm font-medium">Password for {lastExport.filename}</p>
        <ExportPasswordField id="last-export-password" label="Downloaded file password" value={lastExport.password} />
      </div>}

      {/* Download Dialog */}
      {showDownloadDialog && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-card border rounded-lg p-6 max-w-md w-full mx-4 shadow-lg">
            <h2 className="text-xl font-bold mb-4">Download Certificate</h2>

            {showPrivateKeyWarning ? (
              <div className="space-y-4">
                <div className="p-4 bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-md">
                  <h3 className="font-semibold text-yellow-900 dark:text-yellow-200 mb-2 flex items-center gap-2">
                    ⚠️ Security Warning
                  </h3>
                  <p className="text-sm text-yellow-800 dark:text-yellow-300">
                    This format includes the <strong>private key</strong>. Keep this file secure and never share it publicly.
                    Anyone with access to this file and the password can impersonate this certificate.
                  </p>
                </div>
                <div className="flex gap-3">
                  <button
                    onClick={() => setShowPrivateKeyWarning(false)}
                    className="flex-1 px-4 py-2 border rounded-md hover:bg-muted font-medium"
                  >
                    Go Back
                  </button>
                  <button
                    onClick={confirmDownload}
                    className="flex-1 px-4 py-2 bg-yellow-600 text-white rounded-md hover:bg-yellow-700 font-medium shadow-sm"
                  >
                    I Understand, Download
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="space-y-4">
                  <div>
                    <label htmlFor="format" className="block text-sm font-medium mb-2">
                      Format
                    </label>
                    <select
                      id="format"
                      value={downloadFormat}
                      onChange={(e) => setDownloadFormat(e.target.value as typeof downloadFormat)}
                      className="w-full px-3 py-2 border rounded-md bg-background"
                    >
                      {availableFormats.map((format) => (
                        <option key={format.value} value={format.value}>
                          {format.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  {supportsLegacy && (
                    <label className="flex items-center gap-2">
                      <input type="checkbox" checked={legacy} onChange={e => setLegacy(e.target.checked)} />
                      Legacy compatibility (SHA-1 and 3DES)
                    </label>
                  )}
                  {selectedFormat?.hasPrivateKey && (
                    <div className="space-y-3">
                      {!selectedFormat.requiresPassword && <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          id="encryptKey"
                          checked={encryptPrivateKey}
                          onChange={(e) => setEncryptPrivateKey(e.target.checked)}
                          className="w-4 h-4 rounded border-gray-300"
                        />
                        <label htmlFor="encryptKey" className="text-sm font-medium cursor-pointer">
                          Encrypt private key with password
                        </label>
                      </div>}

                      {(encryptPrivateKey || selectedFormat.requiresPassword) && (
                        <div>
                          <ExportPasswordField value={downloadPassword} onChange={setDownloadPassword} />
                          <p className="text-xs text-muted-foreground mt-1">
                            This password will protect the private key
                          </p>
                        </div>
                      )}

                      {!encryptPrivateKey && !selectedFormat.requiresPassword && (
                        <div className="p-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-md">
                          <p className="text-xs text-red-800 dark:text-red-300">
                            <strong>⚠️ Warning:</strong> The private key will be exported <strong>unencrypted</strong>. Anyone with access to this file can use the certificate.
                          </p>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Password field for formats that require password but don't have private key (e.g., JKS Truststore) */}
                  {selectedFormat?.requiresPassword && !selectedFormat?.hasPrivateKey && (
                    <div>
                      <ExportPasswordField value={downloadPassword} onChange={setDownloadPassword} />
                      <p className="text-xs text-muted-foreground mt-1">
                        This password will protect the keystore file
                      </p>
                    </div>
                  )}


                  {downloadFormat === 'all' && (
                    <div className="p-3 bg-purple-50 dark:bg-purple-900/20 border border-purple-200 dark:border-purple-800 rounded-md">
                      <p className="text-xs text-purple-800 dark:text-purple-300">
                        <strong>All Formats:</strong> The certificate will be exported in all available formats and packaged in a ZIP file.
                      </p>
                    </div>
                  )}
                </div>

                <div className="flex gap-3 mt-6">
                  <button
                    onClick={() => {
                      setShowDownloadDialog(false);
                      setDownloadFormat('pem');
                      setDownloadPassword('');
                      setEncryptPrivateKey(true);
                      setShowPrivateKeyWarning(false);
                    }}
                    className="flex-1 px-4 py-2 border rounded-md hover:bg-muted font-medium"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={confirmDownload}
                    className="flex-1 px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 font-medium shadow-sm"
                  >
                    Download
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* JKS Info Popup */}
      {showJksInfoPopup && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-card border rounded-lg p-6 max-w-lg w-full mx-4 shadow-lg">
            <h2 className="text-xl font-bold mb-4 flex items-center gap-2">
              <span className="text-green-600">✓</span> Java {downloadedJksType === 'keystore' ? 'KeyStore' : 'TrustStore'} Downloaded
            </h2>
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Your JKS file <strong className="text-foreground">{downloadedJksFilename}</strong> has been downloaded successfully.
              </p>

              {/* Purpose explanation based on type */}
              <div className="p-3 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-md">
                <h3 className="font-semibold text-amber-900 dark:text-amber-200 mb-1">
                  {downloadedJksType === 'keystore' ? 'What is a KeyStore?' : 'What is a TrustStore?'}
                </h3>
                <p className="text-sm text-amber-800 dark:text-amber-300">
                  {downloadedJksType === 'keystore'
                    ? 'A KeyStore contains your certificate with its private key (PrivateKeyEntry). Use it when your application needs to present this certificate as its identity, such as for SSL/TLS server authentication or client certificate authentication.'
                    : 'A TrustStore contains the CA certificate as a trusted entry (TrustedCertEntry). Use it when your application needs to verify certificates signed by this CA, such as validating client certificates or trusting a private CA.'}
                </p>
              </div>

              <div className="p-4 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-md">
                <h3 className="font-semibold text-blue-900 dark:text-blue-200 mb-2">
                  List {downloadedJksType === 'keystore' ? 'Entries' : 'Trusted Certificates'} in JKS
                </h3>
                <p className="text-sm text-blue-800 dark:text-blue-300 mb-2">
                  To view the {downloadedJksType === 'keystore' ? 'certificate and key' : 'trusted CA certificate'} stored in your JKS file, run:
                </p>
                <code className="block p-2 bg-black/10 dark:bg-white/10 rounded text-xs font-mono overflow-x-auto whitespace-pre">
{`keytool -list -v -keystore ${downloadedJksFilename}`}
                </code>
                <p className="text-xs text-blue-700 dark:text-blue-400 mt-2">
                  You will be prompted for the {downloadedJksType === 'keystore' ? 'keystore' : 'truststore'} password.
                </p>
              </div>

              <div className="p-3 bg-muted/50 rounded-md">
                <h4 className="font-medium text-sm mb-2">Other Useful Commands:</h4>
                <ul className="text-xs space-y-2 text-muted-foreground">
                  <li>
                    <strong>List aliases only:</strong>
                    <code className="block mt-1 p-1 bg-black/5 dark:bg-white/5 rounded font-mono">
                      keytool -list -keystore {downloadedJksFilename}
                    </code>
                  </li>
                  {downloadedJksType === 'keystore' ? (
                    <li>
                      <strong>Export certificate to file:</strong>
                      <code className="block mt-1 p-1 bg-black/5 dark:bg-white/5 rounded font-mono">
                        keytool -exportcert -alias mykey -keystore {downloadedJksFilename} -file cert.cer
                      </code>
                    </li>
                  ) : (
                    <li>
                      <strong>Import into Java cacerts:</strong>
                      <code className="block mt-1 p-1 bg-black/5 dark:bg-white/5 rounded font-mono">
                        keytool -importkeystore -srckeystore {downloadedJksFilename} -destkeystore $JAVA_HOME/lib/security/cacerts
                      </code>
                    </li>
                  )}
                </ul>
              </div>
            </div>
            <div className="flex justify-end mt-6">
              <button
                onClick={() => {
                  setShowJksInfoPopup(false);
                  setDownloadedJksFilename('');
                }}
                className="px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 font-medium shadow-sm"
              >
                Got it
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Docker Volume Info Popup */}
      {showDockerVolumeInfoPopup && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-card border rounded-lg p-6 max-w-lg w-full mx-4 shadow-lg">
            <h2 className="text-xl font-bold mb-4 flex items-center gap-2">
              <span className="text-green-600">✓</span> Docker Volume TAR Downloaded
            </h2>
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Your Docker volume TAR file <strong className="text-foreground">{downloadedDockerVolumeFilename}</strong> has been downloaded successfully.
              </p>

              <div className="p-4 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-md">
                <h3 className="font-semibold text-blue-900 dark:text-blue-200 mb-2">
                  Import into Docker Volume
                </h3>
                <p className="text-sm text-blue-800 dark:text-blue-300 mb-2">
                  To import the certificates into a Docker volume, run:
                </p>
                <code className="block p-2 bg-black/10 dark:bg-white/10 rounded text-xs font-mono overflow-x-auto whitespace-pre">
{`docker run --rm -v my_volume:/data -v $(pwd):/backup busybox tar xvf /backup/${downloadedDockerVolumeFilename} -C /data`}
                </code>
                <p className="text-xs text-blue-700 dark:text-blue-400 mt-2">
                  Replace <code className="bg-black/5 dark:bg-white/5 px-1 rounded">my_volume</code> with your target Docker volume name.
                </p>
              </div>

              <div className="p-3 bg-muted/50 rounded-md">
                <h4 className="font-medium text-sm mb-2">TAR File Structure:</h4>
                <code className="block p-2 bg-black/5 dark:bg-white/5 rounded text-xs font-mono">
                  certs/<br />
                  ├── {commonName}.pem     (certificate)<br />
                  ├── {commonName}.key     (private key)<br />
                  └── ca-chain.pem         (CA certificate)
                </code>
              </div>

            </div>
            <div className="flex justify-end mt-6">
              <button
                onClick={() => {
                  setShowDockerVolumeInfoPopup(false);
                  setDownloadedDockerVolumeFilename('');
                }}
                className="px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 font-medium shadow-sm"
              >
                Got it
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Revocation Dialog */}
      {showRenewDialog && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div role="dialog" aria-label="Renew certificate" className="bg-card border rounded-lg p-6 max-w-md w-full mx-4 shadow-lg">
            <h2 className="text-xl font-bold mb-4">Renew Certificate</h2>
            <p className="text-sm text-muted-foreground mb-4">
              Renewing issues a new certificate (new serial number and dates) with the same subject
              and SANs. By default it also creates a new private key.
            </p>
            <div className="space-y-4">
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={renewKeepKey && localKey}
                  disabled={!localKey}
                  onChange={(e) => setRenewKeepKey(e.target.checked)}
                  className="mt-1"
                />
                <span>
                  Keep the current key pair (same public key)
                  <span className="block text-xs text-muted-foreground">
                    {localKey
                      ? 'Only for certificates less than 90 days old. Otherwise a new key is created.'
                      : 'Not available: PKI Manager has no private key for this certificate (it was signed from a CSR).'}
                  </span>
                </span>
              </label>
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={renewRevokeOld}
                  onChange={(e) => setRenewRevokeOld(e.target.checked)}
                  className="mt-1"
                />
                <span>
                  Revoke the previous certificate (superseded)
                  <span className="block text-xs text-muted-foreground">
                    If unchecked, the previous certificate stays active until it expires or you revoke it.
                  </span>
                </span>
              </label>
            </div>
            <div className="flex gap-3 mt-6">
              <button
                onClick={() => setShowRenewDialog(false)}
                disabled={renewMutation.isPending}
                className="flex-1 px-4 py-2 border rounded-md hover:bg-muted font-medium disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={confirmRenew}
                disabled={renewMutation.isPending}
                className="flex-1 px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 font-medium shadow-sm disabled:opacity-50"
              >
                {renewMutation.isPending ? 'Renewing...' : 'Renew'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showRevokeDialog && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-card border rounded-lg p-6 max-w-md w-full mx-4 shadow-lg">
            <h2 className="text-xl font-bold mb-4">Revoke Certificate</h2>
            <div className="space-y-4">
              <div>
                <label htmlFor="reason" className="block text-sm font-medium mb-2">
                  Revocation Reason
                </label>
                <select
                  id="reason"
                  value={selectedReason}
                  onChange={(e) => setSelectedReason(e.target.value as typeof selectedReason)}
                  className="w-full px-3 py-2 border rounded-md bg-background"
                >
                  {REVOCATION_REASONS.map((reason) => (
                    <option key={reason.value} value={reason.value}>
                      {reason.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="details" className="block text-sm font-medium mb-2">
                  Additional Details (Optional)
                </label>
                <textarea
                  id="details"
                  value={revokeDetails}
                  onChange={(e) => setRevokeDetails(e.target.value)}
                  className="w-full px-3 py-2 border rounded-md bg-background"
                  rows={3}
                  maxLength={500}
                  placeholder="Provide additional context for the revocation..."
                />
                <p className="text-xs text-muted-foreground mt-1">
                  {revokeDetails.length}/500 characters
                </p>
              </div>
            </div>
            <div className="flex gap-3 mt-6">
              <button
                onClick={() => {
                  setShowRevokeDialog(false);
                  setSelectedReason('unspecified');
                  setRevokeDetails('');
                }}
                disabled={revokeMutation.isPending}
                className="flex-1 px-4 py-2 border rounded-md hover:bg-muted font-medium disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={confirmRevoke}
                disabled={revokeMutation.isPending}
                className="flex-1 px-4 py-2 bg-red-600 text-white rounded-md hover:bg-red-700 font-medium shadow-sm disabled:opacity-50"
              >
                {revokeMutation.isPending ? 'Revoking...' : 'Revoke Certificate'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Header */}
      <div className="flex items-center justify-between">
        <button
          onClick={() => navigate({ to: '/certificates' })}
          className="flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground cursor-pointer"
        >
          <FontAwesomeIcon icon={faArrowLeft} className="h-4 w-4" />
          Back to Certificates
        </button>

        <div className="flex gap-2">
          <button
            onClick={handleDownload}
            className="flex items-center gap-2 px-3 py-1.5 text-sm bg-primary text-primary-foreground rounded-md hover:bg-primary/90 font-medium shadow-sm disabled:opacity-50"
          >
            <FontAwesomeIcon icon={faDownload} className="h-4 w-4" />
            Download
          </button>

          {cert.status === 'active' && (
            <>
              <button
                onClick={handleRenew}
                disabled={renewMutation.isPending}
                className="flex items-center gap-2 px-3 py-1.5 text-sm bg-primary text-primary-foreground rounded-md hover:bg-primary/90 font-medium shadow-sm disabled:opacity-50"
              >
                <FontAwesomeIcon icon={faRotate} className="h-4 w-4" />
                Renew
              </button>

              <button
                onClick={handleRevoke}
                disabled={revokeMutation.isPending}
                className="flex items-center gap-2 px-3 py-1.5 text-sm bg-destructive text-destructive-foreground rounded-md hover:bg-destructive/90 font-medium shadow-sm disabled:opacity-50"
              >
                <FontAwesomeIcon icon={faCircleXmark} className="h-4 w-4" />
                Revoke
              </button>
            </>
          )}

          <button
            onClick={handleDelete}
            disabled={deleteMutation.isPending}
            className="flex items-center gap-2 px-3 py-1.5 text-sm bg-red-600 text-white rounded-md hover:bg-red-700 font-medium shadow-sm disabled:opacity-50"
          >
            <FontAwesomeIcon icon={faTrash} className="h-4 w-4" />
            Delete
          </button>
        </div>
      </div>

      {/* Primary Information Card */}
      <div className="rounded-lg border bg-card">
        <div className="p-4 border-b bg-muted/30">
          <div className="flex items-start justify-between">
            <div className="flex-1">
              <h1 className="text-2xl font-bold mb-1">{commonName}</h1>
              <p className="text-sm text-muted-foreground font-mono">{cert.subjectDn}</p>
            </div>
            <div className="flex gap-2">
              <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium ${
                cert.status === 'active'
                  ? 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200'
                  : cert.status === 'revoked'
                    ? 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200'
                    : 'bg-gray-100 text-gray-800 dark:bg-gray-900 dark:text-gray-200'
              }`}>
                {cert.status.toUpperCase()}
              </span>
              <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium ${
                cert.certificateType === 'server'
                  ? 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200'
                  : cert.certificateType === 'client'
                  ? 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200'
                  : cert.certificateType === 'dual'
                  ? 'bg-indigo-100 text-indigo-800 dark:bg-indigo-900 dark:text-indigo-200'
                  : cert.certificateType === 'code_signing'
                  ? 'bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200'
                  : cert.certificateType === 'email'
                  ? 'bg-cyan-100 text-cyan-800 dark:bg-cyan-900 dark:text-cyan-200'
                  : 'bg-gray-100 text-gray-800 dark:bg-gray-900 dark:text-gray-200'
              }`}>
                {cert.certificateType === 'dual' ? 'dual (mTLS)' : cert.certificateType}
              </span>
            </div>
          </div>
        </div>

        <div className="p-4 space-y-4">
          {/* Validity Period - Prominent */}
          <div className="flex items-start gap-3 p-3 bg-muted/50 rounded-md">
            <FontAwesomeIcon icon={faCalendar} className="h-5 w-5 text-primary mt-0.5" />
            <div className="flex-1">
              <h3 className="text-sm font-semibold mb-2">Validity Period</h3>
              <div className="grid grid-cols-2 gap-4 text-sm">
                <div>
                  <span className="text-muted-foreground">Valid From:</span>
                  <p className="font-medium">{new Date(cert.notBefore).toLocaleDateString()}</p>
                </div>
                <div>
                  <span className="text-muted-foreground">Valid Until:</span>
                  <p className="font-medium">{new Date(cert.notAfter).toLocaleDateString()}</p>
                </div>
              </div>
              {cert.status === 'active' && (
                <div className="mt-2">
                  <span className={`text-xs font-medium ${
                    isExpired ? 'text-red-600' : isExpiringSoon ? 'text-orange-600' : 'text-green-600'
                  }`}>
                    {isExpired ? '⚠ Expired' : isExpiringSoon ? `⚠ Expires in ${daysUntilExpiry} days` : `✓ Valid for ${daysUntilExpiry} days`}
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Subject Alternative Names - Prominent */}
          <div className="flex items-start gap-3 p-3 bg-muted/50 rounded-md">
            <FontAwesomeIcon icon={faShield} className="h-5 w-5 text-primary mt-0.5" />
            <div className="flex-1">
              <h3 className="text-sm font-semibold mb-2">Subject Alternative Names (SAN)</h3>
              {!cert.sanDns?.length && !cert.sanIp?.length && !cert.sanEmail?.length && !cert.sanUri?.length && !cert.sanOther?.length ? (
                <p className="text-sm text-muted-foreground">None</p>
              ) : (
                <div className="space-y-2">
                  {cert.sanDns && cert.sanDns.length > 0 && (
                    <div>
                      <span className="text-xs text-muted-foreground">DNS:</span>
                      <div className="flex flex-wrap gap-1.5 mt-1">
                        {cert.sanDns.map((dns, idx) => (
                          <span key={idx} className="inline-flex items-center px-2 py-0.5 rounded text-xs font-mono bg-background border">
                            {dns}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  {cert.sanIp && cert.sanIp.length > 0 && (
                    <div>
                      <span className="text-xs text-muted-foreground">IP:</span>
                      <div className="flex flex-wrap gap-1.5 mt-1">
                        {cert.sanIp.map((ip, idx) => (
                          <span key={idx} className="inline-flex items-center px-2 py-0.5 rounded text-xs font-mono bg-background border">
                            {ip}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  {cert.sanEmail && cert.sanEmail.length > 0 && (
                    <div>
                      <span className="text-xs text-muted-foreground">Email:</span>
                      <div className="flex flex-wrap gap-1.5 mt-1">
                        {cert.sanEmail.map((email, idx) => (
                          <span key={idx} className="inline-flex items-center px-2 py-0.5 rounded text-xs font-mono bg-background border">
                            {email}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  {cert.sanUri && cert.sanUri.length > 0 && (
                    <div>
                      <span className="text-xs text-muted-foreground">URI:</span>
                      <div className="flex flex-wrap gap-1.5 mt-1">
                        {cert.sanUri.map((uri, idx) => (
                          <span key={idx} className="inline-flex items-center px-2 py-0.5 rounded text-xs font-mono bg-background border">
                            {uri}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  {cert.sanOther && cert.sanOther.length > 0 && (
                    <div>
                      <span className="text-xs text-muted-foreground">Other names:</span>
                      <div className="flex flex-wrap gap-1.5 mt-1">
                        {cert.sanOther.map((name, idx) => (
                          <span key={idx} className="inline-flex items-center px-2 py-0.5 rounded text-xs font-mono bg-background border">
                            {name}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Issuing CA - Prominent */}
          <div
            className="flex items-start gap-3 p-3 bg-muted/50 rounded-md cursor-pointer hover:bg-muted/70 transition-colors"
            onClick={() => navigate({ to: `/cas/${cert.issuingCA.id}` })}
            role="button"
            tabIndex={0}
          >
            <FontAwesomeIcon icon={faAward} className="h-5 w-5 text-primary mt-0.5" />
            <div className="flex-1">
              <h3 className="text-sm font-semibold mb-2">Issued By (Certificate Authority)</h3>
              <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
                <div>
                  <span className="text-muted-foreground text-xs">CA Subject:</span>
                  <p className="font-mono text-xs">{cert.issuingCA.subjectDn}</p>
                </div>
                <div>
                  <span className="text-muted-foreground text-xs">CA Serial Number:</span>
                  <p className="font-mono text-xs">{cert.issuingCA.serialNumber}</p>
                </div>
              </div>
              <p className="text-xs text-primary mt-2">Click to view CA details →</p>
            </div>
          </div>

          {/* Technical Details */}
          <div className="flex items-start gap-3 p-3 bg-muted/50 rounded-md">
            <FontAwesomeIcon icon={faKey} className="h-5 w-5 text-primary mt-0.5" />
            <div className="flex-1">
              <h3 className="text-sm font-semibold mb-2">Technical Details</h3>
              <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                <div>
                  <span className="text-muted-foreground text-xs">Standard:</span>
                  <p className="font-mono">X.509 v3</p>
                </div>
                <div>
                  <span className="text-muted-foreground text-xs">Serial Number:</span>
                  <p className="font-mono text-xs">{cert.serialNumber}</p>
                </div>
                <div>
                  <span className="text-muted-foreground text-xs">Certificate ID:</span>
                  <p className="font-mono text-xs truncate" title={cert.id}>{cert.id}</p>
                </div>
                <div>
                  <span className="text-muted-foreground text-xs">CA ID:</span>
                  <p className="font-mono text-xs truncate" title={cert.caId}>{cert.caId}</p>
                </div>
              </div>
            </div>
          </div>

          {/* Key storage information */}
          <div className="flex items-start gap-3 p-3 bg-muted/50 rounded-md">
            <FontAwesomeIcon icon={faDatabase} className="h-5 w-5 text-primary mt-0.5" />
            <div className="flex-1">
              <h3 className="text-sm font-semibold mb-2">Storage Location</h3>
              <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-sm">
                <div className="col-span-2" data-testid="cert-key-storage">
                  <span className="text-muted-foreground text-xs">Private key:</span>
                  <p className={localKey ? 'font-mono' : 'text-xs'}>{localKey ? KEY_STORE_NAME : NO_LOCAL_KEY_NOTE}</p>
                </div>
                {localKey && (
                  <div className="col-span-2">
                    <span className="text-muted-foreground text-xs">Key reference:</span>
                    <p className="font-mono text-xs break-all">{cert.kmsKeyId}</p>
                  </div>
                )}
                <div>
                  <span className="text-muted-foreground text-xs">Created:</span>
                  <p>{new Date(cert.createdAt).toLocaleString()}</p>
                </div>
                <div>
                  <span className="text-muted-foreground text-xs">Last Modified:</span>
                  <p>{new Date(cert.updatedAt).toLocaleString()}</p>
                </div>
              </div>
            </div>
          </div>

          {/* Revocation Information */}
          {cert.status === 'revoked' && cert.revocationDate && (
            <div className="flex items-start gap-3 p-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-md">
              <FontAwesomeIcon icon={faCircleXmark} className="h-5 w-5 text-red-600 mt-0.5" />
              <div className="flex-1">
                <h3 className="text-sm font-semibold text-red-900 dark:text-red-200 mb-2">Revocation Information</h3>
                <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
                  <div>
                    <span className="text-red-700 dark:text-red-300 text-xs">Date:</span>
                    <p className="font-medium">{new Date(cert.revocationDate).toLocaleString()}</p>
                  </div>
                  <div>
                    <span className="text-red-700 dark:text-red-300 text-xs">Reason:</span>
                    <p className="font-medium">{cert.revocationReason || 'Not specified'}</p>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Certificate PEM - Collapsible */}
      <details className="rounded-lg border bg-card">
        <summary className="p-3 cursor-pointer hover:bg-muted/50 font-medium text-sm">
          Certificate PEM (Click to expand)
        </summary>
        <div className="px-3 pb-3">
          <pre className="p-3 bg-muted rounded-md text-xs font-mono overflow-x-auto">
            {cert.certificatePem}
          </pre>
        </div>
      </details>
    </div>
  );
}
