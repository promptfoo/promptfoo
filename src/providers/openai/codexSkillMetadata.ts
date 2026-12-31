import path from 'path';

import type { SkillCallEntry } from '../../types/index';

export interface CodexSkillPathCandidate {
  name: string;
  path: string;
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

const SPACE_PLACEHOLDER = '\0';

/** Normalize slashes and keep known skill roots that contain spaces in one token. */
function protectSkillRootSpaces(text: string, skillRootPrefixes: readonly string[]): string {
  let result = text.replace(/\\/g, '/');
  for (const prefix of skillRootPrefixes) {
    const root = `${prefix}/skills/`;
    const protectedRoot = root.replace(/ /g, SPACE_PLACEHOLDER);
    // A shell-escaped space ("\ ") reads as "/ " once slashes are normalized.
    for (const spelling of [root, root.replace(/ /g, '/ ')]) {
      result = result.split(spelling).join(protectedRoot);
    }
  }
  return result;
}

export function extractCodexSkillPathCandidates(
  text: string,
  skillRootPrefixes: readonly string[] = [],
): CodexSkillPathCandidate[] {
  const matches = new Map<string, CodexSkillPathCandidate>();

  for (const rawToken of protectSkillRootSpaces(text, skillRootPrefixes).split(/\s+/)) {
    const token = rawToken.replace(/^[`"'([{<]+|[`"',;:)\]}>]+$/g, '').trim();
    if (!token) {
      continue;
    }

    const normalizedPath = token.split(SPACE_PLACEHOLDER).join(' ');
    const repoPath = normalizedPath.replace(/^(?:\.\/)+/, '');
    const repoMatch = repoPath.match(/^\.agents\/skills\/([^/\s]+)\/SKILL\.md$/);
    if (repoMatch) {
      if (isValidCodexSkillName(repoMatch[1])) {
        matches.set(repoPath, { name: repoMatch[1], path: repoPath });
      }
      continue;
    }

    const matchingRoot = skillRootPrefixes.find((prefix) =>
      normalizedPath.startsWith(`${prefix}/skills/`),
    );
    if (!matchingRoot) {
      continue;
    }

    const relativeSkillPath = normalizedPath.slice(matchingRoot.length + 1);
    const customRootMatch = relativeSkillPath.match(/^skills\/([^/\s]+)\/SKILL\.md$/);
    if (customRootMatch && isValidCodexSkillName(customRootMatch[1])) {
      matches.set(normalizedPath, { name: customRootMatch[1], path: normalizedPath });
    }
  }

  return Array.from(matches.values());
}

// The SDK and app-server use different field names for the same completion rule.
export function isSuccessfulCodexCommand(item: Record<string, unknown>): boolean {
  if (typeof item.status === 'string' && item.status !== 'completed') {
    return false;
  }
  const exitCode = item.type === 'command_execution' ? item.exit_code : item.exitCode;
  return typeof exitCode !== 'number' || exitCode === 0;
}

export function buildCodexSkillMetadata(
  items: unknown,
  skillRootPrefixes: readonly string[],
  commandType: 'command_execution' | 'commandExecution',
) {
  if (!Array.isArray(items) || items.length === 0) {
    return undefined;
  }

  // A retry may succeed after another skill, so each list has its own first-seen order.
  const attempted = new Map<string, SkillCallEntry>();
  const successful = new Map<string, SkillCallEntry>();
  for (const item of items) {
    if (item?.type !== commandType || typeof item.command !== 'string' || !item.command.trim()) {
      continue;
    }

    const completed = isSuccessfulCodexCommand(item);
    for (const skill of extractCodexSkillPathCandidates(item.command, skillRootPrefixes)) {
      const entry: SkillCallEntry = { ...skill, source: 'heuristic' };
      attempted.set(skill.path, entry);
      if (completed) {
        successful.set(skill.path, { ...entry });
      }
    }
  }

  if (attempted.size === 0) {
    return undefined;
  }
  return {
    ...(successful.size > 0 && { skillCalls: Array.from(successful.values()) }),
    ...(attempted.size > successful.size && {
      attemptedSkillCalls: Array.from(attempted.values()),
    }),
  };
}

function isValidCodexSkillName(name: string): boolean {
  return /^[A-Za-z0-9._:-]+$/.test(name);
}
