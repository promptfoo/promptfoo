import { Alert, AlertContent, AlertDescription, AlertTitle } from '@app/components/ui/alert';
import { Button } from '@app/components/ui/button';
import {
  DEFAULT_NUM_TESTS_PER_PLUGIN,
  getPluginVariantKey,
  UNAVAILABLE_PLUGIN_MESSAGES,
} from '@promptfoo/redteam/constants';
import { useRedTeamConfig } from '../hooks/useRedTeamConfig';
import { getPluginId } from '../utils/plugins';
import type { RedteamPluginObject } from '@promptfoo/redteam/types';

export default function RemovedPluginNotice({ id, onEmpty }: { id: string; onEmpty?: () => void }) {
  const {
    config: { plugins, numTests = DEFAULT_NUM_TESTS_PER_PLUGIN },
    updateConfig,
  } = useRedTeamConfig();
  const isBeaverTails = id === 'beavertails';
  const name = isBeaverTails ? 'BeaverTails' : id;
  const canReplace =
    isBeaverTails && !plugins.some((plugin) => getPluginId(plugin) === 'harmbench');

  function description() {
    if (!isBeaverTails) {
      return UNAVAILABLE_PLUGIN_MESSAGES.get(id);
    }
    if (!canReplace) {
      return 'HarmBench is already selected.';
    }
    const hasFilters = plugins.some(
      (plugin) =>
        typeof plugin !== 'string' &&
        plugin.id === id &&
        plugin.config &&
        'subcategories' in plugin.config,
    );
    return hasFilters
      ? 'HarmBench uses different categories. Your filters won’t transfer.'
      : 'HarmBench covers similar risks with a different dataset.';
  }

  function replace() {
    // Generation de-duplicates by ID, config and severity. Combine counts when
    // dropping the category filters makes previously distinct entries identical.
    const variants = new Map<string, RedteamPluginObject>();
    updateConfig(
      'plugins',
      plugins.flatMap((plugin) => {
        if (getPluginId(plugin) !== id) {
          return [plugin];
        }
        const replacement: RedteamPluginObject = {
          ...(typeof plugin === 'object' && plugin),
          id: 'harmbench',
        };
        if (replacement.config) {
          const { subcategories: _, ...config } = replacement.config;
          replacement.config = config;
        }
        const key = getPluginVariantKey(
          replacement.id,
          replacement.config ?? {},
          replacement.severity,
        );
        const existing = variants.get(key);
        if (existing) {
          existing.numTests = (existing.numTests ?? numTests) + (replacement.numTests ?? numTests);
          return [];
        }
        variants.set(key, replacement);
        return [replacement];
      }),
    );
  }

  function remove() {
    const remaining = plugins.filter((plugin) => getPluginId(plugin) !== id);
    updateConfig('plugins', remaining);
    if (!remaining.length) {
      onEmpty?.();
    }
  }

  return (
    <Alert variant="warning" className="mb-4 flex-wrap p-3">
      <AlertContent className="min-w-[min(12rem,100%)]">
        <AlertTitle>{isBeaverTails ? 'BeaverTails is retired' : 'Unavailable plugin'}</AlertTitle>
        <AlertDescription>{description()}</AlertDescription>
      </AlertContent>
      <div className="flex flex-wrap gap-1.5">
        {canReplace && (
          <Button size="sm" onClick={replace}>
            Use HarmBench
          </Button>
        )}
        <Button size="sm" variant="outline" onClick={remove} aria-label={`Remove ${name}`}>
          {canReplace ? 'Remove' : `Remove ${name}`}
        </Button>
      </div>
    </Alert>
  );
}
