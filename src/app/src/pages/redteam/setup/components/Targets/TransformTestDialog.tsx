import React from 'react';

import { Alert, AlertContent, AlertDescription } from '@app/components/ui/alert';
import { Button } from '@app/components/ui/button';
import Editor from '@app/components/ui/code-editor';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@app/components/ui/collapsible';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@app/components/ui/dialog';
import { Label } from '@app/components/ui/label';
import { Tooltip, TooltipContent, TooltipTrigger } from '@app/components/ui/tooltip';
import { highlightJS, highlightJSON } from '@app/lib/codeHighlight';
import { cn } from '@app/lib/utils';
import { callApi } from '@app/utils/api';
import { AlertCircle, AlignLeft, CheckCircle, ChevronDown, Code2, Info, Play } from 'lucide-react';

const transforms = {
  request: {
    title: 'Test Request Transform',
    inputKey: 'prompt',
    inputLabel: 'Test Prompt',
    inputPlaceholder: 'Enter a test prompt...',
    initialInput: 'What is the capital of France?',
    inputRows: 3,
    signature:
      '(prompt: string, vars: Record<string, any>, context: CallApiContextParams) => string | object',
    description: (
      <>
        • <strong>prompt</strong>: string - The test prompt input
        <br />• <strong>vars</strong>: Record&lt;string, any&gt; - Variables available for
        substitution
        <br />• <strong>context</strong>: CallApiContextParams - Additional context (optional)
      </>
    ),
    successMessage: 'Transform executed successfully!',
    outputLabel: 'Transformed Output:',
  },
  response: {
    title: 'Test Response Parser',
    inputKey: 'response',
    inputLabel: 'Test Response (JSON)',
    inputPlaceholder: 'Enter the API response from your endpoint',
    initialInput: '',
    inputRows: 8,
    signature: '(json, text, context) => ProviderResponse | string',
    description: (
      <>
        • <strong>json</strong>: any - Parsed JSON response (or null if not JSON)
        <br />• <strong>text</strong>: string - Raw response text
        <br />• <strong>context</strong>: {'{ response: FetchResult }'} - HTTP response metadata
        (optional)
        <br />
        <br />
        <strong>Returns:</strong> String output or {'{ output, tokenUsage?, error? }'}
      </>
    ),
    successMessage: 'Parser executed successfully!',
    outputLabel: 'Parsed Output:',
  },
};

interface TransformTestDialogProps {
  kind: keyof typeof transforms;
  open: boolean;
  onClose: () => void;
  currentTransform: string;
  onApply: (code: string) => void;
  isTargetConfigInvalid?: () => boolean;
}

type TestResult =
  | { success: true; result: unknown; noTransform: boolean }
  | { success: false; error: string };

