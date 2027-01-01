import React from 'react';

import { Button } from '@app/components/ui/button';
import Editor from '@app/components/ui/code-editor';
import { highlightJS } from '@app/lib/codeHighlight';
import dedent from 'dedent';
import { Play } from 'lucide-react';
import TransformTestDialog from '../TransformTestDialog';

import type { HttpProviderOptions } from '../../../types';

interface RequestTransformTabProps {
  selectedTarget: HttpProviderOptions;
  updateCustomTarget: (field: string, value: unknown) => void;
  defaultRequestTransform?: string;
  isTargetConfigInvalid?: () => boolean;
}

const RequestTransformTab: React.FC<RequestTransformTabProps> = ({
  selectedTarget,
  updateCustomTarget,
  defaultRequestTransform,
  isTargetConfigInvalid,
}) => {
  const [testOpen, setTestOpen] = React.useState(false);
  const requestTransform =
    (selectedTarget.config?.transformRequest as string | undefined) ??
    defaultRequestTransform ??
    '';

  return (
    <>
      <p className="mb-4">
        Transform the prompt into a specific structure required by your API before sending. See{' '}
        <a
          href="https://www.promptfoo.dev/docs/providers/http/#request-transform"
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary hover:underline"
        >
          docs
        </a>{' '}
        for more information.
      </p>
      <div className="relative">
        <div className="rounded-md border border-border bg-white dark:bg-zinc-900">
          <Editor
            value={requestTransform}
            onValueChange={(code) => updateCustomTarget('transformRequest', code)}
            highlight={highlightJS}
            padding={10}
            placeholder={dedent`Optional: A JavaScript expression to transform the prompt before calling the API.

                      Example: { messages: [{ role: 'user', content: prompt }] }

                      Leave empty to send the prompt as-is.
                    `}
            style={{
              fontFamily: '"Fira code", "Fira Mono", monospace',
              fontSize: 14,
              minHeight: '100px',
            }}
          />
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => setTestOpen(true)}
          disabled={isTargetConfigInvalid?.()}
          className="absolute right-2 top-2 z-10"
        >
          <Play className="mr-1 size-4" />
          Test
        </Button>
      </div>

      <TransformTestDialog
        open={testOpen}
        onClose={() => setTestOpen(false)}
        kind="request"
        currentTransform={requestTransform}
        onApply={(code) => updateCustomTarget('transformRequest', code)}
        isTargetConfigInvalid={isTargetConfigInvalid}
      />
    </>
  );
};

export default RequestTransformTab;
