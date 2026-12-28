import async from 'async';
import logger from '../logger';
import { BLOB_SCAN_MAX_DEPTH, BLOB_SCAN_MAX_STRING_LENGTH, collectBlobHashes } from './blobRefs';
import { getShareAuthorizedBlob } from './index';
import { type RemoteBlobUploadTarget, uploadBlobRemote } from './remoteUpload';

const scanOptions = { maxDepth: BLOB_SCAN_MAX_DEPTH, maxStringLength: BLOB_SCAN_MAX_STRING_LENGTH };

interface ShareBlobUploadContext {
  localEvalId: string;
  remoteEvalId: string;
  promptIdx?: number;
  testIdx?: number;
}
async function uploadAuthorizedBlob(
  hash: string,
  context: ShareBlobUploadContext,
  target?: RemoteBlobUploadTarget,
): Promise<boolean> {
  try {
    const blob = await getShareAuthorizedBlob(hash, context.localEvalId);
    if (!blob) {
      return false;
    }

    const remoteContext = {
      evalId: context.remoteEvalId,
      promptIdx: context.promptIdx,
      testIdx: context.testIdx,
      location: 'share',
      kind: blob.metadata.mimeType.split('/', 1)[0],
    };
    const result = await uploadBlobRemote(blob.data, blob.metadata.mimeType, remoteContext, target);

    if (!result) {
      logger.warn('[Share] Failed to upload referenced blob; shared media may be unavailable', {
        evalId: context.remoteEvalId,
        hash,
      });
      return false;
    }

    return true;
  } catch (error) {
    // Fail closed but keep the share alive: an authorization or upload error skips
    // this blob rather than aborting (and rolling back) the whole share.
    logger.warn('[Share] Failed to upload referenced blob; shared media may be unavailable', {
      error: error instanceof Error ? error.message : String(error),
      evalId: context.remoteEvalId,
      hash,
    });
    return false;
  }
}

type MediaRow = Pick<ShareBlobUploadContext, 'promptIdx' | 'testIdx'>;
type PlannedUpload = MediaRow & { hash: string; inline: boolean };

function coordinate({ promptIdx, testIdx }: MediaRow) {
  return JSON.stringify([promptIdx, testIdx]);
}

/** Deduplicate each blob by destination row. A result supplies stronger provenance
 * than a trace and remains the owner when its media is also used by that trace. */
export class ShareBlobUploads {
  private readonly traceHashes = new Set<string>();
  private readonly results = new Map<string, Map<string, PlannedUpload>>();

  trackTraceHashes(traces: readonly unknown[]) {
    for (const trace of traces) {
      for (const hash of collectBlobHashes(trace, scanOptions)) {
        this.traceHashes.add(hash);
      }
    }
  }

  recordResult(result: MediaRow, shared: unknown) {
    const remaining = collectBlobHashes(shared, scanOptions);
    const hashes = result === shared ? remaining : collectBlobHashes(result, scanOptions);
    if (!hashes.size) {
      return;
    }
    const { promptIdx, testIdx } = result;
    const key = coordinate(result);
    for (const hash of hashes) {
      const inline = !remaining.has(hash);
      if (inline && !this.traceHashes.has(hash)) {
        continue;
      }
      let rows = this.results.get(hash);
      if (!rows) {
        rows = new Map();
        this.results.set(hash, rows);
      }
      if (!inline || !rows.has(key)) {
        rows.set(key, { hash, promptIdx, testIdx, inline });
      }
    }
  }

  async upload(
    traces: readonly { metadata?: Record<string, unknown> }[],
    localEvalId: string,
    remoteEvalId: string,
    target?: RemoteBlobUploadTarget,
    inlineCache?: ReadonlyMap<string, unknown> | null,
  ) {
    const traceOnly = new Map<string, MediaRow & { hash: string }>();
    const accepted = new Set<string>();
    for (const trace of traces) {
      const { testIdx, promptIdx } = trace.metadata ?? {};
      const row = {
        testIdx: typeof testIdx === 'number' ? testIdx : undefined,
        promptIdx: typeof promptIdx === 'number' ? promptIdx : undefined,
      };
      for (const hash of collectBlobHashes(trace, scanOptions)) {
        if (this.results.has(hash)) {
          accepted.add(hash);
        } else {
          traceOnly.set(hash + coordinate(row), { hash, ...row });
        }
      }
    }
    const uploads = [...this.results.values()].flatMap((rows) =>
      [...rows.values()].filter(({ inline, hash }) => !inline || accepted.has(hash)),
    );
    const work = [...uploads, ...traceOnly.values()];
    const outcomes = await async.mapLimit(
      work,
      4,
      async ({ hash, promptIdx, testIdx }: (typeof work)[number]) => {
        // Do not re-read missing or unauthorized bytes when inlining already failed.
        if (inlineCache?.get(hash) === null) {
          return false;
        }
        return uploadAuthorizedBlob(
          hash,
          { localEvalId, remoteEvalId, promptIdx, testIdx },
          target,
        );
      },
    );
    const failedUploads = outcomes.filter((ok) => !ok).length;
    if (failedUploads) {
      logger.warn(
        `${failedUploads} of ${work.length} referenced media uploads failed. Some shared media may be unavailable.`,
      );
    }
  }
}
