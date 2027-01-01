/**
 * HuggingFace metadata utilities for fetching model revision information.
 * Used for deduplication of model scans.
 */

import { fetchWithCache } from '../cache';
import logger from '../logger';

/**
 * HuggingFace model metadata containing revision information
 */
export interface HuggingFaceMetadata {
  /** Git SHA-1 of the model revision (40-character hex string) */
  sha: string;
  /** Last modified timestamp in ISO 8601 format */
  lastModified: string;
  /** Model author/organization */
  author: string;
  /** Model ID (e.g., "meta-llama/Llama-2-7b-hf") */
  modelId: string;
}

const modelPrefix = /^(?:hf:\/\/|https:\/\/(?:huggingface|hf)\.co\/)/;

export function isHuggingFaceModel(path: string): boolean {
  return modelPrefix.test(path);
}

/** Like ModelAudit, accept both a bare repository and an owner/repository pair. */
export function parseHuggingFaceModel(
  path: string,
): { owner: string; repo: string; revision?: string } | null {
  const prefix = modelPrefix.exec(path)?.[0];
  if (!prefix || /\p{Cc}/u.test(path)) {
    return null;
  }
  try {
    // Read the raw path before URL normalization can remove a dot segment.
    const parts = path.slice(prefix.length).split(/[?#]/, 1)[0].split('/');
    if (parts.length <= 3 && parts.at(-1) === '') {
      parts.pop();
    }
    const bare = parts.length === 1 || (parts.length >= 4 && parts[1] === 'resolve');
    const repository = parts.splice(0, bare ? 1 : 2).map(decodeURIComponent);
    if (!repository.length || repository.some((id) => !/^\w[\w.-]*$/.test(id))) {
      return null;
    }
    const [owner, repo] = bare ? ['', repository[0]] : repository;

    let revision: string | undefined;
    if (parts.length) {
      // ModelAudit requires a filename and rejects ambiguous /resolve/resolve/ paths.
      if (
        prefix === 'hf://' ||
        parts[0] !== 'resolve' ||
        parts.length < 3 ||
        parts.includes('') ||
        (bare && parts[1] === 'resolve' && parts.length > 3)
      ) {
        return null;
      }
      revision = decodeURIComponent(parts[1]);
    } else {
      // ModelAudit decodes only revision values and treats a literal plus as a plus.
      for (const pair of new URL(path).search.slice(1).split('&')) {
        const [key, ...value] = pair.split('=');
        if (decodeURIComponent(key) !== 'revision') {
          continue;
        }
        const next = decodeURIComponent(value.join('='));
        if (revision !== undefined && revision !== next) {
          return null;
        }
        revision = next;
      }
    }
    if (
      revision !== undefined &&
      (/[\\\p{Cc}]/u.test(revision) ||
        revision.split('/').some((part) => !part || part === '.' || part === '..'))
    ) {
      return null;
    }
    return { owner, repo, ...(revision === undefined ? {} : { revision }) };
  } catch {
    return null;
  }
}

/**
 * Fetch metadata from HuggingFace Hub API
 * @param modelId - Model ID in format "owner/repo" (e.g., "meta-llama/Llama-2-7b-hf")
 * @param revision - Optional branch, tag, or commit to look up
 * @returns HuggingFace metadata including Git SHA and last modified time
 * @throws Error if API request fails or model not found
 */
export async function fetchHuggingFaceMetadata(
  modelId: string,
  revision?: string,
): Promise<HuggingFaceMetadata> {
  const url = `https://huggingface.co/api/models/${modelId}`;

  try {
    logger.debug(`Fetching HuggingFace metadata for ${modelId}`);

    const response = await fetchWithCache<any>(
      revision === undefined ? url : `${url}/revision/${encodeURIComponent(revision)}`,
      {
        method: 'GET',
        headers: {
          'User-Agent': 'promptfoo-cli',
        },
      },
      10000, // 10 second timeout
      'json',
      // Revision checks must observe the Hub now, including changes during a scan.
      { bust: true },
    );

    if (response.status !== 200) {
      throw new Error(`HuggingFace API returned status ${response.status}: ${response.statusText}`);
    }

    const data = response.data;

    // Extract SHA from the API response
    // HuggingFace API returns sha in the root level
    if (!data.sha) {
      throw new Error('HuggingFace API response missing sha field');
    }

    // Extract author (owner)
    const author = data.author || modelId.split('/')[0];

    // Extract last modified time
    const lastModified = data.lastModified || new Date().toISOString();

    return {
      sha: data.sha,
      lastModified,
      author,
      modelId,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`Failed to fetch HuggingFace metadata for ${modelId}: ${message}`);
    throw new Error(`Failed to fetch HuggingFace metadata: ${message}`);
  }
}

/**
 * Get metadata from HuggingFace model path
 * @param modelPath - HuggingFace model path (hf://owner/repo or https://huggingface.co/owner/repo)
 * @returns HuggingFace metadata or null if not a HuggingFace model
 */
export async function getHuggingFaceMetadata(
  modelPath: string,
): Promise<HuggingFaceMetadata | null> {
  if (!isHuggingFaceModel(modelPath)) {
    return null;
  }

  const parsed = parseHuggingFaceModel(modelPath);
  if (!parsed) {
    logger.warn('Failed to parse HuggingFace model path');
    return null;
  }

  const modelId = parsed.owner ? `${parsed.owner}/${parsed.repo}` : parsed.repo;
  return await fetchHuggingFaceMetadata(modelId, parsed.revision);
}
