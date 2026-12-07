"""Exercise each PR's checked-in tests with its own product code and its target's."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

manifest = json.loads(Path('.portability.json').read_text())
combined=Path('.combined').read_text().strip() if Path('.combined').is_file() else ''
cases = {
    '12927': ('test/util/config/envReload.test.ts', 'loads standalone assertions against model outputs from an absolute path'),
    '12928': ('test/commands/validate.pathDiagnostics.test.ts',),
    '12929': ('test/assertions/fileGraders.test.ts',),
    '12930': ('test/providers/elevenlabs/alignment/upload.test.ts',),
    '12931': ('test/prompts/processors/pythonContext.test.ts',),
    '12933': ('test/commands/mcp/tools/generateDataset.paths.test.ts',),
    '12936': ('test/scripts/styleChangedFiles.test.ts',),
    '12949': ('test/python/worker.transfer.test.ts',),
    '12953': ('test/util/absoluteScriptPaths.test.ts',),
    '12956': ('test/providers/openai/chatStreamCache.test.ts',),
    '12977': ('test/providers/http-tls.test.ts', 'PFX'),
}
windows = sys.platform == 'win32'
windows_only = {'12929','12930','12933','12953'}
if windows:
    folder = Path('C:/test-fixtures')
    folder.mkdir(exist_ok=True)
    os.environ.update(TEMP=str(folder),TMP=str(folder))
os.environ['PROMPTFOO_PYTHON'] = sys.executable
report = Path(tempfile.gettempdir()) / 'vitest-portability-report.json'

def git(*args):
    subprocess.run(['git', *args], check=True, stdout=subprocess.DEVNULL)

def run(n, original=False):
    file, *pattern = cases[n]
    args = ['node','node_modules/vitest/vitest.mjs','run',file,'--bail=0','--testTimeout=25000','--reporter=json',f'--outputFile={report}']
    if pattern:
        args += ['-t', pattern[0]]
    report.unlink(missing_ok=True)
    proc = subprocess.run(args, capture_output=True, timeout=180)
    if not report.exists():
        raise RuntimeError(proc.stderr.decode('utf-8','replace'))
    data = json.loads(report.read_text(encoding='utf-8'))
    passed, failed = data['numPassedTests'], data['numFailedTests']
    print('Target source' if original else 'Reviewed source', passed, 'passed,', failed, 'failed')
    if failed or not passed:
        for suite in data['testResults']:
            if not suite['assertionResults']:
                print(suite.get('message'))
            for test in suite['assertionResults']:
                if test['status'] == 'failed':
                    print(test['fullName'], *[x[:450] for x in test['failureMessages']])
    if original:
        assert failed > 0 and proc.returncode == 1, 'old behavior survived'
    else:
        assert passed > 0 and not failed and not proc.returncode, 'baseline failed'
    return passed,failed

rows = []
errors = []
for n in cases:
    if not windows and n in windows_only:
        continue
    base,tip = manifest[n]
    print(f'::group::PR #{n} at {tip} against {base}', flush=True)
    try:
        git('checkout','-q','-f','--detach',combined or tip)
        before, _ = run(n)
        if n == '12929':
            # Isolate the original data reader from the separate script dispatch bug.
            path=Path('src/assertions/utils.ts')
            text=path.read_text(encoding='utf-8')
            assert 'localFilePath(fileRef)' in text
            path.write_text(text.replace('localFilePath(fileRef)', "fileRef.slice('file://'.length)"),encoding='utf-8')
            passed, failed = run(n, original=True)
            assert failed == 1 and passed == before - 1
        if n == '12936':
            # The script first appears in this PR. Omit the first full batch to reproduce data loss.
            path=Path('scripts/styleChangedFiles.ts')
            text=path.read_text(encoding='utf-8')
            assert '      write(batch);' in text
            path.write_text(text.replace('      write(batch);','',1),encoding='utf-8')
        else:
            source=base
            if combined:
                # Reverse the individual PR in the combined tree. Keep all final tests.
                result=subprocess.check_output(['git','merge-tree','--write-tree','--merge-base='+tip,combined,base],text=True)
                source=result.splitlines()[0]
            git('restore','--source='+source,'--worktree','--','src')
        passed, failed = run(n, original=True)
        assert passed + failed == before, 'collection changed'
        rows.append(f'| #{n} | {tip[:12]} | {base[:12]} | {before} | {failed} |')
    except Exception as exc:
        print('::error::', n,exc)
        errors.append(n)
    print('::endgroup::', flush=True)
if 'GITHUB_STEP_SUMMARY' in os.environ:
    with open(os.environ['GITHUB_STEP_SUMMARY'],'a',encoding='utf-8') as summary:
        if combined:
            print(f"The tests passed on combined commit {combined}. We reran them after reversing each PR's product changes in that source tree. For #12936 the experiment skips the first full formatter batch.",file=summary)
        else:
            print("Each row uses the same test on both commits. For #12936 the experiment skips the first full formatter batch.",file=summary)
        print("\n| PR | Reviewed commit | Target commit | Cases passing | Cases detecting the defect |\n| --- | --- | --- | ---: | ---: |",file=summary)
        print('\n'.join(rows),file=summary)
assert not errors, errors

