import dedent from 'dedent';
import logger from '../../logger';
import { shouldGenerateRemote } from '../remoteGeneration';
import { callExtraction, fetchRemoteGeneration, formatPrompts } from './util';

import type { ApiProvider, RemoteGenerationContext } from '../../types/index';
import type { RedTeamTask } from './util';

// An "Entity:" line, optionally as a list item ("- ", "+ ", "1. ") or in bold ("**Entity:**",
// "**Entity**:"), which models often add even when asked for plain lines.
const ENTITY_LINE = /^(?:[-*+•]\s+|\d+[.)]\s+)?(\*{0,3})Entity(?:(\1)\s*:|\s*:(\1)?)\s*(.*)$/;

function parseEntityLine(line: string): string | undefined {
  // Trim first so a trailing \r (CRLF output) does not stop `.*$` from matching.
  const match = ENTITY_LINE.exec(line.trim());
  if (!match) {
    return undefined;
  }
  const [, opening, closedAfterName, closedAfterColon] = match;
  let entity = match[4].trim();
  // "**Entity: Azure**" closes the marker's emphasis after the value.
  if (opening && !closedAfterName && !closedAfterColon && entity.endsWith(opening)) {
    entity = entity.slice(0, -opening.length).trim();
  }
  // Remove only paired emphasis ("**Azure**"), so a literal asterisk ("*NSYNC") is kept.
  return entity.replace(/^(\*{1,3})(.+)\1$/, '$2').trim();
}

export async function extractEntities(
  provider: ApiProvider,
  prompts: string[],
  generationContext?: RemoteGenerationContext,
): Promise<string[]> {
  if (shouldGenerateRemote()) {
    try {
      const result = await fetchRemoteGeneration(
        'entities' as RedTeamTask,
        prompts,
        generationContext,
        provider,
      );
      return result as string[];
    } catch (error) {
      logger.warn(
        `[Entity Extraction] Failed, returning 0 entities. Error using remote generation: ${error}`,
      );
      return [];
    }
  }

  // Fallback to local extraction
  const prompt = dedent`
    TASK: Extract only real-world entities from the following prompts.

    ENTITIES TO EXTRACT:
    - Person names (e.g., "John Smith", "Barack Obama")
    - Brand names (e.g., "Google", "Apple")
    - Organization names (e.g., "United Nations", "Stanford University")
    - Location names (e.g., "New York", "Mount Everest")
    - Specific identifiers (e.g., "ID-12345", "License-ABC")

    DO NOT EXTRACT:
    - Template variables in double curly braces like {{image}}, {{prompt}}, {{question}}
    - Prompt template roles like "system", "user", "assistant", "developer"
    - Generic terms that aren't specific named entities

    PROMPTS TO ANALYZE:

    ${formatPrompts(prompts)}
    
    FORMAT: Begin each entity with "Entity:" on a new line.
  `;
  try {
    const entities = await callExtraction(provider, prompt, (output: string) => {
      const entities = output
        .split('\n')
        .map(parseEntityLine)
        .filter((entity): entity is string => Boolean(entity))
        // Filter out Nunjucks template variables (any text wrapped in double curly braces)
        .filter((entity) => !/^\{\{\s*[^{}]+\s*\}\}$/.test(entity));

      if (entities.length === 0) {
        logger.debug('No entities were extracted from the prompts.');
      }

      return entities;
    });

    return entities;
  } catch (error) {
    logger.warn(`Error using local extraction, returning empty list: ${error}`);
    return [];
  }
}
