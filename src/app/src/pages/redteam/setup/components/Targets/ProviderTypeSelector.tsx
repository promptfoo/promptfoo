import { Fragment, useMemo, useState } from 'react';

import { Input } from '@app/components/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@app/components/ui/tooltip';
import { useTelemetry } from '@app/hooks/useTelemetry';
import { cn } from '@app/lib/utils';
import { CheckCircle, HelpCircle, Search, X } from 'lucide-react';
import {
  hasCustomOpenAiBaseUrl,
  isLocalOpenAiProviderType,
  isOpenAiChatProviderId,
  withLocalProviderType,
} from './helpers';
import { allProviderOptions, createDefaultProvider } from './providerCatalog';
import { hasSpecificDocumentation } from './providerDocumentationMap';

import type { ProviderOptions } from '../../types';

interface ProviderTypeSelectorProps {
  provider: ProviderOptions | undefined;
  setProvider: (provider: ProviderOptions, providerType: string) => void;
  providerType?: string;
}

type ProviderOption = (typeof allProviderOptions)[number];

const tagFilters: { key: ProviderOption['tag'] | undefined; label: string }[] = [
  { key: undefined, label: 'All' },
  { key: 'app', label: 'My Application' },
  { key: 'agents', label: 'Agent Frameworks' },
  { key: 'providers', label: 'AI Providers' },
  { key: 'local', label: 'Local Models' },
];

export default function ProviderTypeSelector({
  provider,
  providerType,
  setProvider,
}: ProviderTypeSelectorProps) {
  const { recordEvent } = useTelemetry();

  const [searchTerm, setSearchTerm] = useState('');
  const [selectedTag, setSelectedTag] = useState<ProviderOption['tag']>();

  const handleTagToggle = (tag?: ProviderOption['tag']) => {
    setSelectedTag(tag);
    if (tag) {
      recordEvent('feature_used', { feature: 'redteam_provider_tag_filtered', tag });
    }
  };

  const handleProviderTypeSelect = (option: ProviderOption) => {
    const { value } = option;
    const currentLabel = provider?.label;
    recordEvent('feature_used', {
      feature: 'redteam_provider_type_selected',
      provider_type: value,
      provider_label: option.label,
      provider_tag: option.tag,
    });

    if (
      isLocalOpenAiProviderType(value) &&
      provider &&
      isOpenAiChatProviderId(provider.id) &&
      (providerType === value ||
        (!isLocalOpenAiProviderType(providerType) && hasCustomOpenAiBaseUrl(provider.config)))
    ) {
      setProvider(
        { ...provider, config: withLocalProviderType(provider.id, provider.config, value) },
        value,
      );
      return;
    }
    setProvider(
      provider && providerType === value ? provider : createDefaultProvider(value, currentLabel),
      value,
    );
  };

  const filteredProviderOptions = useMemo(() => {
    const normalizedSearch = searchTerm.toLowerCase();
    return allProviderOptions.filter((option) => {
      const matchesSearch =
        !normalizedSearch ||
        option.label.toLowerCase().includes(normalizedSearch) ||
        option.description.toLowerCase().includes(normalizedSearch);
      const matchesTag = !selectedTag || option.tag === selectedTag;

      return matchesSearch && matchesTag;
    });
  }, [searchTerm, selectedTag]);

  return (
    <div className="space-y-4">
      {/* Filter bar - chips on left, search on right */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <div className="flex flex-wrap gap-1.5">
          {tagFilters.map(({ key, label }) => {
            const count = key
              ? allProviderOptions.filter((option) => option.tag === key).length
              : allProviderOptions.length;
            return (
              <button
                key={label}
                type="button"
                onClick={() => handleTagToggle(key)}
                className={cn(
                  'rounded-md border px-3 py-1.5 text-sm font-medium transition-colors',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
                  selectedTag === key
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-border bg-card text-foreground hover:border-primary/50 hover:bg-primary/5',
                )}
              >
                {label} ({count})
              </button>
            );
          })}
        </div>

        {/* Search */}
        <div className="relative w-full sm:w-64 sm:shrink-0">
          <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            aria-label="Search providers"
            placeholder="Search providers..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="pl-9 pr-9"
          />
          {searchTerm && (
            <button
              type="button"
              aria-label="Clear provider search"
              onClick={() => setSearchTerm('')}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            >
              <X className="size-4" />
            </button>
          )}
        </div>
      </div>

      {/* Provider list */}
      <div className="space-y-2">
        {filteredProviderOptions.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border p-8 text-center">
            <p className="text-sm text-muted-foreground">
              No providers found matching your search.
            </p>
          </div>
        ) : (
          filteredProviderOptions.map((option, index) => {
            // Check if we need to show a divider before this option
            const tier2Providers = ['openai', 'google', 'anthropic', 'openrouter'];
            const showDivider =
              index > 0 &&
              tier2Providers.includes(filteredProviderOptions[index - 1].value) &&
              !tier2Providers.includes(option.value);
            const isSelected = providerType === option.value;

            return (
              <Fragment key={option.value}>
                {showDivider && (
                  <div className="py-2">
                    <div className="h-px w-full bg-border" />
                  </div>
                )}
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => handleProviderTypeSelect(option)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleProviderTypeSelect(option);
                    }
                  }}
                  className={cn(
                    'flex w-full cursor-pointer items-center rounded-lg border p-4 transition-colors',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
                    isSelected ? 'border-2 border-primary bg-primary/5' : 'border-border bg-card',
                    !isSelected && 'hover:border-primary/50 hover:bg-primary/5',
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="mb-1 flex items-center gap-2">
                      <p
                        className={cn(
                          isSelected ? 'font-semibold text-primary' : 'font-medium text-foreground',
                        )}
                      >
                        {option.label}
                      </p>
                      {option.recommended && (
                        <span className="rounded bg-secondary px-1.5 py-0.5 text-xs text-secondary-foreground">
                          Popular
                        </span>
                      )}
                    </div>
                    <p className="line-clamp-2 text-sm text-muted-foreground">
                      {option.description}
                    </p>
                  </div>

                  <div className="ml-4 flex shrink-0 items-center gap-2">
                    {/* Documentation link */}
                    {hasSpecificDocumentation(option.value) && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <a
                            href={option.docs}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            className="text-muted-foreground hover:text-foreground"
                          >
                            <HelpCircle className="size-4" />
                          </a>
                        </TooltipTrigger>
                        <TooltipContent>View {option.label} documentation</TooltipContent>
                      </Tooltip>
                    )}

                    {isSelected && <CheckCircle className="size-5 text-primary" />}
                  </div>
                </div>
              </Fragment>
            );
          })
        )}
      </div>
    </div>
  );
}
