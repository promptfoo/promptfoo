import path from 'path';

import type { SkillCallEntry } from '../../types/index';

export interface CodexSkillPathCandidate {
  name: string;
  path: string;
}

export interface CodexCommandSkillItemAdapter {
  getCommand: (item: unknown) => string | undefined;
  isSuccessfulCommand: (item: unknown) => boolean;
}

export interface CodexSkillMetadata {
  attemptedSkillCalls: SkillCallEntry[];
  skillCalls: SkillCallEntry[];
}

export interface CodexSkillRootPrefixOptions {
  codexHome?: string;
  gitRepositoryRoot?: string;
  homeDir?: string;
  workingDir?: string;
}

export function getCodexSkillRootPrefixes(options: CodexSkillRootPrefixOptions): string[] {
  const prefixes = new Set<string>();
  const addPrefix = (candidate?: string) => {
    if (!candidate) {
      return;
    }

    const normalized = candidate.replace(/\\/g, '/');
    let end = normalized.length;
    while (end > 0 && normalized[end - 1] === '/') {
      end--;
    }
    if (end > 0) {
      prefixes.add(normalized.slice(0, end));
    }
  };

  addPrefix(options.codexHome);
  addPrefix('/etc/codex');

  if (options.workingDir) {
    const resolvedWorkingDir = path.resolve(options.workingDir).replace(/\\/g, '/');
    addPrefix(path.posix.join(resolvedWorkingDir, '.agents'));

    if (options.gitRepositoryRoot) {
      addPrefix(path.posix.join(options.gitRepositoryRoot.replace(/\\/g, '/'), '.agents'));
    }
  }

  if (options.homeDir) {
    addPrefix(path.posix.join(options.homeDir.replace(/\\/g, '/'), '.codex'));
  }

  return Array.from(prefixes);
}

export function extractCodexSkillPathCandidates(
  text: string,
  skillRootPrefixes: readonly string[] = [],
): CodexSkillPathCandidate[] {
  const matches = new Map<string, CodexSkillPathCandidate>();

  for (const rawToken of text.split(/\s+/)) {
    const token = rawToken.replace(/^[`"'([{<]+|[`"',;:)\]}>]+$/g, '').trim();
    if (!token) {
      continue;
    }

    const normalizedPath = token.replace(/\\/g, '/');
    const repoPath = normalizedPath.replace(/^(?:\.\/)+/, '');
    const repoMatch = repoPath.match(/^\.agents\/skills\/([^/\s]+)\/SKILL\.md$/);
    if (repoMatch) {
      if (isValidCodexSkillName(repoMatch[1])) {
        matches.set(repoPath, { name: repoMatch[1], path: repoPath });
      }
      continue;
    }

    const matchingRoot = skillRootPrefixes.find(
      (prefix) =>
        normalizedPath.startsWith(`${prefix}/skills/`) ||
        normalizedPath.startsWith(`${prefix}/plugins/cache/`),
    );
    if (!matchingRoot) {
      continue;
    }

    const relativeSkillPath = normalizedPath.slice(matchingRoot.length + 1);
    const customRootMatch = relativeSkillPath.match(/^skills\/([^/\s]+)\/SKILL\.md$/);
    const pluginCacheMatch = relativeSkillPath.match(
      /^plugins\/cache\/[^/\s]+\/[^/\s]+\/[^/\s]+\/skills\/([^/\s]+)\/SKILL\.md$/,
    );
    const skillName = customRootMatch?.[1] ?? pluginCacheMatch?.[1];
    if (skillName && isValidCodexSkillName(skillName)) {
      matches.set(normalizedPath, { name: skillName, path: normalizedPath });
    }
  }

  return Array.from(matches.values());
}

export function buildCodexSkillMetadata(
  items: unknown,
  skillRootPrefixes: readonly string[],
  itemAdapter: CodexCommandSkillItemAdapter,
): CodexSkillMetadata | undefined {
  if (!Array.isArray(items) || items.length === 0) {
    return undefined;
  }

  const attemptedSkillCalls = extractCodexSkillCallsFromItems(
    items,
    skillRootPrefixes,
    itemAdapter,
  );
  const skillCalls = extractCodexSkillCallsFromItems(items, skillRootPrefixes, itemAdapter, {
    requireSuccessfulCommand: true,
  });

  if (skillCalls.length === 0 && attemptedSkillCalls.length === 0) {
    return undefined;
  }

  return { attemptedSkillCalls, skillCalls };
}

export function getCodexSkillMetadataFields(skillMetadata: CodexSkillMetadata | undefined): {
  attemptedSkillCalls?: SkillCallEntry[];
  skillCalls?: SkillCallEntry[];
} {
  if (!skillMetadata) {
    return {};
  }

  return {
    ...(skillMetadata.skillCalls.length > 0 ? { skillCalls: skillMetadata.skillCalls } : {}),
    ...(skillMetadata.attemptedSkillCalls.length > skillMetadata.skillCalls.length
      ? { attemptedSkillCalls: skillMetadata.attemptedSkillCalls }
      : {}),
  };
}

function extractCodexSkillCallsFromItems(
  items: readonly unknown[],
  skillRootPrefixes: readonly string[],
  itemAdapter: CodexCommandSkillItemAdapter,
  options: { requireSuccessfulCommand?: boolean } = {},
): SkillCallEntry[] {
  const skillCalls = new Map<string, CodexSkillPathCandidate>();

  for (const item of items) {
    if (options.requireSuccessfulCommand && !itemAdapter.isSuccessfulCommand(item)) {
      continue;
    }

    const command = itemAdapter.getCommand(item);
    if (!command) {
      continue;
    }

    for (const skillPath of extractCodexSkillPathCandidates(command, skillRootPrefixes)) {
      skillCalls.set(skillPath.path, skillPath);
    }
  }

  return Array.from(skillCalls.values()).map((skillCall) => ({
    name: skillCall.name,
    path: skillCall.path,
    source: 'heuristic',
  }));
}

function isValidCodexSkillName(name: string): boolean {
  return /^[A-Za-z0-9._:-]+$/.test(name);
}
