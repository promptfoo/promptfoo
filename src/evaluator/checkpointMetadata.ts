/** Bound owned checkpoints and their response trees before recursive processing. */
export function assertCheckpointBounds(metadata: unknown, response?: unknown): void {
  let remainingTargets = 10_000;

  function assertDepth(depth: number) {
    if (depth > 32 || remainingTargets < 0) {
      throw new Error('Interrupted checkpoint exceeds the nesting or target limit');
    }
  }

  function visitResponse(value: unknown, depth: number) {
    const record = value as Record<string, unknown> | null | undefined;
    visitMetadata(record?.metadata, depth);
    if (Array.isArray(record?.turns)) {
      assertDepth(depth);
      for (const turn of record.turns) {
        visitResponse(turn, depth + 1);
      }
    }
  }

  function visitMetadata(value: unknown, depth: number) {
    const record = value as Record<string, unknown> | null | undefined;
    if (record?.interruptedStrategy !== true || !Array.isArray(record.completedTargetResponses)) {
      return;
    }
    remainingTargets -= record.completedTargetResponses.length;
    assertDepth(depth);
    for (const entry of record.completedTargetResponses) {
      visitResponse(entry?.response, depth + 1);
    }
  }

  visitMetadata(metadata, 1);
  remainingTargets = 10_000;
  visitResponse(response, 1);
}
