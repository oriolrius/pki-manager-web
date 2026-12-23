import type { FastifyInstance } from 'fastify';
import type { FastifyDynamicSwaggerOptions } from '@fastify/swagger';
import type { FastifySwaggerUiOptions } from '@fastify/swagger-ui';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { openApiSchemas } from './schemas/openapi-schemas.js';
import { APP_LICENSE, APP_VERSION } from '../lib/version.js';

export const swaggerOptions: FastifyDynamicSwaggerOptions = {
  openapi: {
    openapi: '3.1.0',
    info: {
      title: 'PKI Manager REST API',
      description: `Public Key Infrastructure (PKI) Management System REST API.

This API provides RESTful endpoints for managing Certificate Authorities (CAs),
certificates, Certificate Revocation Lists (CRLs), and related operations.

## OpenAPI Specification

The OpenAPI 3.1 specification is available at:
- **JSON**: \`/api/v1/openapi.json\`
- **YAML**: \`/api/v1/openapi.yaml\`

Use these URLs to integrate with third-party tools, code generators, or API clients.

## Features
- Certificate Authority management (create, revoke, delete)
- Certificate lifecycle management (issue, renew, revoke, download)
- Bulk operations for certificates
- CRL generation and distribution
- Audit logging and reporting
- Global search across all entities

## Authentication

Most API endpoints require authentication via OAuth2/OIDC Bearer tokens.

### Obtaining a Token

**For users (web application):** Authentication is handled automatically via the web UI using Authorization Code flow with PKCE.

**For machine-to-machine (M2M) access:** Use the Client Credentials flow:

\`\`\`bash
curl -X POST "http://keycloak:8080/realms/pki-dev/protocol/openid-connect/token" \\
  -d "grant_type=client_credentials" \\
  -d "client_id=pki-service" \\
  -d "client_secret=YOUR_SECRET"
\`\`\`

### Using the Token

Include the token in the Authorization header:

\`\`\`
Authorization: Bearer <access_token>
\`\`\`

### Integration service tokens (Kubernetes, SCEP, other services)

The X.509 endpoints under \`/api/v1/external\` always require a CA-bound
\`pkimg_...\` service token, including when OIDC is disabled. Use the separate
**integrationToken** authorization scheme in Swagger. OIDC JWTs do not replace
service tokens on these endpoints.

Create an integration in **Operations → Integrations**, choose its type
(\`kubernetes\`, \`scep\`, or \`generic\`) and issuing CA, and copy the token
shown once at creation. Never distribute this backend token to SCEP devices.

Integration management uses the separate tRPC API at \`/trpc/integration.*\`
(list, getById, register, revoke), outside this REST specification. Register and
revoke require an admin role when OIDC is enabled. The legacy \`cluster.*\`
API remains compatible; new clients should use \`integration.*\`.

### Public Endpoints (No Auth Required)

- \`GET /health\` - Health check
- \`GET /api/docs\` - This documentation
- \`GET /api/v1/openapi.json\` - OpenAPI specification
- \`GET /cas/:caId.pem\` - CA certificate download
- \`GET /crl/:caId.crl\` - CRL download

## Rate Limiting
No rate limiting is currently enforced. This may change in future versions.
`,
      version: APP_VERSION,
      contact: {
        name: 'PKI Manager Team',
      },
      license: { ...APP_LICENSE },
    },
    servers: [
      {
        url: '/api/v1',
        description: 'REST API v1',
      },
    ],
    tags: [
      {
        name: 'External Issuer',
        description: 'CA-scoped X.509 issuance, certificate status and revocation for Kubernetes, SCEP and generic integrations. Uses integrationToken, not an OIDC JWT.',
      },
      {
        name: 'Install',
        description: 'The public routes of the install command of Workload Identity. A one-time code is the credential.',
      },
      {
        name: 'Certificate Authorities',
        description: 'Manage Certificate Authorities (CAs) - create, list, revoke, and delete root CAs',
      },
      {
        name: 'Certificates',
        description: 'Certificate lifecycle operations - issue, list, renew, revoke, download, and delete certificates',
      },
      {
        name: 'Bulk Operations',
        description: 'Batch operations for certificates - bulk issue, revoke, renew, delete, and download',
      },
      {
        name: 'CRLs',
        description: 'Certificate Revocation List operations - generate and retrieve CRLs',
      },
      {
        name: 'Search',
        description: 'Global search across CAs, certificates, and domains',
      },
      {
        name: 'Domains',
        description: 'Domain listing with certificate statistics',
      },
      {
        name: 'Dashboard',
        description: 'Dashboard statistics and expiring items',
      },
      {
        name: 'Audit',
        description: 'Audit log queries and report generation',
      },
    ],
    security: [
      { bearerAuth: [] },
    ],
    components: {
      securitySchemes: {
        spireToken: {
          type: 'apiKey',
          in: 'header',
          name: 'X-Vault-Token',
          description: 'Token of a trust domain (Workload Identity). It works only on the two SPIRE upstream routes.',
        },
        integrationToken: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'pkimg_ service token',
          description: 'CA-bound service token created under Operations → Integrations. Required for /external endpoints even when OIDC is disabled; independent of the OIDC JWT used for management.',
        },
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'JWT token obtained from OIDC provider (Keycloak, Auth0, Okta, etc.)',
        },
      },
      schemas: {
        // Common error response (manual - not from Zod)
        Error: {
          type: 'object' as const,
          properties: {
            error: {
              type: 'object' as const,
              properties: {
                code: {
                  type: 'string' as const,
                  description: 'Error code',
                  example: 'VALIDATION_ERROR',
                },
                message: {
                  type: 'string' as const,
                  description: 'Human-readable error message',
                  example: 'Invalid input',
                },
                details: {
                  type: 'array' as const,
                  items: {
                    type: 'object' as const,
                    properties: {
                      field: { type: 'string' as const },
                      message: { type: 'string' as const },
                    },
                  },
                  description: 'Detailed validation errors',
                },
              },
              required: ['code', 'message'],
            },
          },
          required: ['error'],
        },
        // Pagination response wrapper (manual - not from Zod)
        Pagination: {
          type: 'object' as const,
          properties: {
            total: {
              type: 'integer' as const,
              description: 'Total number of items',
            },
            limit: {
              type: 'integer' as const,
              description: 'Maximum items per page',
            },
            offset: {
              type: 'integer' as const,
              description: 'Current offset',
            },
            hasMore: {
              type: 'boolean' as const,
              description: 'Whether more items are available',
            },
          },
          required: ['total', 'limit', 'offset', 'hasMore'],
        },

        // === Schemas generated from Zod ===

        // Common/Enum schemas
        SubjectDN: openApiSchemas.SubjectDN,
        CertificateStatus: openApiSchemas.CertificateStatus,
        CertificateType: openApiSchemas.CertificateType,
        KeyAlgorithm: openApiSchemas.KeyAlgorithm,
        RevocationReason: openApiSchemas.RevocationReason,

        // CA Request schemas
        CreateCaRequest: openApiSchemas.CreateCaRequest,
        ListCasRequest: openApiSchemas.ListCasRequest,
        RevokeCaRequest: openApiSchemas.RevokeCaRequest,
        DeleteCaRequest: openApiSchemas.DeleteCaRequest,

        // Certificate Request schemas
        CreateCertificateRequest: openApiSchemas.CreateCertificateRequest,
        ListCertificatesRequest: openApiSchemas.ListCertificatesRequest,
        RenewCertificateRequest: openApiSchemas.RenewCertificateRequest,
        RevokeCertificateRequest: openApiSchemas.RevokeCertificateRequest,
        DeleteCertificateRequest: openApiSchemas.DeleteCertificateRequest,
        DownloadCertificateRequest: openApiSchemas.DownloadCertificateRequest,
        CertificateDetail: openApiSchemas.CertificateDetail,

        // Bulk Operation schemas
        BulkCreateCertificatesRequest: openApiSchemas.BulkCreateCertificatesRequest,
        BulkRevokeCertificatesRequest: openApiSchemas.BulkRevokeCertificatesRequest,
        BulkRenewCertificatesRequest: openApiSchemas.BulkRenewCertificatesRequest,
        BulkDeleteCertificatesRequest: openApiSchemas.BulkDeleteCertificatesRequest,
        BulkDownloadCertificatesRequest: openApiSchemas.BulkDownloadCertificatesRequest,

        // CRL schemas
        GenerateCrlRequest: openApiSchemas.GenerateCrlRequest,
        GetCrlRequest: openApiSchemas.GetCrlRequest,
        ListCrlsRequest: openApiSchemas.ListCrlsRequest,

        // Audit schemas
        ListAuditLogRequest: openApiSchemas.ListAuditLogRequest,
        GenerateReportRequest: openApiSchemas.GenerateReportRequest,
      },
      responses: {
        BadRequest: {
          description: 'Bad Request - Invalid input parameters',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/Error' },
            },
          },
        },
        NotFound: {
          description: 'Resource not found',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/Error' },
            },
          },
        },
        Conflict: {
          description: 'Conflict - Resource state prevents operation',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/Error' },
            },
          },
        },
        InternalError: {
          description: 'Internal server error',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/Error' },
            },
          },
        },
      },
    },
  },
};

export const swaggerUiOptions: FastifySwaggerUiOptions = {
  routePrefix: '/api/docs',
  uiConfig: {
    docExpansion: 'list',
    deepLinking: true,
    displayRequestDuration: true,
    filter: true,
    showExtensions: true,
    syntaxHighlight: {
      theme: 'monokai',
    },
  },
  staticCSP: true,
};

export async function registerOpenAPI(fastify: FastifyInstance): Promise<void> {
  // Register Swagger for OpenAPI spec generation
  await fastify.register(swagger, swaggerOptions);

  // Register Swagger UI
  await fastify.register(swaggerUi, swaggerUiOptions);
}