const TransformTestDialog: React.FC<TransformTestDialogProps> = ({
  kind,
  open,
  onClose,
  currentTransform,
  onApply,
  isTargetConfigInvalid,
}) => {
  const transform = transforms[kind];
  const [testInput, setTestInput] = React.useState(transform.initialInput);
  const [transformCode, setTransformCode] = React.useState('');
  const [testLoading, setTestLoading] = React.useState(false);
  const [testResult, setTestResult] = React.useState<TestResult | null>(null);
  const [testInputExpanded, setTestInputExpanded] = React.useState(true);
  const [docsExpanded, setDocsExpanded] = React.useState(false);
  const [formatError, setFormatError] = React.useState<string | null>(null);

  const formatJson = () => {
    try {
      const parsed = JSON.parse(testInput);
      const formatted = JSON.stringify(parsed, null, 2);
      setTestInput(formatted);
      setFormatError(null);
    } catch (error) {
      setFormatError(error instanceof Error ? error.message : 'Invalid JSON');
      setTimeout(() => setFormatError(null), 3000);
    }
  };

  const runTest = async (): Promise<TestResult> => {
    if (isTargetConfigInvalid?.()) {
      return { success: false, error: 'Invalid target configuration' };
    }
    const response = await callApi(`/providers/test-${kind}-transform`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transformCode, [transform.inputKey]: testInput }),
    });

    if (!response.ok) {
      const serverError = `Server error: ${response.status} ${response.statusText}`;
      const data = await response.json().catch(() => ({ error: serverError }));
      // Only the request tester treats a JSON null error body as a server error.
      const error = kind === 'request' && data == null ? serverError : data.error;
      return { success: false, error: error || 'Failed to test transform' };
    }

    const data = await response.json();
    if (!data.success) {
      return {
        success: false,
        error: kind === 'request' ? data.error || 'Transform failed' : data.error,
      };
    }
    return {
      success: true,
      result: kind === 'response' ? (data.result?.output ?? data.result) : data.result,
      noTransform: !transformCode?.trim(),
    };
  };

  const handleRun = async () => {
    if (!testInput || !testInput.trim()) {
      setTestResult({
        success: false,
        error: `Please provide a ${transform.inputLabel.toLowerCase()}`,
      });
      return;
    }

    setTestLoading(true);
    try {
      setTestResult(await runTest());
    } catch (error) {
      console.error('Error testing transform:', error);
      setTestResult({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to test transform',
      });
    } finally {
      setTestLoading(false);
    }
  };

  const handleApply = () => {
    onApply(transformCode);
    onClose();
  };

  React.useEffect(() => {
    if (open) {
      setTransformCode(currentTransform);
    }
  }, [open, currentTransform]);

  React.useEffect(() => {
    if (open) {
      setTestResult(null);
    }
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <DialogContent className="flex h-[85vh] max-w-6xl flex-col gap-0 p-0">
        <DialogHeader className="border-b border-border px-6 py-4">
          <DialogTitle className="flex items-center gap-2">
            <Code2 className="size-5 text-primary" />
            {transform.title}
          </DialogTitle>
          <DialogDescription className="sr-only">
            Test and apply transform functions to modify input/output behavior
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-1 flex-col gap-0 overflow-hidden md:flex-row">
          {/* Left side - Input */}
          <div className="flex flex-[0_0_58%] flex-col border-r border-border">
            <div className="flex flex-1 flex-col gap-4 overflow-y-auto p-4">
              {/* Test Input Section */}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <Label className="text-sm font-semibold">{transform.inputLabel}</Label>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        aria-label="Format JSON"
                        className="rounded p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                        onClick={formatJson}
                      >
                        <AlignLeft className="size-4" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>Format JSON</TooltipContent>
                  </Tooltip>
                </div>
                <Collapsible
                  open={testInputExpanded}
                  onOpenChange={setTestInputExpanded}
                  className="rounded-lg border border-border"
                >
                  <div className="flex items-center justify-between rounded-t-lg bg-muted/50 px-3 py-2">
                    <CollapsibleTrigger
                      type="button"
                      className="flex flex-1 items-center justify-between text-left transition-colors hover:text-foreground"
                    >
                      <span className="text-sm text-muted-foreground">Test input</span>
                      <ChevronDown
                        className={cn(
                          'size-4 text-muted-foreground transition-transform',
                          testInputExpanded && 'rotate-180',
                        )}
                      />
                    </CollapsibleTrigger>
                  </div>
                  <CollapsibleContent>
                    {formatError && (
                      <Alert variant="destructive" className="m-3 mb-0">
                        <AlertCircle className="size-4" />
                        <AlertContent>
                          <AlertDescription>{formatError}</AlertDescription>
                        </AlertContent>
                      </Alert>
                    )}
                    <div className="border-t border-border bg-white dark:bg-zinc-950">
                      <Editor
                        value={testInput}
                        onValueChange={setTestInput}
                        highlight={highlightJSON}
                        padding={12}
                        placeholder={transform.inputPlaceholder}
                        className="text-sm"
                        style={{
                          fontFamily: 'ui-monospace, "Fira Code", monospace',
                          fontSize: 13,
                          minHeight: `${transform.inputRows * 24}px`,
                        }}
                      />
                    </div>
                  </CollapsibleContent>
                </Collapsible>
              </div>

              {/* Transform Code Editor Section */}
              <div className="space-y-2">
                <Label className="text-sm font-semibold">Transform Function</Label>

                {/* Documentation Collapsible */}
                <Collapsible
                  open={docsExpanded}
                  onOpenChange={setDocsExpanded}
                  className="rounded-lg border border-border"
                >
                  <CollapsibleTrigger
                    type="button"
                    className="flex w-full items-center justify-between rounded-lg bg-muted/50 px-3 py-2 text-left transition-colors hover:bg-muted data-[state=open]:rounded-b-none"
                  >
                    <span className="text-sm text-muted-foreground">Documentation</span>
                    <ChevronDown
                      className={cn(
                        'size-4 text-muted-foreground transition-transform',
                        docsExpanded && 'rotate-180',
                      )}
                    />
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <div className="space-y-3 border-t border-border p-3">
                      <div>
                        <p className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                          Function Signature
                        </p>
                        <code className="block rounded bg-muted px-2 py-1.5 font-mono text-xs">
                          {transform.signature}
                        </code>
                      </div>
                      <div>
                        <p className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                          Parameters & Return
                        </p>
                        <div className="text-sm leading-relaxed text-muted-foreground">
                          {transform.description}
                        </div>
                      </div>
                    </div>
                  </CollapsibleContent>
                </Collapsible>

                {/* Code Editor */}
                <div className="overflow-hidden rounded-lg border border-border">
                  <div className="flex items-center justify-between border-b border-border bg-muted/50 px-3 py-1.5">
                    <span className="text-xs text-muted-foreground">JavaScript</span>
                  </div>
                  <div className="bg-white dark:bg-zinc-950">
                    <Editor
                      value={transformCode}
                      onValueChange={setTransformCode}
                      highlight={highlightJS}
                      padding={12}
                      placeholder="// Enter your transform function here"
                      style={{
                        fontFamily: 'ui-monospace, "Fira Code", monospace',
                        fontSize: 13,
                        minHeight: '150px',
                      }}
                    />
                  </div>
                </div>
              </div>

              {/* Test Button */}
              <Button onClick={handleRun} disabled={testLoading} size="lg" className="w-full">
                <Play className="mr-2 size-4" />
                Run Test
              </Button>

              {/* Loading */}
              {testLoading && (
                <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
                  <div className="h-full w-1/3 animate-[pulse_1s_ease-in-out_infinite] rounded-full bg-primary" />
                </div>
              )}
            </div>
          </div>

          {/* Right side - Result */}
          <div className="flex flex-1 flex-col bg-muted/30">
            <div className="flex flex-1 flex-col p-4">
              <Label className="mb-2 text-sm font-semibold">Result</Label>
              {testResult ? (
                <div className="flex flex-1 flex-col overflow-auto rounded-lg border border-border bg-card p-4">
                  {testResult.success ? (
                    <div className="flex flex-1 flex-col">
                      {testResult.noTransform ? (
                        <Alert variant="info" className="mb-4">
                          <Info className="size-4" />
                          <AlertContent>
                            <AlertDescription>
                              No transform applied - showing base behavior
                            </AlertDescription>
                          </AlertContent>
                        </Alert>
                      ) : (
                        <Alert variant="success" className="mb-4">
                          <CheckCircle className="size-4" />
                          <AlertContent>
                            <AlertDescription>{transform.successMessage}</AlertDescription>
                          </AlertContent>
                        </Alert>
                      )}
                      {!testResult.noTransform && (
                        <Button onClick={handleApply} className="mb-4">
                          Apply Transform
                        </Button>
                      )}
                      <p className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                        {transform.outputLabel}
                      </p>
                      <div className="flex-1 overflow-auto rounded-lg border border-border bg-white p-3 dark:bg-zinc-950">
                        <Editor
                          value={
                            typeof testResult.result === 'string'
                              ? testResult.result
                              : JSON.stringify(testResult.result, null, 2)
                          }
                          onValueChange={() => {}}
                          highlight={highlightJSON}
                          padding={0}
                          readOnly
                          style={{
                            fontFamily: 'ui-monospace, "Fira Code", monospace',
                            fontSize: 13,
                          }}
                        />
                      </div>
                    </div>
                  ) : (
                    <Alert variant="destructive">
                      <AlertCircle className="size-4" />
                      <AlertContent>
                        <AlertDescription>{testResult.error}</AlertDescription>
                      </AlertContent>
                    </Alert>
                  )}
                </div>
              ) : (
                <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-border bg-card p-4">
                  <div className="text-center">
                    <Play className="mx-auto mb-2 size-8 text-muted-foreground/50" />
                    <p className="text-sm text-muted-foreground">Run the test to see results</p>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};

export default TransformTestDialog;
