import { useEffect, useState } from 'react';

import { HelperText } from '@app/components/ui/helper-text';
import { Input } from '@app/components/ui/input';
import { Label } from '@app/components/ui/label';
import { cn } from '@app/lib/utils';
import { getExtensionReferenceError } from '@promptfoo/util/fileExtensions';
import { useDebounce } from 'use-debounce';
import { SetupSection } from '../SetupSection';

interface ExtensionEditorProps {
  extensions: string[];
  onExtensionsChange: (extensions: string[]) => void;
  onValidationChange?: (hasErrors: boolean) => void;
}

const FILE_PROTOCOL_PREFIX = 'file://';

export default function ExtensionEditor({
  extensions,
  onExtensionsChange,
  onValidationChange,
}: ExtensionEditorProps) {
  const [isExpanded, setIsExpanded] = useState(false);
  const reference = extensions[0] ?? '';
  const error = reference && getExtensionReferenceError(reference);
  // Delay the hint while typing, but always validate the saved value immediately.
  const [debouncedReference, debounce] = useDebounce(reference, 500);
  const visibleError = reference === debouncedReference && error;
  useEffect(() => {
    onValidationChange?.(!!error);
  }, [error, onValidationChange]);

  return (
    <SetupSection
      title="Extension Hook"
      description="Run custom code at specific points in the evaluation lifecycle"
      isExpanded={isExpanded}
      onExpandedChange={setIsExpanded}
      className="mt-4"
    >
      <p className="mb-3 text-sm text-muted-foreground">
        Extension hooks allow you to run custom Javascript or Python code that modifies the
        evaluation state at specific points in the lifecycle. These hooks are defined in an
        extension specified below. Include the file path and the exported function name.
      </p>
      <p className="mb-2 text-sm font-medium">Available Hooks</p>
      <div className="mb-4 overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border text-left text-muted-foreground">
              <th className="pb-2 pr-4 font-medium">Name</th>
              <th className="pb-2 pr-4 font-medium">Description</th>
              <th className="pb-2 font-medium">Context</th>
            </tr>
          </thead>
          <tbody className="text-muted-foreground">
            <tr className="border-b border-border/50">
              <td className="py-2 pr-4 font-mono text-xs">beforeAll</td>
              <td className="py-2 pr-4">Runs before the entire test suite begins</td>
              <td className="py-2 font-mono text-xs">{`{ suite }`}</td>
            </tr>
            <tr className="border-b border-border/50">
              <td className="py-2 pr-4 font-mono text-xs">afterAll</td>
              <td className="py-2 pr-4">Runs after the entire test suite has finished</td>
              <td className="py-2 font-mono text-xs">{`{ results, suite }`}</td>
            </tr>
            <tr className="border-b border-border/50">
              <td className="py-2 pr-4 font-mono text-xs">beforeEach</td>
              <td className="py-2 pr-4">Runs before each individual test</td>
              <td className="py-2 font-mono text-xs">{`{ test }`}</td>
            </tr>
            <tr>
              <td className="py-2 pr-4 font-mono text-xs">afterEach</td>
              <td className="py-2 pr-4">Runs after each individual test</td>
              <td className="py-2 font-mono text-xs">{`{ test, result }`}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <a
        href="https://www.promptfoo.dev/docs/configuration/reference/#extension-hooks"
        target="_blank"
        rel="noopener noreferrer"
        className="mb-4 block text-sm text-primary hover:underline"
      >
        View documentation →
      </a>
      <div className="space-y-2">
        <Label htmlFor="extension-path">Extension File Path</Label>
        <div className="relative">
          <span className="pointer-events-none absolute inset-y-0 left-2 flex items-center text-sm text-foreground">
            file://
          </span>
          <Input
            id="extension-path"
            className={cn('pl-[39px]', visibleError && 'border-destructive')}
            placeholder="/path/to/hook.js:extensionHook"
            value={reference.replace(/^file:\/\//, '')}
            onBlur={() => debounce.flush()}
            onChange={(event) => {
              const path = event.target.value.replace(/^file:\/\//, '');
              onExtensionsChange(path ? [FILE_PROTOCOL_PREFIX + path] : []);
            }}
          />
        </div>
        <HelperText error={!!visibleError}>
          {visibleError
            ? `Incorrect format. ${visibleError}`
            : 'Path to your extension file and exported function name'}
        </HelperText>
      </div>
    </SetupSection>
  );
}
