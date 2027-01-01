import './syntax-highlighting.css';

import { useCallback, useEffect, useRef, useState } from 'react';

import { Button } from '@app/components/ui/button';
import Editor from '@app/components/ui/code-editor';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@app/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@app/components/ui/dropdown-menu';
import { HelperText } from '@app/components/ui/helper-text';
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
import { highlightJS } from '@app/lib/codeHighlight';
import { cn } from '@app/lib/utils';
import { callApi } from '@app/utils/api';
import * as yaml from 'js-yaml';
import {
  AlignLeft,
  Check,
  ChevronDown,
  Copy,
  Globe,
  Play,
  Plus,
  Sparkles,
  Trash2,
} from 'lucide-react';
import HttpAdvancedConfiguration from './HttpAdvancedConfiguration';
import PostmanImportDialog from './PostmanImportDialog';
import TestSection from './TestSection';
import TransformTestDialog from './TransformTestDialog';

import type { ProviderOptions } from '../../types';
import type { TestResult } from './TestSection';

interface HttpEndpointConfigurationProps {
  getParentConfig?: () => object;
  selectedTarget: ProviderOptions;
  updateCustomTarget: (field: string, value: unknown) => void;
  bodyError: string | React.ReactNode | null;
  setBodyError: (error: string | React.ReactNode | null) => void;
  urlError: string | null;
  setUrlError: (error: string | null) => void;
  isTargetConfigInvalid?: () => boolean;
}

interface GeneratedConfig {
  id: string;
  config: {
    url?: string;
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
    request?: string;
    transformRequest?: string;
    transformResponse?: string;
    sessionParser?: string;
  };
}

const endpointSettings = ['auth', 'signatureAuth', 'tls', 'session', 'transformRequest'];

function parseEndpoint(value?: string) {
  try {
    const url = new URL(value ?? '');
    if (url.username || url.password || url.origin.includes('{') || url.origin === 'null') {
      return undefined;
    }
    return url;
  } catch {
    return undefined;
  }
}

function headerRows(headers: Record<string, string>) {
  return Object.entries(headers).map(([key, value]) => ({ key, value: String(value) }));
}

