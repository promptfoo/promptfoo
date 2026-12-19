import React, { useState } from 'react';

import { Alert, AlertContent, AlertDescription } from '@app/components/ui/alert';
import { Button } from '@app/components/ui/button';
import { Input } from '@app/components/ui/input';
import { Label } from '@app/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@app/components/ui/select';
import { Switch } from '@app/components/ui/switch';
import { Textarea } from '@app/components/ui/textarea';
import { useToast } from '@app/hooks/useToast';
import {
  AlertTriangle,
  Check,
  File,
  Info,
  Key,
  KeyRound,
  Lock,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import { validatePrivateKey } from '../../../utils/crypto';
import { SetupSection } from '../../SetupSection';
import SensitiveTextField from './SensitiveTextField';

import type { HttpProviderOptions } from '../../../types';

interface TlsHttpsConfigTabProps {
  selectedTarget: HttpProviderOptions;
  updateCustomTarget: (field: string, value: unknown) => void;
}

type TlsConfig = NonNullable<NonNullable<HttpProviderOptions['config']>['tls']>;

// The editor also saves the "none" selection for server-only verification.
type TlsPatch = Partial<Omit<TlsConfig, 'certificateType'>> & { certificateType?: string };

interface TlsInputProps {
  tls: TlsConfig;
  updateTls: (patch: TlsPatch) => void;
}

const PEM_FIELDS = {
  cert: {
    path: '/path/to/client-cert.pem',
    inline: '-----BEGIN CERTIFICATE-----\n...certificate content...\n-----END CERTIFICATE-----',
    choose: 'Choose Certificate File',
    replace: 'Replace Certificate',
    loaded: 'Certificate loaded',
    InlineIcon: Key,
  },
  key: {
    path: '/path/to/client-key.pem',
    inline: '-----BEGIN PRIVATE KEY-----\n...key content...\n-----END PRIVATE KEY-----',
    choose: 'Choose Key File',
    replace: 'Replace Key',
    loaded: 'Key loaded',
    InlineIcon: KeyRound,
  },
  ca: {
    path: '/path/to/ca-cert.pem',
    inline: '-----BEGIN CERTIFICATE-----\n...CA certificate content...\n-----END CERTIFICATE-----',
    choose: 'Choose CA File',
    replace: 'Replace CA Certificate',
    loaded: 'CA certificate loaded',
    InlineIcon: Lock,
  },
};

function PemInput({ field, tls, updateTls }: TlsInputProps & { field: keyof typeof PEM_FIELDS }) {
  const { showToast } = useToast();
  const { path, inline, choose, replace, loaded, InlineIcon } = PEM_FIELDS[field];
  const UploadIcon = field === 'ca' ? ShieldCheck : Upload;
  const modeField = `${field}InputType` as const;
  const pathField = `${field}Path` as const;
  const uploadId = `tls-${field}-upload`;
  const mode = tls[modeField];

  const setContent = (content: string) => updateTls({ [field]: content, [pathField]: undefined });

  const onUpload = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) {
      return;
    }
    const reader = new FileReader();
    reader.onload = async () => {
      const content = reader.result as string;
      setContent(content);
      if (field === 'key') {
        try {
          await validatePrivateKey(content);
          showToast('Private key validated successfully', 'success');
        } catch (error) {
          showToast(`Key loaded but validation failed: ${(error as Error).message}`, 'warning');
        }
      } else {
        showToast(
          field === 'ca'
            ? 'CA certificate uploaded successfully'
            : 'Certificate uploaded successfully',
          'success',
        );
      }
    };
    reader.readAsText(file);
  };

  return (
    <>
      <div className="flex gap-2">
        <Button
          variant={mode === 'upload' ? 'default' : 'outline'}
          onClick={() => updateTls({ [modeField]: 'upload' })}
        >
          <UploadIcon className="mr-2 size-4" />
          Upload
        </Button>
        <Button
          variant={mode === 'path' ? 'default' : 'outline'}
          onClick={() => updateTls({ [modeField]: 'path' })}
        >
          <File className="mr-2 size-4" />
          File Path
        </Button>
        <Button
          variant={mode === 'inline' ? 'default' : 'outline'}
          onClick={() => updateTls({ [modeField]: 'inline' })}
        >
          <InlineIcon className="mr-2 size-4" />
          Paste Inline
        </Button>
      </div>

      {mode === 'upload' && (
        <div className="flex items-center gap-2">
          <input
            type="file"
            accept={field === 'key' ? '.pem,.key' : '.pem,.crt,.cer'}
            className="hidden"
            id={uploadId}
            onChange={onUpload}
          />
          <label htmlFor={uploadId}>
            <Button variant="outline" asChild>
              <span>{tls[field] ? replace : choose}</span>
            </Button>
          </label>
          {tls[field] && (
            <span className="text-sm text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
              <Check className="size-4" /> {loaded}
            </span>
          )}
        </div>
      )}

      {mode === 'path' && (
        <Input
          placeholder={path}
          value={tls[pathField] || ''}
          onChange={(e) => updateTls({ [pathField]: e.target.value, [field]: undefined })}
        />
      )}

      {mode === 'inline' && (
        <Textarea
          rows={4}
          placeholder={inline}
          value={tls[field] || ''}
          onChange={(e) => setContent(e.target.value)}
        />
      )}
    </>
  );
}

