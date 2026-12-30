import { useEffect, useRef, useState } from 'react';

import { Button } from '@app/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@app/components/ui/sheet';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@app/components/ui/tabs';
import { HIDDEN_METADATA_KEYS } from '@app/constants';
import { cn } from '@app/lib/utils';
import { getRedteamHistoryMessages } from '@app/utils/redteamHistory';
import { CodexSecurityResultSchema } from '@promptfoo/contracts/codexSecurity';
import { Check, Copy, X } from 'lucide-react';
import ChatMessages, { type Message } from './ChatMessages';
import Citations, { type Citation } from './Citations';
import { CodexSecurityQualityStatus } from './CodexSecurityQualityStatus';
import { CodexSecurityResultSummary } from './CodexSecurityResultSummary';
import { DebuggingPanel } from './DebuggingPanel';
import { EvaluationPanel } from './EvaluationPanel';
import { type ExpandedMetadataState, MetadataPanel } from './MetadataPanel';
import { PromptEditor } from './PromptEditor';
import type { GradingResult, Vars } from '@promptfoo/types';

import type { Trace } from '../../../components/traces/TraceView';
import type { CloudConfigData } from '../../../hooks/useCloudConfig';
import type { ResultsFilterOperator, ResultsFilterType } from './store';

const subtitleTypographyClassName = 'mb-2 font-medium text-base';

interface CodeDisplayProps {
  content: string;
  title?: string;
  onCopy: (text: string) => void;
  copiedText?: string;
}