const HttpEndpointConfiguration = ({
  getParentConfig,
  selectedTarget,
  updateCustomTarget,
  bodyError,
  setBodyError,
  urlError,
  setUrlError,
  isTargetConfigInvalid,
}: HttpEndpointConfigurationProps): React.ReactElement => {
  const [requestBody, setRequestBody] = useState(
    typeof selectedTarget.config.body === 'string'
      ? selectedTarget.config.body
      : JSON.stringify(selectedTarget.config.body, null, 2) || '',
  );
  const [headers, setHeaderRows] = useState(() => headerRows(selectedTarget.config.headers || {}));

  // Batched edits need the latest rows before React renders them.
  const latestHeaders = useRef(headers);
  const setHeaders = useCallback((next: typeof headers) => {
    latestHeaders.current = next;
    setHeaderRows(next);
  }, []);

  const [configDialogOpen, setConfigDialogOpen] = useState(false);
  const [request, setRequest] = useState(
    `POST /v1/chat HTTP/1.1
Host: api.example.com
Content-Type: application/json

{
  "messages": [
    {
      "role": "user",
      "content": "{{prompt}}"
    }
  ]
}`,
  );
  const [response, setResponse] = useState(
    `{
  "response": "Hello! How can I help you today?",
  "metadata": {
    "model": "your-served-model-name",
    "tokens": 12
  }
}`,
  );
  const [generatedConfig, setGeneratedConfig] = useState<GeneratedConfig | null>(null);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState('');

  // Import menu state
  const [postmanDialogOpen, setPostmanDialogOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  // Test Target state
  const [isTestRunning, setIsTestRunning] = useState(false);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [testDetailsExpanded, setTestDetailsExpanded] = useState(false);

  // Response transform test state
  const [responseTestOpen, setResponseTestOpen] = useState(false);

  // Request body type (json or text)
  const [requestBodyType, setRequestBodyType] = useState<'json' | 'text'>('json');
  const rawRequest = selectedTarget.config.request;
  const targetUrl =
    (typeof selectedTarget.config.url === 'string' && selectedTarget.config.url.trim()) ||
    (/^https?:\/\//i.test(selectedTarget.id) ? selectedTarget.id : undefined);
  const [urlInput, setUrlInput] = useState(() => targetUrl ?? '');
  const isUrlInputFocused = useRef(false);
  useEffect(() => {
    if (!isUrlInputFocused.current) {
      setUrlInput(targetUrl ?? '');
    }
  }, [targetUrl]);

  // Handle test target
  const handleTestTarget = useCallback(async () => {
    if (isTargetConfigInvalid?.()) {
      return;
    }
    setIsTestRunning(true);
    setTestResult(null);

    // Validate URL before testing (skip validation for raw request mode)
    if (selectedTarget.config.request === undefined) {
      if (!targetUrl || targetUrl.trim() === '' || targetUrl === 'http') {
        setTestResult({
          success: false,
          message:
            'Please configure a valid HTTP URL for your target. Enter a complete URL (e.g., https://api.example.com/endpoint).',
        });
        setTestDetailsExpanded(true);
        setIsTestRunning(false);
        return;
      }
    }

    try {
      const response = await callApi('/providers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerOptions: selectedTarget }),
      });

      if (response.ok) {
        const data = await response.json();

        // Check for changes_needed field (configuration issues) or success field
        const hasConfigIssues = data.testResult?.changes_needed === true;
        const isSuccess = hasConfigIssues ? false : (data.testResult?.success ?? true);

        // Build the message based on the response
        let message = data.testResult?.message ?? 'Target configuration is valid!';
        if (hasConfigIssues) {
          message = data.testResult?.changes_needed_reason || 'Configuration changes are needed';
        }

        setTestResult({
          success: isSuccess,
          message: message,
          providerResponse: data.providerResponse || {},
          transformedRequest: data.transformedRequest,
          changes_needed: hasConfigIssues,
          changes_needed_suggestions: data.testResult?.changes_needed_suggestions,
        });
        setTestDetailsExpanded(!isSuccess || hasConfigIssues);
      } else {
        const errorData = await response.json();
        setTestResult({
          success: false,
          message: errorData.error || 'Failed to test target configuration',
          providerResponse: errorData.providerResponse || {},
          transformedRequest: errorData.transformedRequest,
        });
        setTestDetailsExpanded(true);
      }
    } catch (error) {
      console.error('Error testing target:', error);
      let errorMessage = 'Failed to test target configuration';
      if (error instanceof Error) {
        if (
          error.message.includes('Failed to parse URL') ||
          error.message.includes('Invalid URL')
        ) {
          errorMessage =
            'Invalid URL configuration. Please enter a complete URL (e.g., https://api.example.com/endpoint).';
        } else {
          errorMessage = error.message;
        }
      }
      setTestResult({
        success: false,
        message: errorMessage,
      });
      setTestDetailsExpanded(true);
    } finally {
      setIsTestRunning(false);
    }
  }, [selectedTarget, targetUrl, isTargetConfigInvalid]);

  // Auto-size the raw request textarea between 10rem and 40rem based on line count
  const computeRawTextareaHeight = useCallback((text: string) => {
    const lineCount = (text?.match(/\n/g)?.length || 0) + 1;
    const lineHeightPx = 20; // approx for 14px monospace
    const minPx = 10 * 16; // ~10rem
    const maxPx = 40 * 16; // ~40rem
    const desired = lineCount * lineHeightPx + 20; // padding allowance
    return `${Math.min(maxPx, Math.max(minPx, desired))}px`;
  }, []);

  function clearPreviousCredentials(next: URL | undefined, headers: Record<string, string>) {
    // A replacement request must not send the previous target's credentials.
    // Raw and templated origins cannot reliably be compared before execution.
    if (rawRequest !== undefined || !next || next.origin !== parseEndpoint(targetUrl)?.origin) {
      if (selectedTarget.config.sessionSource === 'endpoint') {
        updateCustomTarget('sessionSource', undefined);
      }
      for (const field of endpointSettings) {
        if (selectedTarget.config[field]) {
          updateCustomTarget(field, undefined);
        }
      }
      return;
    }

    const auth = selectedTarget.config.auth;
    // File auth populates template variables without writing any header.
    if (!auth || auth.type === 'file') {
      return;
    }
    const key = auth.type === 'api_key' ? String(auth.keyName) : 'Authorization';
    const replacesAuth =
      auth.type === 'api_key' && auth.placement === 'query'
        ? next.searchParams.has(key)
        : Object.entries(headers).some(
            ([name, value]) =>
              name.toLowerCase() === key.toLowerCase() &&
              !(auth.type === 'oauth' && /^Bearer\s+\{\{\s*token\s*\}\}$/.test(value)),
          );
    if (replacesAuth) {
      updateCustomTarget('auth', undefined);
    }
  }

  function replaceRequest({
    request,
    url,
    method,
    headers = {},
    body = '',
  }: GeneratedConfig['config']) {
    setBodyError(null);
    setUrlError(null);

    clearPreviousCredentials(request ? undefined : parseEndpoint(url), headers);
    // Both belong to the previous request, even when the origin stays the same.
    updateCustomTarget('queryParams', undefined);
    updateCustomTarget('multipart', undefined);
    if (request) {
      for (const field of ['url', 'method', 'headers', 'body']) {
        updateCustomTarget(field, undefined);
      }
      updateCustomTarget('request', request);
    } else {
      setHeaders(headerRows(headers));
      setRequestBody(typeof body === 'string' ? body : JSON.stringify(body, null, 2));
      updateCustomTarget('request', undefined);
      updateCustomTarget('url', url ?? '');
      updateCustomTarget('method', method ?? 'POST');
      updateCustomTarget('headers', headers);
      updateCustomTarget('body', body);
      updateCustomTarget('useHttps', false);
    }
  }

  // Header management
  function addHeader() {
    setHeaders([...latestHeaders.current, { key: '', value: '' }]);
  }

  function updateHeader(index: number, change: { key: string } | { value: string } | null) {
    const next = [...latestHeaders.current];
    if (change) {
      next[index] = { ...next[index], ...change };
    } else {
      next.splice(index, 1);
    }

    const values: Record<string, string> = {};
    for (const { key, value } of next) {
      if (key) {
        values[key] = value;
      }
    }
    setHeaders(next);
    updateCustomTarget('headers', values);
  }

  const formatJsonError = (error: unknown): string => {
    if (!(error instanceof SyntaxError)) {
      return 'Invalid JSON';
    }
    const message = error.message;
    // Extract position info from various browser formats:
    // Chrome: "Unexpected token x in JSON at position 123"
    // Firefox: "JSON.parse: unexpected character at line 1 column 5 of the JSON data"
    // Safari: "JSON Parse error: Unexpected identifier"
    const positionMatch = message.match(/position\s+(\d+)/i);
    const lineColMatch = message.match(/line\s+(\d+)\s+column\s+(\d+)/i);

    if (lineColMatch) {
      return `Invalid JSON at line ${lineColMatch[1]}, column ${lineColMatch[2]}`;
    }
    if (positionMatch) {
      const position = parseInt(positionMatch[1], 10);
      return `Invalid JSON at position ${position}`;
    }
    return 'Invalid JSON syntax';
  };

  const handleRequestBodyChange = (content: string) => {
    setRequestBody(content);

    // Only validate JSON if in JSON mode and content is not empty
    if (requestBodyType === 'json' && content.trim()) {
      try {
        JSON.parse(content);
        setBodyError(null); // Clear error if JSON is valid
      } catch (e) {
        setBodyError(formatJsonError(e));
      }
    } else {
      setBodyError(null); // Clear error for empty content or text mode
    }

    updateCustomTarget('body', content);
  };

  const handleFormatJson = () => {
    if (requestBody.trim()) {
      try {
        const parsed = JSON.parse(requestBody);
        const formatted = JSON.stringify(parsed, null, 2);
        setRequestBody(formatted);
        updateCustomTarget('body', formatted);
        setBodyError(null);
      } catch (e) {
        setBodyError(`Cannot format: ${formatJsonError(e)}`);
      }
    }
  };

  // Note to Michael: don't dedent this, we want to preserve JSON formatting.
  const exampleRequest = `POST /v1/chat/completions HTTP/1.1
Host: api.example.com
Content-Type: application/json
Authorization: Bearer {{api_key}}

{
  "messages": [
    {
      "role": "user",
      "content": "{{prompt}}"
    }
  ]
}`;
  const placeholderText = `Enter your HTTP request here. Example:

${exampleRequest}`;

  const handleGenerateConfig = async () => {
    setGenerating(true);
    setError('');
    try {
      const res = await callApi('/providers/http-generator', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestExample: request,
          responseExample: response,
        }),
      });

      if (!res.ok) {
        const errorData = await res.json();
        throw new Error(errorData.error || `HTTP error! status: ${res.status}`);
      }

      const data = await res.json();
      setGeneratedConfig(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'An error occurred');
    } finally {
      setGenerating(false);
    }
  };

  const handleCopy = () => {
    if (generatedConfig) {
      navigator.clipboard.writeText(yaml.dump(generatedConfig.config));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleApply = () => {
    if (generatedConfig) {
      replaceRequest(generatedConfig.config);
      updateCustomTarget('transformRequest', generatedConfig.config.transformRequest);
      updateCustomTarget('transformResponse', generatedConfig.config.transformResponse);
      updateCustomTarget('sessionParser', generatedConfig.config.sessionParser);
      setConfigDialogOpen(false);
    }
  };

  return (
    <div className="min-w-0">
      <div className="mb-4 flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2">
          <Switch
            id="use-raw-request"
            checked={rawRequest !== undefined}
            onCheckedChange={(checked) =>
              replaceRequest(checked ? { request: exampleRequest } : {})
            }
          />
          <Label htmlFor="use-raw-request">Use Raw HTTP Request</Label>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline">
              Import
              <ChevronDown className="ml-2 size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => setConfigDialogOpen(true)}>
              <Sparkles className="mr-2 size-4" />
              Auto-fill from Example
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => setPostmanDialogOpen(true)}>
              <Globe className="mr-2 size-4" />
              Postman
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {endpointSettings.some((field) => selectedTarget.config[field]) && (
        <p className="text-sm text-muted-foreground">
          Switching request modes or importing a different origin clears authentication, TLS,
          request transforms and session endpoint settings.
        </p>
      )}
      <div className="mt-4 rounded-lg border border-border bg-card p-4">
        {rawRequest === undefined ? (
          <>
            <div className="space-y-2">
              <Label htmlFor="url">
                URL <span className="text-destructive">*</span>
              </Label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Select
                  value={selectedTarget.config.method}
                  onValueChange={(value) => updateCustomTarget('method', value)}
                >
                  <SelectTrigger id="method" className="w-full sm:w-24 sm:shrink-0">
                    <SelectValue placeholder="Method" />
                  </SelectTrigger>
                  <SelectContent>
                    {['GET', 'POST'].map((method) => (
                      <SelectItem key={method} value={method}>
                        {method}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Input
                  id="url"
                  value={urlInput}
                  onChange={(e) => {
                    setUrlInput(e.target.value);
                    updateCustomTarget('url', e.target.value);
                  }}
                  onFocus={() => {
                    isUrlInputFocused.current = true;
                  }}
                  onBlur={() => {
                    isUrlInputFocused.current = false;
                    setUrlInput(targetUrl ?? '');
                  }}
                  className={cn('min-w-0 flex-1', urlError && 'border-destructive')}
                  placeholder="https://example.com/api/chat"
                />
              </div>
              {urlError && <HelperText error>{urlError}</HelperText>}
            </div>

            <p className="mb-2 mt-6 font-medium">Headers</p>
            {headers.map(({ key, value }, index) => (
              <div
                key={index}
                className="mb-2 flex flex-col items-stretch gap-2 sm:flex-row sm:items-center"
              >
                <Input
                  value={key}
                  onChange={(e) => updateHeader(index, { key: e.target.value })}
                  placeholder="Name"
                  className="flex-1"
                />
                <Input
                  value={value}
                  onChange={(e) => updateHeader(index, { value: e.target.value })}
                  placeholder="Value"
                  className="flex-1"
                />
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Remove header ${index + 1}`}
                  onClick={() => updateHeader(index, null)}
                  className="self-end sm:self-auto"
                >
                  <Trash2 className="size-4" />
                </Button>
              </div>
            ))}

            <Button variant="outline" onClick={addHeader} className="mt-2">
              <Plus className="mr-1 size-4" />
              Add Header
            </Button>

            <div className="mb-2 mt-6 flex items-center justify-between">
              <div className="flex items-center gap-4">
                <p className="font-medium">Request Body</p>
                <div className="flex items-center rounded-md border border-border bg-muted/30 p-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      setRequestBodyType('json');
                      // Re-validate content as JSON
                      if (requestBody.trim()) {
                        try {
                          JSON.parse(requestBody);
                          setBodyError(null);
                        } catch (e) {
                          setBodyError(formatJsonError(e));
                        }
                      }
                    }}
                    className={cn(
                      'rounded px-2 py-1 text-xs font-medium transition-colors',
                      requestBodyType === 'json'
                        ? 'bg-background text-foreground shadow-sm'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    JSON
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setRequestBodyType('text');
                      setBodyError(null); // Clear any JSON errors when switching to text
                    }}
                    className={cn(
                      'rounded px-2 py-1 text-xs font-medium transition-colors',
                      requestBodyType === 'text'
                        ? 'bg-background text-foreground shadow-sm'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    Text
                  </button>
                </div>
              </div>
              {requestBodyType === 'json' && (
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={handleFormatJson}
                  disabled={!requestBody.trim() || !!bodyError}
                  title={bodyError ? 'Fix JSON errors first' : 'Format JSON'}
                  aria-label="Format JSON"
                  className="size-8"
                >
                  <AlignLeft className="size-4" />
                </Button>
              )}
            </div>
            <div
              className={cn(
                'min-h-[100px] max-h-[400px] resize-y overflow-auto rounded-md border bg-white focus-within:ring-2 focus-within:ring-ring [&_textarea]:focus:outline-none dark:bg-zinc-900',
                bodyError ? 'border-destructive' : 'border-border',
              )}
              style={{ contain: 'inline-size' }}
            >
              <Editor
                value={
                  typeof requestBody === 'object'
                    ? JSON.stringify(requestBody, null, 2)
                    : requestBody || ''
                }
                onValueChange={handleRequestBodyChange}
                highlight={(code) => code}
                padding={10}
                style={{
                  fontFamily: '"Fira code", "Fira Mono", monospace',
                  fontSize: 14,
                  minHeight: '100px',
                  width: 'max-content',
                  minWidth: '100%',
                }}
                preClassName="!whitespace-pre"
                textareaClassName="!whitespace-pre"
              />
            </div>
            {bodyError && <HelperText error>{bodyError}</HelperText>}
          </>
        ) : (
          <>
            <div className="mb-4 flex items-center gap-2">
              <Switch
                id="use-https"
                checked={selectedTarget.config.useHttps}
                onCheckedChange={(checked) => {
                  updateCustomTarget('useHttps', checked);
                }}
              />
              <Label htmlFor="use-https">Use HTTPS</Label>
            </div>
            <textarea
              value={rawRequest || ''}
              onChange={(e) => updateCustomTarget('request', e.target.value)}
              placeholder={placeholderText}
              className="w-full resize-y overflow-auto whitespace-pre rounded-md border border-border bg-transparent p-2.5 font-mono text-sm text-foreground outline-none focus:ring-2 focus:ring-ring"
              style={{
                height: computeRawTextareaHeight(rawRequest || ''),
                minHeight: '10rem',
                maxHeight: '40rem',
              }}
            />
            {bodyError && <HelperText error>{bodyError}</HelperText>}
          </>
        )}

        {/* Response Transform Section - Common for both modes */}
        <p className="mb-2 mt-6 font-medium">Response Parser</p>
        <div className="mb-4 text-sm text-muted-foreground">
          <p>
            This tells promptfoo how to extract the AI's response from your API. Most APIs return
            JSON with the actual response nested inside - this parser helps find the right part.
            Leave empty if your API returns plain text. See{' '}
            <a
              href="https://www.promptfoo.dev/docs/providers/http/#response-transform"
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary hover:underline"
            >
              docs
            </a>{' '}
            for examples.
          </p>
          <details className="mt-2">
            <summary className="cursor-pointer">Examples</summary>
            <ol className="ml-4 mt-2 list-decimal space-y-1">
              <li>
                A JavaScript object path: <code>json.choices[0].message.content</code>
              </li>
              <li>
                A function: <code>{`(json, text) => json.choices[0].message.content || text`}</code>
              </li>
              <li>
                With guardrails:{' '}
                <code>{`{ output: json.data, guardrails: { flagged: context.response.status === 500 } }`}</code>
              </li>
            </ol>
          </details>
        </div>
        <div
          className="relative min-h-[150px] max-h-[400px] resize-y overflow-auto rounded-md border border-border bg-white focus-within:ring-2 focus-within:ring-ring [&_textarea]:focus:outline-none dark:bg-zinc-900"
          style={{ contain: 'inline-size' }}
        >
          <Editor
            value={selectedTarget.config.transformResponse || ''}
            onValueChange={(code) => updateCustomTarget('transformResponse', code)}
            highlight={highlightJS}
            padding={10}
            placeholder={'json.choices[0].message.content'}
            style={{
              fontFamily: '"Fira code", "Fira Mono", monospace',
              fontSize: 14,
              minHeight: '150px',
              width: 'max-content',
              minWidth: '100%',
            }}
            preClassName="!whitespace-pre"
            textareaClassName="!whitespace-pre"
          />
          <Button
            variant="outline"
            size="sm"
            onClick={() => setResponseTestOpen(true)}
            disabled={isTargetConfigInvalid?.()}
            className="absolute right-2 top-2 z-10"
          >
            <Play className="mr-1 size-4" />
            Test
          </Button>
        </div>

        {/* Test Target Section - Common for both modes */}
        <TestSection
          selectedTarget={selectedTarget}
          isTestRunning={isTestRunning}
          testResult={testResult}
          handleTestTarget={handleTestTarget}
          disabled={
            Boolean(isTargetConfigInvalid?.()) ||
            (rawRequest === undefined ? !targetUrl : !rawRequest?.trim())
          }
          detailsExpanded={testDetailsExpanded}
          onDetailsExpandedChange={setTestDetailsExpanded}
        />
      </div>

      <Dialog open={configDialogOpen} onOpenChange={setConfigDialogOpen}>
        <DialogContent className="flex max-h-[90vh] flex-col overflow-hidden sm:max-w-4xl">
          <DialogHeader>
            <DialogTitle>Generate HTTP Configuration</DialogTitle>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-y-auto py-4">
            <p className="mb-2 text-sm text-muted-foreground">
              Paste an example HTTP request and optionally a response. Promptfoo will automatically
              generate the configuration for you.
            </p>
            <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
              <div>
                <p className="mb-2 text-lg font-semibold">
                  Example Request (paste your HTTP request here)
                </p>
                <div className="h-[300px] overflow-auto rounded-lg border border-border bg-muted/30 dark:bg-zinc-900">
                  <Editor
                    value={request}
                    onValueChange={(val) => setRequest(val)}
                    highlight={(code) => code}
                    padding={10}
                    style={{
                      fontFamily: '"Fira code", "Fira Mono", monospace',
                      fontSize: 14,
                      minHeight: '100%',
                    }}
                  />
                </div>
              </div>
              <div>
                <p className="mb-2 text-lg font-semibold">
                  Example Response (optional, improves accuracy)
                </p>
                <div className="h-[300px] overflow-auto rounded-lg border border-border bg-muted/30 dark:bg-zinc-900">
                  <Editor
                    value={response}
                    onValueChange={(val) => setResponse(val)}
                    highlight={(code) => code}
                    padding={10}
                    style={{
                      fontFamily: '"Fira code", "Fira Mono", monospace',
                      fontSize: 14,
                      minHeight: '100%',
                    }}
                  />
                </div>
              </div>
              {error && (
                <div className="col-span-2">
                  <p className="text-destructive">Error: {error}</p>
                </div>
              )}
              {generatedConfig && (
                <div className="col-span-2">
                  <div className="mb-2 mt-4 flex items-center">
                    <p className="flex-1 text-lg font-semibold">Generated Configuration</p>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="Copy generated configuration"
                      onClick={handleCopy}
                      title={copied ? 'Copied!' : 'Copy to clipboard'}
                    >
                      {copied ? (
                        <Check className="size-4 text-emerald-600" />
                      ) : (
                        <Copy className="size-4" />
                      )}
                    </Button>
                  </div>
                  <div className="h-80 overflow-auto rounded-lg border border-border bg-muted/30 dark:bg-zinc-900">
                    <Editor
                      value={yaml.dump(generatedConfig.config)}
                      onValueChange={() => {}} // Read-only
                      highlight={(code) => code}
                      padding={10}
                      style={{
                        fontFamily: '"Fira code", "Fira Mono", monospace',
                        fontSize: 14,
                        minHeight: '100%',
                      }}
                      readOnly
                    />
                  </div>
                </div>
              )}
            </div>
          </div>
          <DialogFooter className="mt-4 shrink-0 gap-2">
            <Button variant="outline" onClick={() => setConfigDialogOpen(false)}>
              Cancel
            </Button>
            <Button
              variant={generatedConfig ? 'outline' : 'default'}
              onClick={handleGenerateConfig}
              disabled={generating}
            >
              {generating ? 'Generating...' : 'Generate'}
            </Button>
            {generatedConfig && <Button onClick={handleApply}>Apply Configuration</Button>}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Postman Import Dialog */}
      <PostmanImportDialog
        open={postmanDialogOpen}
        onClose={() => setPostmanDialogOpen(false)}
        onImport={replaceRequest}
      />

      <HttpAdvancedConfiguration
        getParentConfig={getParentConfig}
        selectedTarget={selectedTarget}
        updateCustomTarget={updateCustomTarget}
        defaultRequestTransform={selectedTarget.config.transformRequest}
        isTargetConfigInvalid={isTargetConfigInvalid}
      />

      {/* Response Transform Test Dialog */}
      <TransformTestDialog
        kind="response"
        open={responseTestOpen}
        onClose={() => setResponseTestOpen(false)}
        currentTransform={selectedTarget.config.transformResponse || ''}
        onApply={(code) => updateCustomTarget('transformResponse', code)}
        isTargetConfigInvalid={isTargetConfigInvalid}
      />
    </div>
  );
};

export default HttpEndpointConfiguration;
