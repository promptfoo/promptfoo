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
import { AlertTriangle, Check, File, Info, Key, KeyRound, Lock, Upload } from 'lucide-react';
import { validatePrivateKey } from '../../../utils/crypto';
import { SetupSection } from '../../SetupSection';
import { CertificateUpload } from './CertificateUpload';
import SensitiveTextField from './SensitiveTextField';

import type { HttpProviderOptions } from '../../../types';

interface TlsHttpsConfigTabProps {
  selectedTarget: HttpProviderOptions;
  updateCustomTarget: (field: string, value: unknown) => void;
}

type TlsConfig = NonNullable<NonNullable<HttpProviderOptions['config']>['tls']>;

interface TlsInputProps {
  tls: TlsConfig;
  updateTls: (patch: Partial<TlsConfig>) => void;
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

function InputMethods({
  field,
  mode,
  updateTls,
}: {
  field: keyof typeof PEM_FIELDS | 'pfx' | 'jks';
  mode: string;
  updateTls: TlsInputProps['updateTls'];
}) {
  const methods = [
    { value: 'upload', label: field === 'jks' ? 'Upload JKS' : 'Upload', Icon: Upload },
    { value: 'path', label: 'File Path', Icon: File },
  ];
  if (field === 'pfx') {
    methods.push({ value: 'base64', label: 'Base64', Icon: Lock });
  } else if (field !== 'jks') {
    methods.push({ value: 'inline', label: 'Paste Inline', Icon: PEM_FIELDS[field].InlineIcon });
  }
  return (
    <div className="flex flex-wrap gap-2">
      {methods.map(({ value, label, Icon }) => (
        <Button
          key={value}
          aria-pressed={mode === value}
          variant={mode === value ? 'default' : 'outline'}
          onClick={() => updateTls({ [`${field}InputType`]: value })}
        >
          <Icon className="mr-2 size-4" />
          {label}
        </Button>
      ))}
    </div>
  );
}

function PemInput({ field, tls, updateTls }: TlsInputProps & { field: keyof typeof PEM_FIELDS }) {
  const { showToast } = useToast();
  const { path, inline, choose, replace, loaded } = PEM_FIELDS[field];
  const modeField = `${field}InputType` as const;
  const pathField = `${field}Path` as const;
  const uploadId = `tls-${field}-upload`;
  const mode = tls[modeField] ?? (tls[pathField] && !tls[field] ? 'path' : 'upload');

  const setContent = (content: string) => updateTls({ [field]: content, [pathField]: undefined });

  const onUpload = async (content: string) => {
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

  return (
    <>
      <InputMethods field={field} mode={mode} updateTls={updateTls} />

      {mode === 'upload' && (
        <div className="flex items-center gap-2">
          <CertificateUpload
            accept={field === 'key' ? '.pem,.key' : '.pem,.crt,.cer'}
            id={uploadId}
            onLoad={onUpload}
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

  const mode = tls.jksInputType ?? (tls.jksPath && !tls.jksContent ? 'path' : 'upload');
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
          <InputMethods field="jks" mode={mode} updateTls={updateTls} />

          {mode === 'upload' && (
            <div className="space-y-2">
              <CertificateUpload
                binary
                accept=".jks,.keystore"
                id="tls-jks-upload"
                onLoad={(jksContent, jksFileName) => {
                  updateTls({ jksContent, jksFileName, jksPath: undefined });
                  showToast('JKS file uploaded successfully', 'success');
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

          {mode === 'path' && (
            <div className="space-y-2">
              <Input
                placeholder="/path/to/keystore.jks"
                value={tls.jksPath || ''}
                onChange={(e) =>
                  updateTls({
                    jksPath: e.target.value,
                    jksFileName: undefined,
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
          id="tls-passphrase"
          label="Keystore Password"
          placeholder="Enter keystore password"
          value={tls.passphrase || ''}
          onChange={(passphrase) => updateTls({ passphrase })}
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
      </div>
    </div>
  );
}

function PfxInput({ tls, updateTls }: TlsInputProps) {
  const { showToast } = useToast();

  const mode = tls.pfxInputType ?? (tls.pfxPath && !tls.pfx ? 'path' : 'upload');
  return (
    <div className="space-y-4">
      <h3 className="font-medium">PFX/PKCS#12 Certificate Bundle</h3>

      <div className="rounded-lg border border-border p-4 space-y-4">
        <InputMethods field="pfx" mode={mode} updateTls={updateTls} />

        {mode === 'upload' && (
          <div className="flex items-center gap-2">
            <CertificateUpload
              binary
              accept=".pfx,.p12"
              id="tls-pfx-upload"
              onLoad={(pfx) => {
                updateTls({ pfx, pfxPath: undefined });
                showToast('PFX certificate uploaded successfully', 'success');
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

        {mode === 'path' && (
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

        {mode === 'base64' && (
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
          id="tls-passphrase"
          label="PFX Passphrase"
          placeholder="Enter passphrase for PFX"
          value={tls.passphrase || ''}
          onChange={(passphrase) => updateTls({ passphrase })}
          helperText="Password for the PFX certificate bundle"
        />
      </div>
    </div>
  );
}

function clientCertificateType(tls: TlsConfig) {
  if (tls.certificateType) {
    return tls.certificateType === 'pkcs12' ? 'pfx' : tls.certificateType;
  }
  if (tls.jksPath || tls.jksContent) {
    return 'jks';
  }
  if (tls.pfx || tls.pfxPath) {
    return 'pfx';
  }
  return tls.cert || tls.certPath || tls.key || tls.keyPath ? 'pem' : 'none';
}

const TlsHttpsConfigTab: React.FC<TlsHttpsConfigTabProps> = ({
  selectedTarget,
  updateCustomTarget,
}) => {
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const tls = selectedTarget.config?.tls;
  const enabled = !!tls && tls.enabled !== false;
  const type = tls && clientCertificateType(tls);
  const updateTls = (patch: Partial<TlsConfig>) => updateCustomTarget('tls', { ...tls, ...patch });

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
          checked={enabled}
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

      {enabled && (
        <div className="mt-6 space-y-8">
          <div className="space-y-2">
            <Label htmlFor="tls-certificate-type">Certificate Type</Label>
            <Select
              value={type}
              onValueChange={(certificateType: NonNullable<TlsConfig['certificateType']>) => {
                updateTls({
                  certificateType,
                  cert: undefined,
                  certPath: undefined,
                  key: undefined,
                  keyPath: undefined,
                  pfx: undefined,
                  pfxPath: undefined,
                  passphrase: undefined,
                  jksContent: undefined,
                  jksFileName: undefined,
                  jksPath: undefined,
                  keyAlias: undefined,
                });
              }}
            >
              <SelectTrigger id="tls-certificate-type">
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

          {type === 'pem' && (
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
                  id="tls-passphrase"
                  label="Password"
                  placeholder="Enter password for encrypted private key"
                  value={tls.passphrase || ''}
                  onChange={(passphrase) => updateTls({ passphrase })}
                  helperText="Required only if your private key file is encrypted (e.g., starts with 'BEGIN ENCRYPTED PRIVATE KEY')"
                />
              </div>
            </div>
          )}

          {type === 'jks' && <JksInput tls={tls} updateTls={updateTls} />}

          {type === 'pfx' && <PfxInput tls={tls} updateTls={updateTls} />}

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
