import React, { useState } from 'react';

import { Badge } from '@app/components/ui/badge';
import { Card, CardContent } from '@app/components/ui/card';
import { cn } from '@app/lib/utils';
import { isHttpUrl, parseUrl } from '@app/utils/isValidUrl';
import { Check, ClipboardCopy, File, Globe, Link } from 'lucide-react';
import { ellipsize } from '../../../../../util/text';

// Citation type definitions to handle different provider formats
interface BedrockReference {
  location?: {
    s3Location?: { uri?: string };
    webLocation?: { url?: string };
    confluenceLocation?: { url?: string };
    salesforceLocation?: { url?: string };
    sharePointLocation?: { url?: string };
    oneDriveLocation?: { url?: string };
    googleDriveLocation?: { url?: string };
    kendraDocumentLocation?: { uri?: string };
    type?: string;
  };
  content?: { text?: string };
}

interface BedrockCitation {
  retrievedReferences?: BedrockReference[];
}

interface GenericCitation {
  source?: string | { title?: string; url?: string };
  quote?: string;
  text?: string;
  url?: string;
  uri?: string;
  location?: string;
  path?: string;
  content?: string;
  excerpt?: string;
  snippet?: string;
}

export type Citation = string | BedrockCitation | GenericCitation;

interface ExtractedCitation {
  source: string;
  content: string;
}

function getSourceInfo(source: string) {
  const url = parseUrl(source);
  if (url && (isHttpUrl(url) || (url.protocol === 's3:' && url.hostname))) {
    return { Icon: Globe, label: url.hostname.replace(/^www\./, ''), href: url.href };
  }
  if (url?.protocol === 'file:') {
    return { Icon: File, label: 'FILE' };
  }
  const label = source.startsWith('Source type:')
    ? source.slice('Source type:'.length).trim().toUpperCase()
    : 'DOCUMENT';
  return { Icon: Link, label };
}

function getBedrockSource(location: BedrockReference['location']): string {
  const source = [
    location?.s3Location?.uri,
    location?.webLocation?.url,
    location?.confluenceLocation?.url,
    location?.salesforceLocation?.url,
    location?.sharePointLocation?.url,
    location?.oneDriveLocation?.url,
    location?.googleDriveLocation?.url,
    location?.kendraDocumentLocation?.uri,
  ].find((value) => typeof value === 'string' && value.trim());
  return source ?? (location?.type ? `Source type: ${location.type}` : 'Unknown source');
}

const extractCitationInfo = (citation: Citation): ExtractedCitation => {
  // Handle string citations
  if (typeof citation === 'string') {
    return {
      source: 'Unknown source',
      content: citation,
    };
  }

  // Handle generic citations with source as string
  if ('source' in citation && citation.source && typeof citation.source === 'string') {
    return {
      source: citation.source,
      content:
        ('content' in citation && citation.content) ||
        ('quote' in citation && citation.quote) ||
        ('text' in citation && citation.text) ||
        JSON.stringify(citation, null, 2),
    };
  }

  // Handle generic citations with source object
  if ('source' in citation && citation.source && typeof citation.source === 'object') {
    return {
      source: citation.source.url || citation.source.title || 'Unknown source',
      content: citation.quote || citation.text || JSON.stringify(citation, null, 2),
    };
  }

  // Handle generic citations with direct properties
  const source =
    ('url' in citation && citation.url) ||
    ('uri' in citation && citation.uri) ||
    ('location' in citation && citation.location) ||
    ('path' in citation && citation.path) ||
    'Unknown source';

  const content =
    ('content' in citation && citation.content) ||
    ('text' in citation && citation.text) ||
    ('quote' in citation && citation.quote) ||
    ('excerpt' in citation && citation.excerpt) ||
    ('snippet' in citation && citation.snippet) ||
    JSON.stringify(citation, null, 2);

  return { source: String(source), content: String(content) };
};

function processCitations(citations: Citation[]): ExtractedCitation[] {
  return citations.flatMap((citation) => {
    if (
      typeof citation === 'object' &&
      'retrievedReferences' in citation &&
      Array.isArray(citation.retrievedReferences)
    ) {
      return citation.retrievedReferences.map((reference) => ({
        source: getBedrockSource(reference.location),
        content: reference.content?.text || 'No content available',
      }));
    }
    return extractCitationInfo(citation);
  });
}

/**
 * Component for displaying citations from various sources
 * Handles different citation formats from different providers
 */
export default function Citations({
  citations,
}: {
  citations: Citation | Citation[] | null | undefined;
}) {
  const [copiedCitations, setCopiedCitations] = useState<{ [key: string]: boolean }>({});

  if (!citations || (Array.isArray(citations) && citations.length === 0)) {
    return null;
  }

  const processedCitations = processCitations(Array.isArray(citations) ? citations : [citations]);

  if (processedCitations.length === 0) {
    return null;
  }

  const copyCitationToClipboard = async (key: string, text: string, e?: React.MouseEvent) => {
    if (e) {
      e.stopPropagation();
    }
    await navigator.clipboard.writeText(text);
    setCopiedCitations((prev) => ({ ...prev, [key]: true }));

    setTimeout(() => {
      setCopiedCitations((prev) => ({ ...prev, [key]: false }));
    }, 2000);
  };

  return (
    <div className="my-6">
      <h3 className="text-base font-medium mb-4 flex items-center">
        Citations
        <span className="ml-2 text-sm text-muted-foreground">({processedCitations.length})</span>
      </h3>

      {processedCitations.map((citation, i) => {
        const key = `citation-${i}`;
        const sourceLocation = citation.source;
        const content = citation.content;
        const { Icon, label, href } = getSourceInfo(sourceLocation);

        return (
          <Card key={key} className="mb-4">
            <CardContent className="relative p-4">
              <div className="flex items-center mb-3 pb-2 border-b border-border">
                <Badge variant="secondary" className="mr-4 gap-1.5 font-medium">
                  <Icon className="size-4" />
                  {label}
                </Badge>

                {href ? (
                  <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-sm text-primary hover:underline"
                  >
                    {ellipsize(sourceLocation, 100)}
                  </a>
                ) : (
                  <span className="flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-sm text-muted-foreground">
                    {sourceLocation}
                  </span>
                )}

                <button
                  type="button"
                  onClick={(e) => copyCitationToClipboard(key, content, e)}
                  className={cn(
                    'ml-auto p-1 rounded hover:bg-muted transition-colors',
                    copiedCitations[key] ? 'text-emerald-600' : 'text-muted-foreground',
                  )}
                  aria-label={`Copy citation content ${i + 1}`}
                >
                  {copiedCitations[key] ? (
                    <Check className="size-4" data-testid="CheckIcon" />
                  ) : (
                    <ClipboardCopy className="size-4" />
                  )}
                </button>
              </div>

              <p className="p-3 rounded bg-muted/30 whitespace-pre-wrap text-sm leading-relaxed font-sans">
                {content}
              </p>
            </CardContent>
          </Card>
        );
      })}
    </div>
  );
}
