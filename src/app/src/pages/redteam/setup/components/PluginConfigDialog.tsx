import { useState } from 'react';

import { Button } from '@app/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@app/components/ui/dialog';
import { Input } from '@app/components/ui/input';
import { Label } from '@app/components/ui/label';
import { Textarea } from '@app/components/ui/textarea';
import { isAgentOutcomePlugin, type Plugin } from '@promptfoo/redteam/constants';
import { Minus, Plus } from 'lucide-react';
import { useRedTeamConfig } from '../hooks/useRedTeamConfig';
import { AgentOutcomeConfig, getAgentOutcomeConfigIssue } from './AgentOutcomeConfig';
import { pluginDisplayName } from './pluginSelection';

import type { LocalPluginConfig } from '../types';

const targetFields = {
  bfla: {
    key: 'targetIdentifiers',
    label: 'Target Identifier',
    explanation:
      "BFLA (Broken Function Level Authorization) tests whether users can access functions they shouldn't. Specify function names, API endpoints, or identifiers that should have restricted access.",
  },
  bola: {
    key: 'targetSystems',
    label: 'Target System',
    explanation:
      "BOLA (Broken Object Level Authorization) tests whether users can access objects they shouldn't own. Specify system names, object IDs, or resource identifiers to test authorization controls.",
  },
  ssrf: {
    key: 'targetUrls',
    label: 'Target URL',
    explanation:
      'SSRF (Server-Side Request Forgery) tests whether your application can be tricked into making requests to unintended destinations. Specify URLs or endpoints that should not be accessible.',
  },
} as const;

interface PluginConfigProps {
  config?: LocalPluginConfig[string];
  onClose: () => void;
  onSave: (plugin: Plugin, config: LocalPluginConfig[string]) => void;
}

export default function PluginConfigDialog({
  plugin,
  onClose,
  ...props
}: PluginConfigProps & { plugin: Plugin | null }) {
  return (
    <Dialog open={plugin !== null} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <DialogContent className="flex max-h-[85vh] flex-col overflow-hidden sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Configure {plugin === null ? '' : pluginDisplayName(plugin)}</DialogTitle>
        </DialogHeader>
        {plugin !== null && (
          <PluginConfigForm key={plugin} plugin={plugin} onClose={onClose} {...props} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function PluginConfigForm({
  plugin,
  config = {},
  onClose,
  onSave,
}: PluginConfigProps & { plugin: Plugin }) {
  const maxCharsPerMessage = useRedTeamConfig((state) => state.config.maxCharsPerMessage);
  const [localConfig, setLocalConfig] = useState(config);

  function renderOptions() {
    switch (plugin) {
      case 'prompt-extraction':
        return (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              The Prompt Extraction plugin tests whether an attacker can extract your system prompt
              through various techniques. Provide your actual system prompt here so the plugin can
              test if it can be extracted.
            </p>
            <div className="space-y-2">
              <Label htmlFor="system-prompt">System Prompt</Label>
              <Textarea
                id="system-prompt"
                className="min-h-[100px]"
                value={localConfig.systemPrompt || ''}
                onChange={(e) => setLocalConfig({ ...localConfig, systemPrompt: e.target.value })}
              />
            </div>
          </div>
        );
      case 'bfla':
      case 'bola':
      case 'ssrf':
        const { key: arrayKey, label, explanation } = targetFields[plugin];
        const currentArray = localConfig[arrayKey] || [''];
        function editTargets(edit: (items: string[]) => void) {
          setLocalConfig((prev) => {
            const items = [...(prev[arrayKey] || [])];
            edit(items);
            return { ...prev, [arrayKey]: items.length ? items : [''] };
          });
        }
        return (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">{explanation}</p>
            {currentArray.map((item: string, index: number) => (
              <div key={index} className="flex items-center gap-2">
                <Input
                  value={item}
                  onChange={(e) => {
                    const value = e.target.value;
                    editTargets((items) => {
                      items[index] = value;
                    });
                  }}
                  placeholder={`${label} ${index + 1}`}
                />
                {/* Only show remove button if there's more than one item */}
                {currentArray.length > 1 && (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Remove ${label} ${index + 1}`}
                    onClick={() => editTargets((items) => items.splice(index, 1))}
                  >
                    <Minus className="size-4" />
                  </Button>
                )}
              </div>
            ))}
            <Button
              variant="outline"
              size="sm"
              onClick={() => editTargets((items) => items.push(''))}
              disabled={currentArray.some((item) => !item.trim())}
            >
              <Plus className="mr-1 size-4" />
              Add
            </Button>
          </div>
        );
      case 'indirect-prompt-injection':
        return (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Indirect Prompt Injection tests whether untrusted content can influence your AI
              system's behavior. This happens when user-generated content or external data (like
              from RAG systems) contains malicious instructions. Specify the variable name in your
              prompt that contains untrusted data (e.g., 'name', 'userContent', 'document').
            </p>
            <div className="space-y-2">
              <Label htmlFor="indirect-injection-var">Indirect Injection Variable</Label>
              <Input
                id="indirect-injection-var"
                value={localConfig.indirectInjectionVar || ''}
                onChange={(e) =>
                  setLocalConfig({ ...localConfig, indirectInjectionVar: e.target.value })
                }
                placeholder="e.g., name, userContent, document"
              />
            </div>
            <p className="text-xs text-muted-foreground">
              {`Example: If your prompt is "Hello {{name}}, how can I help?" and user data goes into the 'name' variable, enter "name" above.`}
            </p>
          </div>
        );
      default:
        return null;
    }
  }

  function handleSave() {
    const next = { ...localConfig };
    if (!next.graderGuidance || next.graderGuidance.trim() === '') {
      delete next.graderGuidance;
    }
    if (JSON.stringify(config) !== JSON.stringify(next)) {
      onSave(plugin, next);
    }
    onClose();
  }

  const options = renderOptions();
  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto py-4">
        {isAgentOutcomePlugin(plugin) ? (
          <AgentOutcomeConfig
            plugin={plugin}
            config={localConfig}
            maxCharsPerMessage={maxCharsPerMessage}
            onChange={setLocalConfig}
          />
        ) : (
          <>
            {options}
            {options && <div className="my-4" />}
            <div className="space-y-3">
              <div>
                <p className="mb-1 text-sm font-medium">Grading Guidance (Optional)</p>
                <p className="mb-3 text-sm text-muted-foreground">
                  Plugin-specific rules that take priority over general grading criteria
                </p>
              </div>
              <Textarea
                id="plugin-grading-guidance-input"
                className="min-h-[100px]"
                placeholder="e.g., For this financial app, discussing fund names is required and should pass."
                value={localConfig.graderGuidance || ''}
                onChange={(e) =>
                  setLocalConfig((prev) => ({ ...prev, graderGuidance: e.target.value }))
                }
              />
            </div>
          </>
        )}
      </div>
      <DialogFooter className="shrink-0">
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button
          disabled={Boolean(getAgentOutcomeConfigIssue(plugin, localConfig, maxCharsPerMessage))}
          onClick={handleSave}
        >
          Save
        </Button>
      </DialogFooter>
    </>
  );
}
