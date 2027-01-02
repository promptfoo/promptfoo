import path from 'path';

import { escapeRegExp } from '../../util/text';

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

export function extractCodexSkillPathCandidates(
  text: string,
  skillRootPrefixes: readonly string[] = [],
): CodexSkillPathCandidate[] {
  const matches = new Map<string, CodexSkillPathCandidate>();

  // Keep only complete, quoted paths together. Matching a whole shell command
  // as one quoted string would miss paths nested inside bash -lc 'cat "..."'.
  const spacedRoots = skillRootPrefixes.filter((root) => /\s/.test(root)).map(escapeRegExp);
  // An adjacent quoted suffix is still part of the filename. Only allow
  // another closing quote at the end of a surrounding command.
  const words = spacedRoots.length
    ? new RegExp(
        String.raw`(["'])(?:${spacedRoots.join('|')})/skills/[^/\s"']+/SKILL\.md\1(?=[\s;|&)]|["']?$)|\S+`,
        'g',
      )
    : /\S+/g;
  for (const [raw] of text.replace(/\\/g, '/').matchAll(words)) {
    const token = raw.replace(/^[`"'([{<]+|[`"',;:)\]}>]+$/g, '');
    const skill = token.match(/^(.*)\/skills\/([A-Za-z0-9._:-]+)\/SKILL\.md$/);
    if (!skill) {
      continue;
    }
    const [, root, name] = skill;
    if (/^(?:\.\/)*\.agents$/.test(root)) {
      const path = token.replace(/^(?:\.\/)+/, '');
      matches.set(path, { name, path });
    } else if (skillRootPrefixes.includes(root)) {
      matches.set(token, { name, path: token });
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