function JksInput({ tls, updateTls }: TlsInputProps) {
  const { showToast } = useToast();

  return (
    <div className="space-y-4">
      <h3 className="font-medium">JKS (Java KeyStore) Certificate</h3>

      <div className="rounded-lg border border-border p-4 space-y-4">
        <Alert variant="info">
          <Info className="size-4" />
          <AlertContent>
            <AlertDescription>
              Upload a JKS file to automatically extract the certificate and private key for TLS
              configuration. The jks-js library will be used to convert the JKS content to PEM
              format.
            </AlertDescription>
          </AlertContent>
        </Alert>

        <div className="space-y-2">
          <h4 className="font-medium">JKS File Input</h4>
          <div className="flex gap-2">
            <Button
              variant={tls.jksInputType === 'upload' ? 'default' : 'outline'}
              onClick={() => updateTls({ jksInputType: 'upload' })}
            >
              <Upload className="mr-2 size-4" />
              Upload JKS
            </Button>
            <Button
              variant={tls.jksInputType === 'path' ? 'default' : 'outline'}
              onClick={() => updateTls({ jksInputType: 'path' })}
            >
              <File className="mr-2 size-4" />
              File Path
            </Button>
          </div>

          {tls.jksInputType === 'upload' && (
            <div className="space-y-2">
              <input
                type="file"
                accept=".jks,.keystore"
                className="hidden"
                id="tls-jks-upload"
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (file) {
                    const reader = new FileReader();
                    reader.onload = async (event) => {
                      try {
                        const arrayBuffer = event.target?.result as ArrayBuffer;
                        const base64 = btoa(String.fromCharCode(...new Uint8Array(arrayBuffer)));

                        updateTls({
                          jksContent: base64,
                          jksPath: undefined,
                          jksFileName: file.name,
                        });

                        showToast(
                          'JKS file uploaded successfully. Enter password to extract certificates.',
                          'success',
                        );
                      } catch (error) {
                        showToast(`Failed to load JKS file: ${(error as Error).message}`, 'error');
                      }
                    };
                    reader.readAsArrayBuffer(file);
                  }
                }}
              />
              <label htmlFor="tls-jks-upload">
                <Button variant="outline" asChild>
                  <span>
                    {tls.jksContent
                      ? `Replace JKS (${tls.jksFileName || 'loaded'})`
                      : 'Choose JKS File'}
                  </span>
                </Button>
              </label>
              {tls.jksContent && (
                <div className="flex items-center gap-2">
                  <span className="text-sm text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
                    <Check className="size-4" /> JKS file loaded:{' '}
                    {tls.jksFileName || 'keystore.jks'}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-destructive"
                    onClick={() =>
                      updateTls({
                        jksContent: undefined,
                        jksFileName: undefined,
                        cert: undefined,
                        key: undefined,
                      })
                    }
                  >
                    Clear
                  </Button>
                </div>
              )}
            </div>
          )}

          {tls.jksInputType === 'path' && (
            <div className="space-y-2">
              <Input
                placeholder="/path/to/keystore.jks"
                value={tls.jksPath || ''}
                onChange={(e) =>
                  updateTls({
                    jksPath: e.target.value,
                    jksContent: undefined,
                  })
                }
              />
              <p className="text-sm text-muted-foreground">
                Path to JKS keystore file on the server
              </p>
            </div>
          )}
        </div>

        <SensitiveTextField
          label="Keystore Password"
          placeholder="Enter keystore password"
          value={tls.passphrase || ''}
          onChange={(e) => updateTls({ passphrase: e.target.value })}
          required
          helperText="Password for the JKS keystore (required to extract certificates)"
        />

        <div className="space-y-2">
          <Label htmlFor="jks-key-alias">Key Alias (Optional)</Label>
          <Input
            id="jks-key-alias"
            placeholder="mykey"
            value={tls.keyAlias || ''}
            onChange={(e) => updateTls({ keyAlias: e.target.value })}
          />
          <p className="text-sm text-muted-foreground">
            Alias of the key to extract. If not specified, the first available key will be used.
          </p>
        </div>

        {tls.jksContent && tls.passphrase && (
          <div className="space-y-2">
            <Button
              onClick={async () => {
                try {
                  showToast(
                    'JKS extraction will be performed on the backend. The certificate and key will be automatically converted to PEM format for TLS use.',
                    'info',
                  );

                  updateTls({ jksExtractConfigured: true });
                } catch (error) {
                  showToast(
                    `Failed to configure JKS extraction: ${(error as Error).message}`,
                    'error',
                  );
                }
              }}
            >
              <KeyRound className="mr-2 size-4" />
              Configure JKS Extraction
            </Button>

            {tls.jksExtractConfigured && (
              <Alert variant="success">
                <Check className="size-4" />
                <AlertContent>
                  <AlertDescription>
                    JKS extraction configured. The certificate and private key will be extracted
                    from the JKS file on the backend using the provided password and key alias.
                  </AlertDescription>
                </AlertContent>
              </Alert>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function PfxInput({ tls, updateTls }: TlsInputProps) {
  const { showToast } = useToast();

  return (
    <div className="space-y-4">
      <h3 className="font-medium">PFX/PKCS#12 Certificate Bundle</h3>

      <div className="rounded-lg border border-border p-4 space-y-4">
        <div className="flex gap-2">
          <Button
            variant={tls.pfxInputType === 'upload' ? 'default' : 'outline'}
            onClick={() => updateTls({ pfxInputType: 'upload' })}
          >
            <Upload className="mr-2 size-4" />
            Upload
          </Button>
          <Button
            variant={tls.pfxInputType === 'path' ? 'default' : 'outline'}
            onClick={() => updateTls({ pfxInputType: 'path' })}
          >
            <File className="mr-2 size-4" />
            File Path
          </Button>
          <Button
            variant={tls.pfxInputType === 'base64' ? 'default' : 'outline'}
            onClick={() => updateTls({ pfxInputType: 'base64' })}
          >
            <Lock className="mr-2 size-4" />
            Base64
          </Button>
        </div>

        {tls.pfxInputType === 'upload' && (
          <div className="flex items-center gap-2">
            <input
              type="file"
              accept=".pfx,.p12"
              className="hidden"
              id="tls-pfx-upload"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) {
                  const reader = new FileReader();
                  reader.onload = (event) => {
                    const arrayBuffer = event.target?.result as ArrayBuffer;
                    const base64 = btoa(String.fromCharCode(...new Uint8Array(arrayBuffer)));
                    updateTls({
                      pfx: base64,
                      pfxPath: undefined,
                    });
                    showToast('PFX certificate uploaded successfully', 'success');
                  };
                  reader.readAsArrayBuffer(file);
                }
              }}
            />
            <label htmlFor="tls-pfx-upload">
              <Button variant="outline" asChild>
                <span>{tls.pfx ? 'Replace PFX' : 'Choose PFX File'}</span>
              </Button>
            </label>
            {tls.pfx && (
              <span className="text-sm text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
                <Check className="size-4" /> PFX loaded
              </span>
            )}
          </div>
        )}

        {tls.pfxInputType === 'path' && (
          <Input
            placeholder="/path/to/certificate.pfx"
            value={tls.pfxPath || ''}
            onChange={(e) =>
              updateTls({
                pfxPath: e.target.value,
                pfx: undefined,
              })
            }
          />
        )}

        {tls.pfxInputType === 'base64' && (
          <div className="space-y-2">
            <Textarea
              rows={4}
              placeholder="Base64-encoded PFX content"
              value={typeof tls.pfx === 'string' ? tls.pfx : ''}
              onChange={(e) =>
                updateTls({
                  pfx: e.target.value,
                  pfxPath: undefined,
                })
              }
            />
            <p className="text-sm text-muted-foreground">
              Paste the base64-encoded content of your PFX file
            </p>
          </div>
        )}

        <SensitiveTextField
          label="PFX Passphrase"
          placeholder="Enter passphrase for PFX"
          value={tls.passphrase || ''}
          onChange={(e) => updateTls({ passphrase: e.target.value })}
          helperText="Password for the PFX certificate bundle"
        />
      </div>
    </div>
  );
}

const TlsHttpsConfigTab: React.FC<TlsHttpsConfigTabProps> = ({
  selectedTarget,
  updateCustomTarget,
}) => {
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const tls = selectedTarget.config?.tls;
  const updateTls = (patch: TlsPatch) => updateCustomTarget('tls', { ...tls, ...patch });

  return (
    <>
      <p className="mb-6">
        Configure TLS certificates for secure HTTPS connections, including custom CA certificates,
        client certificates for mutual TLS, and PFX certificate bundles. See{' '}
        <a
          href="https://www.promptfoo.dev/docs/providers/http/#tlshttps-configuration"
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary hover:underline"
        >
          docs
        </a>{' '}
        for more information.
      </p>

      <div className="flex items-center gap-2">
        <Switch
          id="tls-enabled"
          checked={!!tls?.enabled}
          onCheckedChange={(checked) => {
            if (checked) {
              updateTls({
                enabled: true,
                rejectUnauthorized: tls?.rejectUnauthorized ?? true,
              });
            } else {
              updateCustomTarget('tls', undefined);
            }
          }}
        />
        <Label htmlFor="tls-enabled">Enable TLS configuration</Label>
      </div>

      {tls?.enabled && (
        <div className="mt-6 space-y-8">
          <div className="space-y-2">
            <Label>Certificate Type</Label>
            <Select
              value={tls.certificateType || 'none'}
              onValueChange={(certificateType) => {
                const usesPem = certificateType === 'pem' || certificateType === 'jks';
                updateTls({
                  certificateType,
                  cert: usesPem ? tls.cert : undefined,
                  certPath: usesPem ? tls.certPath : undefined,
                  key: usesPem ? tls.key : undefined,
                  keyPath: usesPem ? tls.keyPath : undefined,
                  pfx: certificateType === 'pfx' ? tls.pfx : undefined,
                  pfxPath: certificateType === 'pfx' ? tls.pfxPath : undefined,
                  passphrase: usesPem || certificateType === 'pfx' ? tls.passphrase : undefined,
                  jksPath: certificateType === 'jks' ? tls.jksPath : undefined,
                  keyAlias: certificateType === 'jks' ? tls.keyAlias : undefined,
                });
              }}
            >
              <SelectTrigger>
                <SelectValue placeholder="Select certificate type" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">No Client Certificate</SelectItem>
                <SelectItem value="pem">PEM (Separate cert/key files)</SelectItem>
                <SelectItem value="jks">JKS (Java KeyStore)</SelectItem>
                <SelectItem value="pfx">PFX/PKCS#12 Bundle</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-sm text-muted-foreground">
              Select "No Client Certificate" for server-only verification, or choose a certificate
              type for mutual TLS
            </p>
          </div>

          {tls.certificateType === 'pem' && (
            <div className="space-y-4">
              <h3 className="font-medium">PEM Certificate Configuration</h3>

              <div className="rounded-lg border border-border p-4 space-y-4">
                <h4 className="font-medium">Client Certificate</h4>
                <PemInput field="cert" tls={tls} updateTls={updateTls} />
              </div>

              <div className="rounded-lg border border-border p-4 space-y-4">
                <h4 className="font-medium">Private Key</h4>
                <PemInput field="key" tls={tls} updateTls={updateTls} />
              </div>

              <div className="rounded-lg border border-border p-4 space-y-4">
                <h4 className="font-medium">Private Key Password (Optional)</h4>
                <SensitiveTextField
                  label="Password"
                  placeholder="Enter password for encrypted private key"
                  value={tls.passphrase || ''}
                  onChange={(e) => updateTls({ passphrase: e.target.value })}
                  helperText="Required only if your private key file is encrypted (e.g., starts with 'BEGIN ENCRYPTED PRIVATE KEY')"
                />
              </div>
            </div>
          )}

          {tls.certificateType === 'jks' && <JksInput tls={tls} updateTls={updateTls} />}

          {tls.certificateType === 'pfx' && <PfxInput tls={tls} updateTls={updateTls} />}

          <div className="space-y-4">
            <h3 className="font-medium">CA Certificate (Optional)</h3>
            <div className="rounded-lg border border-border p-4 space-y-4">
              <p className="text-sm text-muted-foreground">
                Provide a custom CA certificate to verify the server's certificate
              </p>
              <PemInput field="ca" tls={tls} updateTls={updateTls} />
            </div>
          </div>

          <div className="space-y-4">
            <h3 className="font-medium">Security Options</h3>
            <div className="rounded-lg border border-border p-4 space-y-4">
              <div className="flex items-center gap-2">
                <Switch
                  id="reject-unauthorized"
                  checked={tls.rejectUnauthorized !== false}
                  onCheckedChange={(checked) => updateTls({ rejectUnauthorized: checked })}
                />
                <Label htmlFor="reject-unauthorized">Reject Unauthorized Certificates</Label>
              </div>
              {tls.rejectUnauthorized === false && (
                <Alert variant="warning">
                  <AlertTriangle className="size-4" />
                  <AlertContent>
                    <AlertDescription>
                      Disabling certificate verification is dangerous and should never be used in
                      production!
                    </AlertDescription>
                  </AlertContent>
                </Alert>
              )}

              <div className="space-y-2">
                <Label htmlFor="tls-servername">Server Name (SNI)</Label>
                <Input
                  id="tls-servername"
                  placeholder="api.example.com"
                  value={tls.servername || ''}
                  onChange={(e) => updateTls({ servername: e.target.value })}
                />
                <p className="text-sm text-muted-foreground">
                  Override the Server Name Indication (SNI) hostname
                </p>
              </div>
            </div>
          </div>

          <SetupSection
            title="Advanced TLS Options"
            isExpanded={advancedOpen}
            onExpandedChange={setAdvancedOpen}
          >
            <div className="mt-2 rounded-lg border border-border p-4 space-y-4">
              <div className="space-y-2">
                <Label htmlFor="tls-ciphers">Cipher Suites</Label>
                <Input
                  id="tls-ciphers"
                  placeholder="TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256"
                  value={tls.ciphers || ''}
                  onChange={(e) => updateTls({ ciphers: e.target.value })}
                />
                <p className="text-sm text-muted-foreground">
                  Specify allowed cipher suites (OpenSSL format)
                </p>
              </div>

              {(['minVersion', 'maxVersion'] as const).map((field) => (
                <div key={field} className="space-y-2">
                  <Label>{field === 'minVersion' ? 'Minimum' : 'Maximum'} TLS Version</Label>
                  <Select
                    value={tls[field] || 'default'}
                    onValueChange={(value) =>
                      updateTls({ [field]: value === 'default' ? undefined : value })
                    }
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Default" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="default">Default</SelectItem>
                      <SelectItem value="TLSv1">TLS 1.0</SelectItem>
                      <SelectItem value="TLSv1.1">TLS 1.1</SelectItem>
                      <SelectItem value="TLSv1.2">TLS 1.2</SelectItem>
                      <SelectItem value="TLSv1.3">TLS 1.3</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              ))}

              <div className="space-y-2">
                <Label htmlFor="tls-secure-protocol">Secure Protocol</Label>
                <Input
                  id="tls-secure-protocol"
                  placeholder="TLSv1_3_method"
                  value={tls.secureProtocol || ''}
                  onChange={(e) => updateTls({ secureProtocol: e.target.value })}
                />
                <p className="text-sm text-muted-foreground">
                  SSL method to use (e.g., 'TLSv1_2_method', 'TLSv1_3_method')
                </p>
              </div>
            </div>
          </SetupSection>
        </div>
      )}
    </>
  );
};

export default TlsHttpsConfigTab;
