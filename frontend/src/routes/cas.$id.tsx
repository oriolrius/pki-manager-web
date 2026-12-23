import { useCurrentTime } from '@/lib/use-current-time';
import type { RouterInputs } from '../lib/trpc';
import { createFileRoute, Link as RouterLink, useNavigate } from '@tanstack/react-router';
import { trpc } from '@/lib/trpc';
import { getApiUrl } from '@/lib/config';
import { downloadFile } from '@/lib/download';
import { generateExportPassword } from '@/lib/export-password';
import { ExportPasswordField } from '@/components/ExportPasswordField';
import { ArrowLeft, XCircle, Trash2, Calendar, Key, Database, Award, Link, Check, Download } from 'lucide-react';
import { useState } from 'react';
import { useToast, useConfirm } from '@/components/ui';
import { KEY_STORE_NAME } from '@/lib/key-store';
import { Callout } from '@/components/ssh/Callout';
import { domainOfSubject } from '@/lib/spiffe';

export const Route = createFileRoute('/cas/$id')({
  component: CADetail,
  // Force component to remount when id changes
  pendingComponent: () => (
    <div className="text-center py-8 text-muted-foreground">
      Loading CA details...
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

function CADetail() {
  const now = useCurrentTime();
  const { id } = Route.useParams();
  const navigate = useNavigate();
  // Disable retries for CONFLICT errors (database and key store disagree) - they won't resolve with retries
  const caQuery = trpc.ca.getById.useQuery({ id }, {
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
  const toast = useToast();
  const confirm = useConfirm();
  const [showRevokeDialog, setShowRevokeDialog] = useState(false);
  const [showForceDeleteDialog, setShowForceDeleteDialog] = useState(false);
  const [showSuccessDialog, setShowSuccessDialog] = useState(false);
  const [successMessage, setSuccessMessage] = useState('');
  const [forceDeleteError, setForceDeleteError] = useState<string | null>(null);
  const [selectedReason, setSelectedReason] = useState<RouterInputs['ca']['revoke']['reason']>('unspecified');
  const [revokeDetails, setRevokeDetails] = useState('');
  const [linkCopied, setLinkCopied] = useState(false);
  const [legacy, setLegacy] = useState(false);
  const [selectedFormat, setSelectedFormat] = useState<'pem' | 'crt' | 'der' | 'cer' | 'p12-truststore' | 'p12-keystore' | 'jks-truststore' | 'jks-keystore'>('pem');
  const supportsLegacy = selectedFormat.startsWith('p12-');
  const [downloadPassword, setDownloadPassword] = useState(generateExportPassword);
  const [isDownloading, setIsDownloading] = useState(false);
  const [lastExport, setLastExport] = useState<{ format: string; password: string } | null>(null);

  // CA private-key export is off unless the server sets ALLOW_CA_KEY_EXPORT=true (admin only).
  const keyExportPolicy = trpc.ca.keyExportPolicy.useQuery();
  const keyExportEnabled = keyExportPolicy.data?.enabled ?? false;
  // A CA of a workload domain has a non-exportable key, whatever the policy says.
  const reserved = (caQuery.data?.purpose ?? 'general') !== 'general';
  const keyExportAllowed = !reserved && (keyExportPolicy.data?.allowed ?? false);
  const keyExportNote = reserved ? 'The key of this CA cannot be exported.' : keyExportEnabled
    ? 'CA private key export needs the admin role.'
    : 'CA private key export is disabled on this server (ALLOW_CA_KEY_EXPORT=false). Keystore formats are not available.';

  const revokeMutation = trpc.ca.revoke.useMutation();
  const deleteMutation = trpc.ca.delete.useMutation();

  // Get backend base URL from runtime config
  const apiBaseUrl = getApiUrl().replace('/trpc', '');

  // Helper to check if format needs password
  const formatNeedsPassword = (format: string) => {
    return ['p12-truststore', 'p12-keystore', 'jks-truststore', 'jks-keystore'].includes(format);
  };

  // Require a usable password for every protected export.
  const formatRequiresPassword = (format: string) => {
    return formatNeedsPassword(format);
  };

  // Download URL. It never carries the export password: URLs end up in browser
  // history and proxy/server logs. The password goes in the X-Export-Password header.
  const getDownloadUrl = (format: string) => `${apiBaseUrl}/api/v1/cas/${id}/download?format=${format}${legacy && format.startsWith('p12-') ? '&legacy=true' : ''}`;

  // Displayed and copied URLs are password-free.
  const downloadUrls = {
    // Certificate formats
    pem: getDownloadUrl('pem'),
    crt: getDownloadUrl('crt'),
    der: getDownloadUrl('der'),
    cer: getDownloadUrl('cer'),
    // Truststore formats
    'p12-truststore': getDownloadUrl('p12-truststore'),
    'jks-truststore': getDownloadUrl('jks-truststore'),
    // Keystore formats
    'p12-keystore': getDownloadUrl('p12-keystore'),
    'jks-keystore': getDownloadUrl('jks-keystore'),
  };

  const downloadUrl = getDownloadUrl(selectedFormat);

  const handleRevoke = () => {
    setShowRevokeDialog(true);
  };

  const confirmRevoke = () => {
    revokeMutation.mutate(
      { id, reason: selectedReason, details: revokeDetails || undefined },
      {
        onSuccess: () => {
          caQuery.refetch();
          utils.ca.list.invalidate();
          utils.certificate.list.invalidate(); // CA revocation cascades to all certificates
          setShowRevokeDialog(false);
          setSelectedReason('unspecified');
          setRevokeDetails('');
          toast.success('CA revoked successfully');
        },
        onError: (error) => {
          toast.error(`Failed to revoke CA: ${error.message}`);
        },
      }
    );
  };

  const handleDelete = async () => {
    const { confirmed } = await confirm({
      title: 'Delete this CA?',
      description: 'This action cannot be undone and will affect all issued certificates.',
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (confirmed) {
      deleteMutation.mutate(
        { id },
        {
          onSuccess: () => {
            utils.ca.list.invalidate();
            toast.success('CA deleted successfully');
            navigate({ to: '/cas' });
          },
          onError: (error) => {
            toast.error(`Failed to delete CA: ${error.message}`);
          },
        }
      );
    }
  };

  const handleDownload = async (format = selectedFormat) => {
    if (format.endsWith('-keystore') && !keyExportAllowed) {
      toast.error(keyExportNote);
      return;
    }
    if (formatRequiresPassword(format) && downloadPassword.length < 8) {
      toast.error('Use an export password with at least 8 characters.');
      return;
    }
    setIsDownloading(true);
    const extension = format.startsWith('p12-') ? 'p12' : format.startsWith('jks-') ? 'jks' : format;
    try {
      await downloadFile(
        getDownloadUrl(format),
        `ca-${id}.${extension}`,
        formatNeedsPassword(format) ? { password: downloadPassword } : undefined,
      );
      if (formatNeedsPassword(format)) setLastExport({ format, password: downloadPassword });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Download failed.');
    } finally {
      setIsDownloading(false);
    }
  };

  const handleCopyPermalink = async () => {
    try {
      await navigator.clipboard.writeText(downloadUrl);
      setLinkCopied(true);
      setTimeout(() => setLinkCopied(false), 2000);
    } catch (error) {
      console.error('Failed to copy link:', error);
      toast.error('Failed to copy link to clipboard');
    }
  };

  if (caQuery.isPending) {
    return (
      <div className="text-center py-8 text-muted-foreground">
        Loading CA details...
      </div>
    );
  }

  if (caQuery.isError) {
    // A database record whose stored certificate data cannot be read comes back as CONFLICT (HTTP 409)
    // IMPORTANT: Check CONFLICT first, before NOT_FOUND, because error message may contain "not found"
    const isStoreInconsistency = caQuery.error.data?.code === 'CONFLICT';
    const isNotFound = !isStoreInconsistency && (
      caQuery.error.data?.code === 'NOT_FOUND' ||
      caQuery.error.message.toLowerCase().includes('not found')
    );

    if (isStoreInconsistency) {
      // Extract metadata from error cause (sent by backend)
      const data = caQuery.error.data;
      const errorCause = (data && 'cause' in data ? data.cause : undefined) as {
        type?: string;
        caId?: string;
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
              utils.ca.list.invalidate();
              setShowForceDeleteDialog(false);
              setSuccessMessage('CA record removed from database successfully');
              setShowSuccessDialog(true);
            },
            onError: (error) => {
              setForceDeleteError(error.message);
            },
          }
        );
      };

      return (
        <div className="max-w-2xl mx-auto py-12 space-y-6">
          {/* Success Dialog */}
          {showSuccessDialog && (
            <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
              <div className="bg-card border rounded-lg p-6 max-w-md w-full mx-4 shadow-lg">
                <div className="flex items-center gap-3 mb-4">
                  <div className="flex-shrink-0 w-10 h-10 bg-green-100 dark:bg-green-900/30 rounded-full flex items-center justify-center">
                    <svg className="w-6 h-6 text-green-600 dark:text-green-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                    </svg>
                  </div>
                  <h2 className="text-xl font-bold text-green-700 dark:text-green-400">Success</h2>
                </div>
                <p className="text-sm text-muted-foreground mb-6">
                  {successMessage}
                </p>
                <button
                  onClick={() => {
                    setShowSuccessDialog(false);
                    navigate({ to: '/cas' });
                  }}
                  className="w-full px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 font-medium"
                >
                  Go to Certificate Authorities
                </button>
              </div>
            </div>
          )}

          {/* Force Delete Confirmation Dialog */}
          {showForceDeleteDialog && (
            <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
              <div className="bg-card border rounded-lg p-6 max-w-md w-full mx-4 shadow-lg">
                <h2 className="text-xl font-bold mb-4 text-destructive">Remove CA from Database</h2>
                <div className="space-y-4">
                  <p className="text-sm text-muted-foreground">
                    This will permanently remove the CA record from the database.
                    Keys in the key store (if any) are not changed.
                  </p>
                  <div className="bg-orange-50 dark:bg-orange-900/20 border border-orange-200 dark:border-orange-800 rounded-md p-3">
                    <p className="text-sm font-medium text-orange-800 dark:text-orange-200">
                      Warning: This action cannot be undone.
                    </p>
                  </div>
                  <div className="text-sm">
                    <span className="text-muted-foreground">CA ID:</span>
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
            <h2 className="text-xl font-semibold text-destructive">CA Data Not Available</h2>
          </div>

          <div className="bg-orange-50 dark:bg-orange-900/20 border border-orange-200 dark:border-orange-800 rounded-lg p-4 space-y-3">
            <p className="text-sm">
              <strong>Problem:</strong> This CA exists in the application database but its stored
              certificate data or key could not be read.
            </p>
            <p className="text-sm text-muted-foreground">
              This can happen when:
            </p>
            <ul className="text-sm text-muted-foreground list-disc list-inside space-y-1">
              <li>The key or certificate object was deleted directly from the key store</li>
              <li>The key store or the database was restored from a backup that does not match the other</li>
              <li>There was a partial failure during CA creation</li>
              <li>The key store is sealed or temporarily unavailable</li>
            </ul>
          </div>

          <div className="bg-muted/50 rounded-lg p-4 space-y-3">
            <h3 className="text-sm font-semibold">Record Details (from Database)</h3>
            <div className="grid grid-cols-1 gap-2 text-sm">
              <div>
                <span className="text-muted-foreground">CA ID:</span>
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
                <strong>Error:</strong> {caQuery.error.message}
              </p>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row gap-3 justify-center">
            <button
              onClick={() => navigate({ to: '/cas' })}
              className="inline-flex items-center justify-center gap-2 px-4 py-2 border rounded-md hover:bg-muted font-medium"
            >
              <ArrowLeft className="h-4 w-4" />
              Back to CAs
            </button>
            <button
              onClick={() => caQuery.refetch()}
              className="inline-flex items-center justify-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 font-medium"
            >
              Retry
            </button>
            <button
              onClick={handleForceDelete}
              disabled={deleteMutation.isPending}
              className="inline-flex items-center justify-center gap-2 px-4 py-2 bg-red-600 text-white rounded-md hover:bg-red-700 font-medium disabled:opacity-50"
            >
              <Trash2 className="h-4 w-4" />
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
          <h2 className="text-xl font-semibold">Certificate Authority Not Found</h2>
          <p className="text-muted-foreground max-w-md mx-auto">
            The CA you're looking for doesn't exist or may have been deleted.
          </p>
          <button
            onClick={() => navigate({ to: '/cas' })}
            className="inline-flex items-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 font-medium"
          >
            <ArrowLeft className="h-4 w-4" />
            Back to Certificate Authorities
          </button>
        </div>
      );
    }

    return (
      <div className="text-center py-12 space-y-4">
        <div className="text-destructive text-lg font-semibold">Error Loading CA</div>
        <p className="text-muted-foreground max-w-md mx-auto">
          {caQuery.error.message}
        </p>
        <button
          onClick={() => navigate({ to: '/cas' })}
          className="inline-flex items-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 font-medium"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to Certificate Authorities
        </button>
      </div>
    );
  }

  const ca = caQuery.data;

  // Extract CN from Subject DN
  const cnMatch = ca.subjectDn.match(/CN=([^,]+)/);
  const commonName = cnMatch ? cnMatch[1] : ca.subjectDn;

  // Calculate days until expiration
  const daysUntilExpiry = Math.ceil((new Date(ca.notAfter).getTime() - now) / (1000 * 60 * 60 * 24));
  const isExpiringSoon = daysUntilExpiry <= 30 && daysUntilExpiry > 0;
  const isExpired = daysUntilExpiry <= 0;

  return (
    <div key={id} className="space-y-4">
      {/* Revocation Dialog */}
      {showRevokeDialog && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-card border rounded-lg p-6 max-w-md w-full mx-4 shadow-lg">
            <h2 className="text-xl font-bold mb-4">Revoke Certificate Authority</h2>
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
                {revokeMutation.isPending ? 'Revoking...' : 'Revoke CA'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Navigation and CA actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          onClick={() => navigate({ to: '/cas' })}
          className="inline-flex min-h-10 shrink-0 items-center gap-2 rounded-md border bg-card px-3 py-2 text-sm font-medium text-foreground shadow-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to Certificate Authorities
        </button>

        <div className="flex flex-wrap items-center gap-2">
          {!reserved && ca.status === 'active' && (
            <button
              onClick={handleRevoke}
              disabled={revokeMutation.isPending}
              className="flex items-center gap-2 min-h-10 px-3 py-2 text-sm bg-orange-600 text-white rounded-md hover:bg-orange-700 font-medium shadow-sm disabled:opacity-50"
            >
              <XCircle className="h-4 w-4" />
              Revoke
            </button>
          )}

          {!reserved && (
          <button
            onClick={handleDelete}
            disabled={deleteMutation.isPending}
            className="flex items-center gap-2 min-h-10 px-3 py-2 text-sm bg-red-600 text-white rounded-md hover:bg-red-700 font-medium shadow-sm disabled:opacity-50"
          >
            <Trash2 className="h-4 w-4" />
            Delete
          </button>
          )}
        </div>
      </div>

      {reserved && (
        <Callout title={`This CA belongs to the workload domain ${domainOfSubject(ca.subjectDn)}`}>
          It cannot issue certificates, its key cannot be exported, and you cannot revoke or delete it here.{' '}
          <RouterLink to="/spiffe/domain" search={{ domain: domainOfSubject(ca.subjectDn) ?? '' }} className="underline">Go to the domain</RouterLink>
        </Callout>
      )}

      <section aria-label="Export certificate authority" className="rounded-lg border bg-card p-4 text-card-foreground">
        <div className="flex flex-wrap items-start gap-4">
          <div className="w-full space-y-1 sm:w-64">
            <label htmlFor="ca-export-format" className="block text-sm font-medium">Download format</label>
          <select
            id="ca-export-format"
            value={selectedFormat}
            onChange={(e) => setSelectedFormat(e.target.value as typeof selectedFormat)}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <optgroup label="Certificate (public only)">
              <option value="pem">PEM - Text format</option>
              <option value="crt">CRT - Text certificate</option>
              <option value="der">DER - Binary compact</option>
              <option value="cer">CER - Windows compatible</option>
            </optgroup>
            <optgroup label="Truststore (public only)">
              <option value="p12-truststore">P12 - PKCS#12 Truststore</option>
              <option value="jks-truststore">JKS - Java Truststore</option>
            </optgroup>
            {keyExportAllowed && (
              <optgroup label="Keystore (with private key)">
                <option value="p12-keystore">P12 - PKCS#12 Keystore</option>
                <option value="jks-keystore">JKS - Java Keystore</option>
              </optgroup>
            )}
          </select>
          {supportsLegacy && (
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={legacy} onChange={e => setLegacy(e.target.checked)} />
              Legacy compatibility (SHA-1 and 3DES)
            </label>
          )}
          {!keyExportAllowed && (
            <p className="text-xs text-muted-foreground" data-testid="ca-key-export-note">{keyExportNote}</p>
          )}
          </div>

          <div className="w-full min-w-0 sm:flex-1">
            <ExportPasswordField id="ca-export-password" value={downloadPassword} onChange={isDownloading ? undefined : setDownloadPassword} />
          </div>

          <div className="flex flex-wrap items-center gap-2 sm:pt-6">
          <button
            onClick={() => void handleDownload()}
            disabled={isDownloading || (formatRequiresPassword(selectedFormat) && downloadPassword.length < 8)}
            className="flex items-center gap-2 min-h-10 px-3 py-2 text-sm bg-primary text-primary-foreground rounded-md hover:bg-primary/90 disabled:opacity-50"
          >
            <Download className="h-4 w-4" />
            {isDownloading ? 'Downloading…' : 'Download'}
          </button>

          <button
            title="API URL without the password. Send the password in the X-Export-Password header; an Authorization header is required when OIDC is enabled."
            onClick={handleCopyPermalink}
            className="flex items-center gap-2 min-h-10 px-3 py-2 text-sm border bg-background text-foreground rounded-md hover:bg-muted font-medium shadow-sm disabled:opacity-50"
          >
            {linkCopied ? (
              <>
                <Check className="h-4 w-4" />
                Copied!
              </>
            ) : (
              <>
                <Link className="h-4 w-4" />
                Copy Link
              </>
            )}
          </button>

          </div>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          Copied and displayed links never contain the export password. For API calls, send it in the
          X-Export-Password header: a password in a URL ends up in browser history and server logs.
        </p>
      </section>

      {lastExport && <div className="p-4 border rounded-md bg-muted/50 space-y-2">
        <p className="text-sm font-medium">Password used for the last {lastExport.format} download</p>
        <ExportPasswordField id="last-ca-export-password" label="Downloaded file password" value={lastExport.password} />
      </div>}

      {/* Primary Information Card */}
      <div className="rounded-lg border bg-card">
        <div className="p-4 border-b bg-muted/30">
          <div className="flex items-start justify-between">
            <div className="flex-1">
              <h1 className="text-2xl font-bold mb-1">{commonName}</h1>
              <p className="text-sm text-muted-foreground font-mono">{ca.subjectDn}</p>
            </div>
            <div className="flex gap-2">
              <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium ${
                ca.status === 'active'
                  ? 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200'
                  : ca.status === 'revoked'
                    ? 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200'
                    : 'bg-gray-100 text-gray-800 dark:bg-gray-900 dark:text-gray-200'
              }`}>
                {ca.status.toUpperCase()}
              </span>
              <span className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium bg-primary/10 text-primary">
                Certificate Authority
              </span>
            </div>
          </div>
        </div>

        <div className="p-4 space-y-4">
          {/* Validity Period - Prominent */}
          <div className="flex items-start gap-3 p-3 bg-muted/50 rounded-md">
            <Calendar className="h-5 w-5 text-primary mt-0.5" />
            <div className="flex-1">
              <h3 className="text-sm font-semibold mb-2">Validity Period</h3>
              <div className="grid grid-cols-2 gap-4 text-sm">
                <div>
                  <span className="text-muted-foreground">Valid From:</span>
                  <p className="font-medium">{new Date(ca.notBefore).toLocaleDateString()}</p>
                </div>
                <div>
                  <span className="text-muted-foreground">Valid Until:</span>
                  <p className="font-medium">{new Date(ca.notAfter).toLocaleDateString()}</p>
                </div>
              </div>
              {ca.status === 'active' && (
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

          {/* Certificate Type - Prominent */}
          <div className="flex items-start gap-3 p-3 bg-muted/50 rounded-md">
            <Award className="h-5 w-5 text-primary mt-0.5" />
            <div className="flex-1">
              <h3 className="text-sm font-semibold mb-2">Certificate Type</h3>
              <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
                <div>
                  <span className="text-muted-foreground text-xs">Type:</span>
                  <p className="font-medium">Self-Signed Root CA</p>
                </div>
                <div>
                  <span className="text-muted-foreground text-xs">Issuer:</span>
                  <p className="font-mono text-xs">{ca.subjectDn}</p>
                </div>
              </div>
              <p className="text-xs text-muted-foreground mt-2">This CA signs its own certificate (root of trust)</p>
            </div>
          </div>

          {/* Technical Details */}
          <div className="flex items-start gap-3 p-3 bg-muted/50 rounded-md">
            <Key className="h-5 w-5 text-primary mt-0.5" />
            <div className="flex-1">
              <h3 className="text-sm font-semibold mb-2">Technical Details</h3>
              <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                <div>
                  <span className="text-muted-foreground text-xs">Standard:</span>
                  <p className="font-mono">X.509 v3</p>
                </div>
                <div>
                  <span className="text-muted-foreground text-xs">Key Algorithm:</span>
                  <p className="font-mono">{ca.keyAlgorithm}</p>
                </div>
                <div>
                  <span className="text-muted-foreground text-xs">Serial Number:</span>
                  <p className="font-mono text-xs">{ca.serialNumber}</p>
                </div>
                <div>
                  <span className="text-muted-foreground text-xs">CA ID:</span>
                  <p className="font-mono text-xs truncate" title={ca.id}>{ca.id}</p>
                </div>
              </div>
            </div>
          </div>

          {/* Key storage and download URLs */}
          <div className="flex items-start gap-3 p-3 bg-muted/50 rounded-md">
            <Database className="h-5 w-5 text-primary mt-0.5" />
            <div className="flex-1">
              <h3 className="text-sm font-semibold mb-2">Storage & Download URLs</h3>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-x-4 gap-y-3 text-sm">
                {/* Certificate formats (public only) */}
                <div>
                  <span className="text-muted-foreground text-xs block mb-1 font-semibold">📜 Certificate Formats (public only):</span>
                  <div className="space-y-0.5 ml-2">
                    {(['pem', 'crt', 'der', 'cer'] as const).map((format) => (
                      <div key={format} className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-muted-foreground uppercase w-8">
                          {format}:
                        </span>
                        <button
                          type="button"
                          disabled={isDownloading || (formatNeedsPassword(format) && downloadPassword.length < 8)}
                          className="font-mono text-xs text-primary hover:underline break-all flex-1 text-left disabled:opacity-50"
                          onClick={() => void handleDownload(format)}
                        >
                          {downloadUrls[format]}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Truststore formats */}
                <div>
                  <span className="text-muted-foreground text-xs block mb-1 font-semibold">🔐 Truststore Formats (public only):</span>
                  <div className="space-y-0.5 ml-2">
                    {(['p12-truststore', 'jks-truststore'] as const).map((format) => (
                      <div key={format} className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-muted-foreground w-24">
                          {format === 'p12-truststore' ? 'P12 Trust:' : 'JKS Trust:'}
                        </span>
                        <button
                          type="button"
                          disabled={isDownloading || (formatNeedsPassword(format) && downloadPassword.length < 8)}
                          className="font-mono text-xs text-primary hover:underline break-all flex-1 text-left disabled:opacity-50"
                          onClick={() => void handleDownload(format)}
                        >
                          {downloadUrls[format]}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Keystore formats (with private key) */}
                <div>
                  <span className="text-muted-foreground text-xs block mb-1 font-semibold">🔑 Keystore Formats (with private key):</span>
                  <div className="space-y-0.5 ml-2">
                    {!keyExportAllowed && (
                      <p className="text-xs text-muted-foreground">{keyExportNote}</p>
                    )}
                    {keyExportAllowed && (['p12-keystore', 'jks-keystore'] as const).map((format) => (
                      <div key={format} className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-muted-foreground w-24">
                          {format === 'p12-keystore' ? 'P12 Key:' : 'JKS Key:'}
                        </span>
                        <button type="button"
                          disabled={isDownloading || downloadPassword.length < 8}
                          onClick={() => void handleDownload(format)}
                          className="font-mono text-xs text-primary hover:underline break-all flex-1 text-left disabled:opacity-50">
                          {downloadUrls[format]}
                        </button>
                      </div>
                    ))}
                  </div>
                  {keyExportAllowed && (
                    <p className="text-xs text-orange-600 dark:text-orange-400 mt-1 ml-2">
                      ⚠️ Keystore formats expose the private key. Every export is audited.
                    </p>
                  )}
                </div>

                {/* Key store */}
                <div>
                  <span className="text-muted-foreground text-xs block mb-1 font-semibold">🗝️ Private key:</span>
                  <div className="ml-2">
                    <span className="text-muted-foreground text-xs">Key store:</span>
                    <p className="font-mono text-sm">{KEY_STORE_NAME}</p>
                    {ca.kmsKeyId && (
                      <div className="mt-2">
                        <span className="text-muted-foreground text-xs">Key reference:</span>
                        <p className="font-mono text-xs break-all">{ca.kmsKeyId}</p>
                      </div>
                    )}
                  </div>
                </div>

                {/* Created and Last Modified */}
                <div>
                  <span className="text-muted-foreground text-xs">Created:</span>
                  <p>{new Date(ca.createdAt).toLocaleString()}</p>
                </div>
                <div>
                  <span className="text-muted-foreground text-xs">Last Modified:</span>
                  <p>{new Date(ca.updatedAt).toLocaleString()}</p>
                </div>
              </div>
            </div>
          </div>

          {/* Revocation Information */}
          {ca.status === 'revoked' && ca.revocationDate && (
            <div className="flex items-start gap-3 p-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-md">
              <XCircle className="h-5 w-5 text-red-600 mt-0.5" />
              <div className="flex-1">
                <h3 className="text-sm font-semibold text-red-900 dark:text-red-200 mb-2">Revocation Information</h3>
                <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
                  <div>
                    <span className="text-red-700 dark:text-red-300 text-xs">Date:</span>
                    <p className="font-medium">{new Date(ca.revocationDate).toLocaleString()}</p>
                  </div>
                  <div>
                    <span className="text-red-700 dark:text-red-300 text-xs">Reason:</span>
                    <p className="font-medium">{ca.revocationReason || 'Not specified'}</p>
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
            {ca.certificatePem}
          </pre>
        </div>
      </details>
    </div>
  );
}