function CodeDisplay({ content, title, onCopy, copiedText }: CodeDisplayProps) {
  // Ensure content is a string - handles cases where providers return objects
  const safeContent = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
  const copied = copiedText === safeContent;

  // Improved code detection logic
  const isCode =
    /^[\s]*[{[]/.test(safeContent) || // JSON-like (starts with { or [)
    /^#\s/.test(safeContent) || // Markdown headers (starts with # )
    /```/.test(safeContent) || // Code blocks (contains ```)
    /^\s*[\w-]+\s*:/.test(safeContent) || // YAML/config-like (key: value)
    /^\s*<\w+/.test(safeContent) || // XML/HTML-like (starts with <tag)
    safeContent.includes('function ') || // JavaScript functions
    safeContent.includes('class ') || // Class definitions
    safeContent.includes('import ') || // Import statements
    /^\s*def\s+/.test(safeContent) || // Python functions
    /^\s*\w+\s*\(/.test(safeContent); // Function calls

  return (
    <div className="mb-4">
      {title && <h4 className={subtitleTypographyClassName}>{title}</h4>}
      <div className="group/code relative rounded-lg border border-border bg-muted/30 overflow-hidden transition-colors hover:border-primary/50 hover:bg-muted/50">
        <div className="p-4 overflow-x-auto overflow-y-auto max-h-[400px]">
          {isCode ? (
            <pre className="m-0 font-mono text-sm leading-relaxed whitespace-pre-wrap break-words">
              {safeContent}
            </pre>
          ) : (
            <p className="text-sm leading-relaxed whitespace-pre-wrap break-words m-0">
              {safeContent}
            </p>
          )}
        </div>
        <Button
          variant="ghost"
          size="icon"
          onClick={() => onCopy(safeContent)}
          className={cn(
            'absolute right-2 top-2 size-8 bg-background shadow-sm hover:shadow',
            !copied &&
              'opacity-0 group-hover/code:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100',
          )}
          aria-label={title ? `Copy ${title.toLowerCase()}` : 'Copy'}
        >
          {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
        </Button>
      </div>
    </div>
  );
}

/**
 * Parameters for replaying an evaluation with a modified prompt.
 */
export interface ReplayEvaluationParams {
  evaluationId: string;
  testIndex?: number;
  promptIndex?: number;
  prompt: string;
  variables?: Vars;
}

/**
 * Result from replaying an evaluation.
 */
export interface ReplayEvaluationResult {
  output?: string;
  error?: string;
}

/**
 * Filter configuration for table filtering.
 */
export interface FilterConfig {
  type: ResultsFilterType;
  operator: ResultsFilterOperator;
  value: string;
  field?: string;
}

function getSdkReportText(
  rawOutput: unknown,
  output: string | undefined,
  hasSecurityResult: boolean,
): string | undefined {
  if (!hasSecurityResult || rawOutput == null) {
    return undefined;
  }
  const text = typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput);
  return text === output ? undefined : text;
}

function getPromptEditorState(hasSecurityResult: boolean, readOnly: boolean, editMode: boolean) {
  return hasSecurityResult ? { editMode: false, readOnly: true } : { editMode, readOnly };
}

interface EvalOutputPromptDialogProps {
  open: boolean;
  onClose: () => void;
  prompt: string;
  provider?: string;
  output?: string;
  rawOutput?: unknown;
  gradingResults?: GradingResult[];
  metadata?: Record<string, unknown>;
  /**
   * The actual prompt sent by the provider (if different from the rendered prompt).
   * Takes priority over metadata.redteamFinalPrompt for display purposes.
   */
  providerPrompt?: string;
  evaluationId?: string;
  testCaseId?: string;
  testIndex?: number;
  promptIndex?: number;
  variables?: Vars;
  onAddFilter?: (filter: FilterConfig) => void;
  onResetFilters?: () => void;
  onReplay?: (params: ReplayEvaluationParams) => Promise<ReplayEvaluationResult>;
  fetchTraces?: (evaluationId: string, signal: AbortSignal) => Promise<Trace[]>;
  cloudConfig?: CloudConfigData | null;
  readOnly?: boolean;
}

export default function EvalOutputPromptDialog({
  open,
  onClose,
  prompt,
  provider,
  output,
  rawOutput,
  gradingResults,
  metadata,
  providerPrompt,
  evaluationId,
  testCaseId,
  testIndex,
  promptIndex,
  variables,
  onAddFilter,
  onResetFilters,
  onReplay,
  fetchTraces,
  cloudConfig,
  readOnly = false,
}: EvalOutputPromptDialogProps) {
  const securityResult = CodexSecurityResultSchema.safeParse(metadata?.codexSecurity);
  const sdkReport = getSdkReportText(rawOutput, output, securityResult.success);
  const [activeTab, setActiveTab] = useState('prompt-output');
  const [copiedFields, setCopiedFields] = useState<Record<string, string | undefined>>({});
  const copyTimers = useRef<Map<string, ReturnType<typeof setTimeout>> | null>(null);
  const [expandedMetadata, setExpandedMetadata] = useState<ExpandedMetadataState>({});
  const [editMode, setEditMode] = useState(false);
  const [editedPrompt, setEditedPrompt] = useState(prompt);
  const [replayLoading, setReplayLoading] = useState(false);
  const [replayOutput, setReplayOutput] = useState<string | null>(null);
  const [replayError, setReplayError] = useState<string | null>(null);
  const [traces, setTraces] = useState<Trace[]>([]);
  const promptEditorState = getPromptEditorState(securityResult.success, readOnly, editMode);

  useEffect(() => {
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    copyTimers.current = timers;
    setCopiedFields({});
    setEditMode(false);
    setEditedPrompt(prompt);
    setReplayOutput(null);
    setReplayError(null);
    setActiveTab('prompt-output'); // Reset to first tab when dialog opens
    return () => {
      timers.forEach(clearTimeout);
      copyTimers.current = null;
    };
  }, [prompt]);

  // Fetch traces once when evaluationId changes
  useEffect(() => {
    let isActive = true;
    const controller = new AbortController();

    const loadTraces = async () => {
      if (!evaluationId || !fetchTraces) {
        setTraces([]);
        return;
      }

      try {
        const fetchedTraces = await fetchTraces(evaluationId, controller.signal);
        if (isActive) {
          setTraces(fetchedTraces || []);
        }
      } catch (error) {
        if (isActive && (error as Error).name !== 'AbortError') {
          setTraces([]);
        }
      }
    };

    loadTraces();

    return () => {
      isActive = false;
      controller.abort();
    };
  }, [evaluationId, fetchTraces]);

  const copyFieldToClipboard = async (key: string, text: string) => {
    const timers = copyTimers.current;
    try {
      await navigator.clipboard.writeText(text);
    } catch (error) {
      console.error('Failed to copy to clipboard:', error);
      return;
    }
    // A write can finish after unmount or after a different prompt replaces this one.
    if (!timers || timers !== copyTimers.current) {
      return;
    }
    setCopiedFields((prev) => ({ ...prev, [key]: text }));
    // Keep the submitted prompt's confirmation until the prompt changes.
    if (key === 'prompt') {
      return;
    }

    clearTimeout(timers.get(key));
    const timer = setTimeout(() => {
      timers.delete(key);
      setCopiedFields((prev) => ({ ...prev, [key]: undefined }));
    }, 2000);
    timers.set(key, timer);
  };

  const renderOutput = (content: string, title?: string) => {
    const key = title ?? 'prompt';
    return (
      <CodeDisplay
        title={title}
        content={content}
        copiedText={copiedFields[key]}
        onCopy={(text) => copyFieldToClipboard(key, text)}
      />
    );
  };

  const handleReplay = async () => {
    if (!evaluationId || !provider) {
      setReplayError('Missing evaluation ID or provider');
      return;
    }

    if (!onReplay || securityResult.success) {
      setReplayError('Replay functionality is not available');
      return;
    }

    setReplayLoading(true);
    setReplayError(null);
    setReplayOutput(null);

    try {
      const result = await onReplay({
        evaluationId,
        testIndex,
        promptIndex,
        prompt: editedPrompt,
        variables,
      });

      if (result.error) {
        setReplayError(result.error);
      } else if (result.output) {
        setReplayOutput(result.output);
      } else {
        setReplayOutput('(No output returned)');
      }
    } catch (error) {
      setReplayError(error instanceof Error ? error.message : 'An error occurred');
    } finally {
      setReplayLoading(false);
    }
  };

  const handleMetadataClick = (key: string) => {
    const now = Date.now();
    const lastClick = expandedMetadata[key]?.lastClickTime || 0;
    const isDoubleClick = now - lastClick < 300; // 300ms threshold

    setExpandedMetadata((prev: ExpandedMetadataState) => ({
      ...prev,
      [key]: {
        expanded: !isDoubleClick,
        lastClickTime: now,
      },
    }));
  };

  const handleApplyFilter = (
    field: string,
    value: string,
    operator: 'equals' | 'contains' = 'equals',
  ) => {
    onResetFilters?.();
    onAddFilter?.({
      type: 'metadata',
      operator,
      value: typeof value === 'string' ? value : JSON.stringify(value),
      field,
    });
    onClose();
  };

  const handleCancel = () => {
    setEditedPrompt(prompt);
    setReplayOutput(null);
    setReplayError(null);
  };

  let parsedMessages: Message[] = [];
  try {
    const messagesValue = metadata?.messages;
    parsedMessages = JSON.parse(typeof messagesValue === 'string' ? messagesValue : '[]');
  } catch {}

  const citationsData = metadata?.citations as Citation | Citation[] | undefined;

  const actualPrompt =
    providerPrompt ||
    (typeof metadata?.redteamFinalPrompt === 'string' ? metadata.redteamFinalPrompt : undefined);
  const hasOutputContent = Boolean(
    actualPrompt || output || replayOutput || citationsData || sdkReport,
  );

  const redteamHistoryMessages = getRedteamHistoryMessages(metadata);

  const hasEvaluationData = gradingResults && gradingResults.length > 0;
  const hasMessagesData = parsedMessages.length > 0 || redteamHistoryMessages.length > 0;
  const hasMetadata =
    metadata && Object.keys(metadata).some((key) => !HIDDEN_METADATA_KEYS.includes(key));
  const hasTracesData = traces.length > 0;

  const tabs = [
    {
      value: 'prompt-output',
      label: hasOutputContent ? 'Prompt & Output' : 'Prompt',
      visible: true,
    },
    { value: 'evaluation', label: 'Evaluation', visible: hasEvaluationData },
    { value: 'messages', label: 'Messages', visible: hasMessagesData },
    { value: 'metadata', label: 'Metadata', visible: hasMetadata },
    { value: 'traces', label: 'Traces', visible: hasTracesData },
  ].filter((tab) => tab.visible);
  const currentTab = tabs.some((tab) => tab.value === activeTab) ? activeTab : 'prompt-output';

  return (
    <Sheet open={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <SheetContent
        side="right"
        className="w-full sm:w-[85vw] sm:max-w-none p-0 gap-0 flex flex-col"
        hideCloseButton
      >
        {/* Header with title and close button */}
        <SheetHeader className="flex flex-row items-center justify-between p-4 border-b border-border space-y-0">
          <SheetTitle>Details{provider && `: ${provider}`}</SheetTitle>
          <SheetDescription className="sr-only">
            View prompt, output, evaluation results, and metadata details
          </SheetDescription>
          <Button
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label="close"
            className="size-8 ml-2"
          >
            <X className="size-4" />
          </Button>
        </SheetHeader>

        {/* Main content area with tabs */}
        <Tabs
          value={currentTab}
          onValueChange={setActiveTab}
          className="flex flex-col flex-1 overflow-hidden"
        >
          <TabsList className="w-full justify-start rounded-none border-b border-border bg-transparent px-4 h-auto py-0">
            {tabs.map(({ value, label }) => (
              <TabsTrigger
                key={value}
                value={value}
                className="-mb-px rounded-none border-b-2 border-transparent data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:shadow-none py-3"
              >
                {label}
              </TabsTrigger>
            ))}
          </TabsList>

          {/* Tab Panels Container */}
          <div className="flex-1 overflow-auto p-4">
            {/* Prompt & Output Panel */}
            <TabsContent value="prompt-output" className="mt-0">
              <PromptEditor
                {...promptEditorState}
                prompt={prompt}
                editedPrompt={editedPrompt}
                replayLoading={replayLoading}
                replayError={replayError}
                onEditModeChange={setEditMode}
                onPromptChange={setEditedPrompt}
                onReplay={handleReplay}
                onCancel={handleCancel}
                subtitleTypographyClassName={subtitleTypographyClassName}
              >
                {renderOutput(prompt)}
              </PromptEditor>
              {securityResult.success && (
                <div className="mb-4">
                  <p className="mb-3 text-sm text-muted-foreground">
                    Rerun Codex Security from the evaluation configuration. Single-prompt replay
                    cannot preserve its scan, validation, or saved-report settings.
                  </p>
                  <CodexSecurityQualityStatus gradingResults={gradingResults} />
                  <CodexSecurityResultSummary result={securityResult.data} />
                </div>
              )}
              {actualPrompt &&
                renderOutput(
                  actualPrompt,
                  providerPrompt ? 'Actual Prompt Sent' : 'Modified User Input (Red Team)',
                )}
              {replayOutput && renderOutput(replayOutput, 'Replay Output')}
              {output && renderOutput(output, 'Original Output')}
              {citationsData && <Citations citations={citationsData} />}
              {sdkReport !== undefined && renderOutput(sdkReport, 'SDK report')}
            </TabsContent>

            {/* Evaluation Panel */}
            {hasEvaluationData && (
              <TabsContent value="evaluation" className="mt-0">
                <EvaluationPanel gradingResults={gradingResults} />
              </TabsContent>
            )}

            {/* Messages Panel */}
            {hasMessagesData && (
              <TabsContent value="messages" className="mt-0">
                {parsedMessages.length > 0 && (
                  <ChatMessages
                    messages={parsedMessages}
                    displayTurnCount={parsedMessages.length > 2}
                    maxTurns={Math.ceil(parsedMessages.length / 2)}
                  />
                )}
                {redteamHistoryMessages.length > 0 && (
                  <div className={parsedMessages.length > 0 ? 'mt-6' : ''}>
                    <ChatMessages
                      messages={redteamHistoryMessages}
                      displayTurnCount={redteamHistoryMessages.length > 2}
                      maxTurns={Math.ceil(redteamHistoryMessages.length / 2)}
                    />
                  </div>
                )}
              </TabsContent>
            )}

            {/* Metadata Panel */}
            {hasMetadata && (
              <TabsContent value="metadata" className="mt-0">
                <MetadataPanel
                  isCopied={(key, text) => copiedFields[`metadata:${key}`] === text}
                  onCopy={(key, text) => copyFieldToClipboard(`metadata:${key}`, text)}
                  metadata={metadata}
                  expandedMetadata={expandedMetadata}
                  onMetadataClick={handleMetadataClick}
                  onApplyFilter={handleApplyFilter}
                  cloudConfig={cloudConfig}
                />
              </TabsContent>
            )}

            {/* Traces Panel */}
            {hasTracesData && (
              <TabsContent value="traces" className="mt-0">
                <DebuggingPanel
                  evaluationId={evaluationId}
                  testCaseId={testCaseId}
                  testIndex={testIndex}
                  promptIndex={promptIndex}
                  traces={traces}
                />
              </TabsContent>
            )}
          </div>
        </Tabs>
      </SheetContent>
    </Sheet>
  );
}
