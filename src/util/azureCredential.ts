// DefaultAzureCredential reads process.env. Keep scoped identities atomic and
// reject other scoped SDK authentication modes before they can use the host.
const unsupportedIdentity =
  /^(?:AZURE_(?:FEDERATED_TOKEN_FILE|CLIENT_CERTIFICATE_.*|CLIENT_SEND_CERTIFICATE_CHAIN|USERNAME|PASSWORD|ADDITIONALLY_ALLOWED_TENANTS|CONFIG_DIR|IDENTITY_.*|KUBERNETES_.*|POD_IDENTITY_AUTHORITY_HOST|REGIONAL_AUTHORITY_NAME)|IDENTITY_ENDPOINT|IDENTITY_HEADER|MSI_ENDPOINT|MSI_SECRET|IMDS_ENDPOINT)$/;

function requireEnvironmentCredential(selector?: string) {
  const name = selector?.trim().toLowerCase();
  if (name && !['prod', 'environmentcredential'].includes(name)) {
    throw new Error(
      'AZURE_TOKEN_CREDENTIALS must allow EnvironmentCredential for an explicit Azure client secret.',
    );
  }
}

export function resolveAzurePrincipal(
  layers: (Readonly<Record<string, string | undefined>> | undefined)[],
) {
  const selector = layers.find(
    (layer) => layer?.AZURE_TOKEN_CREDENTIALS !== undefined,
  )?.AZURE_TOKEN_CREDENTIALS;
  for (const env of layers) {
    if (!env) {
      continue;
    }
    if (Object.keys(env).some((key) => unsupportedIdentity.test(key) && env[key] !== undefined)) {
      throw new Error(
        'Scoped certificate, workload and other native Azure identity settings require the host environment.',
      );
    }
    const {
      AZURE_TENANT_ID: tenantId,
      AZURE_CLIENT_ID: clientId,
      AZURE_CLIENT_SECRET: clientSecret,
      AZURE_AUTHORITY_HOST: authorityHost,
    } = env;
    if ([tenantId, clientId, clientSecret, authorityHost].every((value) => value === undefined)) {
      continue;
    }
    if (!tenantId?.trim() || !clientId?.trim() || !clientSecret?.trim()) {
      throw new Error(
        'An explicit Azure service principal requires azureClientId, azureTenantId and azureClientSecret together, or AZURE_CLIENT_ID, AZURE_TENANT_ID and AZURE_CLIENT_SECRET in one environment scope.',
      );
    }
    if (authorityHost !== undefined && !authorityHost.trim()) {
      throw new Error('An explicit AZURE_AUTHORITY_HOST cannot be empty.');
    }
    requireEnvironmentCredential(selector);
    return { tenantId, clientId, clientSecret, authorityHost };
  }
  if (selector !== undefined && selector !== process.env.AZURE_TOKEN_CREDENTIALS) {
    throw new Error('Scoped AZURE_TOKEN_CREDENTIALS requires an explicit Azure service principal.');
  }
  return undefined;
}

export async function createAzureCredential(principal: ReturnType<typeof resolveAzurePrincipal>) {
  const { ClientSecretCredential, DefaultAzureCredential } = await import('@azure/identity');
  if (!principal) {
    return new DefaultAzureCredential();
  }
  requireEnvironmentCredential(process.env.AZURE_TOKEN_CREDENTIALS);
  return new ClientSecretCredential(
    principal.tenantId,
    principal.clientId,
    principal.clientSecret,
    {
      authorityHost: principal.authorityHost,
    },
  );
}
