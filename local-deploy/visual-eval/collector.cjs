const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const storeMedia = require('./store-media.cjs');
const { createArtifactFiles, extractInlineDocument } = require('./artifact-files.cjs');

// Archive before Promptfoo removes copy_working_dir, then play the actual animation.
module.exports = async function collect(output, context) {
  const vars = context.vars || {};
  const tag = output && typeof output === 'object' ? output.agent : undefined;
  if (!tag || !vars.run_dir || !context.metadata?.workingDir) {
    throw new Error('Collector requires agent, run_dir and workingDir.');
  }
  const slug = (s) =>
    String(s)
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 70);
  const dir = path.join(
    vars.run_dir,
    'records',
    slug(vars.case_id) + '-r' + vars.trial + '-' + slug(tag) + '-' + randomUUID(),
  );
  await fs.mkdir(path.join(dir, 'frames'), { recursive: true });
  const manifest = {
    schema: 2,
    agent: tag,
    case_id: vars.case_id,
    trial: vars.trial,
    instruction: vars.instruction,
    created_at: new Date().toISOString(),
    status: 'error',
    directory: dir,
    frames: [],
    console_errors: [],
    page_errors: [],
    blocked_requests: [],
  };
  manifest.evaluationTarget = output.evaluationTarget;
  context.metadata.evaluationTarget = output.evaluationTarget;
  context.metadata.artifact_dir = dir;
  await fs.writeFile(path.join(dir, 'agent-reply.txt'), String(output.reply ?? ''), 'utf8');
  let browser, browserContext;
  try {
    const archiveOptions = {
      entry: vars.artifact_entry,
      maxFiles: vars.artifact_max_files,
      maxFileBytes: vars.artifact_max_file_bytes,
      maxTotalBytes: vars.artifact_max_total_bytes,
    };
    let files;
    manifest.source_root = context.metadata.workingDir;
    manifest.delivery_mode = 'workspace-file';
    try {
      files = await createArtifactFiles(
        context.metadata.workingDir,
        path.join(dir, 'submission'),
        archiveOptions,
      );
    } catch (error) {
      const inline =
        error.message === 'No HTML or SVG document was produced.' &&
        extractInlineDocument(output.reply);
      if (!inline) {
        throw error;
      }
      // Materialize a viewer artifact, not an agent-created workspace file.
      // The response and document bytes remain unchanged and are explicitly tagged.
      if (Buffer.byteLength(inline.content) > (archiveOptions.maxFileBytes || 2 * 1024 * 1024)) {
        throw new Error('Inline document exceeds the artifact file size limit');
      }
      const inlineRoot = path.join(dir, 'inline-source');
      await fs.mkdir(inlineRoot, { recursive: true });
      await fs.writeFile(path.join(inlineRoot, inline.entry), inline.content, { flag: 'wx' });
      files = await createArtifactFiles(inlineRoot, path.join(dir, 'submission'), {
        ...archiveOptions,
        entry: inline.entry,
      });
      manifest.delivery_mode = 'reply-code';
      manifest.inline_document_sha256 = createHash('sha256').update(inline.content).digest('hex');
    }
    context.metadata.artifactDelivery = manifest.delivery_mode;
    context.metadata.agentFileWritten = manifest.delivery_mode === 'workspace-file';
    const { sources, entry } = files;
    manifest.collection_policy = files.policy;
    manifest.archive_limits = files.limits;
    manifest.entry_candidates = files.candidates;
    manifest.source_files = [...sources.keys()];
    manifest.entry_path = path.join(dir, 'submission', entry);
    // This early checkpoint keeps the HTML and reply available if rendering fails.
    await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    let collectionFailure;
    const req = createRequire(path.join(vars.project_root, 'package.json'));
    const { chromium } = req('playwright');
    const profile = {
      viewport: { width: 1280, height: 900 },
      duration_s: 12,
      frame_times_s: [0.1, 0.5, 1.1, 1.8, 2.7, 3.9, 4.4, 5.5, 6.9, 8.3, 10.1, 11.9],
    };
    browser = await chromium.launch({ headless: true });
    manifest.renderer = { name: 'playwright-chromium', version: browser.version(), ...profile };
    browserContext = await browser.newContext({
      viewport: profile.viewport,
      deviceScaleFactor: 1,
      reducedMotion: 'no-preference',
      colorScheme: 'light',
      serviceWorkers: 'block',
      recordVideo: { dir: path.join(dir, 'recording'), size: profile.viewport },
    });
    await browserContext.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      let name;
      try {
        name = decodeURIComponent(url.pathname.slice(1));
      } catch {
        return route.abort();
      }
      if (url.origin === 'http://artifact.test') {
        try {
          const bytes = await files.load(name);
          manifest.source_files = [...sources.keys()];
          if (bytes) {
            return route.fulfill({
              body: bytes,
              contentType:
                {
                  '.html': 'text/html; charset=utf-8',
                  '.htm': 'text/html; charset=utf-8',
                  '.svg': 'image/svg+xml',
                  '.js': 'text/javascript',
                  '.mjs': 'text/javascript',
                  '.css': 'text/css',
                  '.png': 'image/png',
                  '.jpg': 'image/jpeg',
                  '.jpeg': 'image/jpeg',
                  '.json': 'application/json',
                  '.woff2': 'font/woff2',
                }[path.extname(name).toLowerCase()] || 'application/octet-stream',
            });
          }
        } catch (error) {
          collectionFailure = error;
        }
      }
      manifest.blocked_requests.push(route.request().url());
      return route.abort();
    });
    await browserContext.routeWebSocket('**/*', (socket) => socket.close());
    const page = await browserContext.newPage();
    page.on('pageerror', (error) => manifest.page_errors.push(String(error)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        manifest.console_errors.push(msg.text());
      }
    });
    page.on('dialog', (dialog) => dialog.dismiss());
    const video = page.video();
    await page.goto('http://artifact.test/' + entry, { waitUntil: 'load', timeout: 15000 });
    if (collectionFailure) {
      throw collectionFailure;
    }
    const baseline = await page.evaluate(() => performance.now());
    for (let i = 0; i < profile.frame_times_s.length; i++) {
      const target = profile.frame_times_s[i];
      const elapsed = await page.evaluate((start) => (performance.now() - start) / 1000, baseline);
      if (target > elapsed) {
        await page.waitForTimeout((target - elapsed) * 1000);
      }
      const actual = await page.evaluate((start) => (performance.now() - start) / 1000, baseline);
      const framePath = path.join(dir, 'frames', String(i).padStart(2, '0') + '.png');
      const bytes = await page.screenshot({ path: framePath, animations: 'allow', timeout: 15000 });
      manifest.frames.push({
        path: framePath,
        target_s: target,
        actual_s: Number(actual.toFixed(3)),
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
      if (collectionFailure) {
        throw collectionFailure;
      }
    }
    const elapsed = await page.evaluate((start) => (performance.now() - start) / 1000, baseline);
    if (elapsed < profile.duration_s) {
      await page.waitForTimeout((profile.duration_s - elapsed) * 1000);
    }
    await browserContext.close();
    browserContext = undefined;
    manifest.video_path = path.join(dir, 'playback.webm');
    await video.saveAs(manifest.video_path);
    await video.delete();
    await browser.close();
    browser = undefined;
    manifest.unique_frame_count = new Set(manifest.frames.map((f) => f.sha256)).size;
    manifest.motion_observed = manifest.unique_frame_count > 1;
    manifest.status = 'rendered';
    await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    context.metadata.video_path = manifest.video_path;
    context.metadata.motion_observed = manifest.motion_observed;
    const thumbnail = await storeMedia(
      vars.project_root,
      manifest.frames[1].path,
      'image/png',
      context.metadata.evaluationId,
      'image',
    );
    const videoUrl = await storeMedia(
      vars.project_root,
      manifest.video_path,
      'video/webm',
      context.metadata.evaluationId,
      'video',
    );
    context.metadata.artifactPreview = { thumbnail };
    context.metadata.htmlPreview = { html: sources.get(entry).toString('utf8'), title: entry };
    return {
      video: { url: videoUrl, thumbnail, format: 'webm', size: '1280x900' },
      artifact: {
        entry,
        frames: manifest.frames.length,
        motion_observed: manifest.motion_observed,
      },
    };
  } catch (error) {
    manifest.error = String(error.message || error);
    manifest.failure_stage = 'artifact-collection';
    context.metadata.collectionFailure = {
      stage: manifest.failure_stage,
      message: manifest.error,
      archive: dir,
    };
    await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    throw new Error('Artifact collection failed: ' + manifest.error + '. Archive: ' + dir);
  } finally {
    if (browserContext) {
      await browserContext.close().catch(() => {});
    }
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
};
