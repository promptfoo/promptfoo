"""Download, verify and combine the independently produced PR archives."""
import collections
import concurrent.futures
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile

url = 'https://github.com/promptfoo/promptfoo'
directory = Path(__file__).resolve().parent

def git(repo, *args, stdin=None, index=None):
    env = dict(os.environ)
    if index:
        env['GIT_INDEX_FILE'] = str(index)
    return subprocess.check_output(['git', '-C', str(repo), *args], input=stdin, env=env)

def download(artifact, cache):
    ident = int(artifact['url'].split('/')[-1])
    path = cache / f'{ident}.zip'
    if path.exists():
        raw = path.read_bytes()
    else:
        for attempt in range(3):
            try:
                raw = subprocess.check_output(['gh','api',f'repos/promptfoo/promptfoo/actions/artifacts/{ident}/zip'], timeout=75)
                break
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
                if attempt == 2:
                    raise
                time.sleep(3)
    assert len(raw) == artifact['bytes']
    sha = hashlib.sha256(raw).hexdigest()
    assert 'sha256:' + sha == artifact['sha256'], ident
    if not path.exists():
        path.write_bytes(raw)
    return zipfile.ZipFile(io.BytesIO(raw))

def check_patch(repo, r, z):
    base, head = r['base'], r['head']
    patch = z.read('review.patch')
    with tempfile.TemporaryDirectory() as temp:
        index = Path(temp) / 'index'
        git(repo, 'read-tree', base, index=index)
        git(repo, 'apply', '--cached', '--binary', '--whitespace=nowarn', '-', stdin=patch, index=index)
        tree = git(repo, 'write-tree', index=index).decode().strip()
    assert tree == r['tree'] == git(repo, 'rev-parse', head+'^{tree}').decode().strip()
    return hashlib.sha256(patch).hexdigest()

def check_sources(repo, r, files, z):
    args = ('--no-renames', '-z', r['base'], r['head'])
    raw = git(repo, 'diff', '--raw', '--no-abbrev', *args).decode().rstrip('\0').split('\0')
    counts = git(repo, 'diff', '--numstat', *args).decode().rstrip('\0').split('\0')
    assert len(counts) == len(files) and len(raw) == len(files) * 2
    totals = collections.Counter()
    expected = set()
    for i, file in enumerate(files):
        change, name = raw[2*i:2*i+2]
        add, delete, numstat_name = counts[i].split('\t', 2)
        assert file['path'] == name == numstat_name
        for field, value in [('added', add), ('removed', delete)]:
            size = 0 if value == '-' else int(value)
            assert file[field] == size
            totals[field] += size
        before_mode, after_mode, before, after, action = change[1:].split()
        assert file['action'] == action
        for side, mode, blob in [('before', before_mode, before), ('after', after_mode, after)]:
            if mode == '000000':
                assert file[side] is None
                continue
            assert file[side] == dict(mode=mode, blob=blob)
            path = side + '/' + file['path']
            content = z.read(path)
            digest = hashlib.sha1(f'blob {len(content)}\0'.encode() + content).hexdigest()
            assert digest == blob, path
            expected.add(path)
    totals['net'] = totals['added'] - totals['removed']
    assert dict(totals) == r['lines']
    names = {p for p in z.namelist() if p.startswith(('before/','after/')) and not p.endswith('/')}
    assert expected == names
    return len(names)

def check_counts(r, z):
    rows = json.loads(z.read('counts.json'))
    assert rows == r['suites']
    totals = collections.Counter()
    for row in rows:
        side, kind = row['version'], row['kind']
        assert row['sha'] == r['base' if side == 'before' else 'head']
        assert row['status'] == 0 and not row['missing'] and not row['failed']
        assert row['files'] == row['expected']
        cases = json.loads(z.read(f'{side}-{kind}.json'))
        if kind not in ('go','python'):
            assert len(cases) == row['files']
            cases = [case for f in cases for case in f['tests']]
        statuses = collections.Counter(c['status'] for c in cases)
        passed = sum(statuses[x] for x in ('passed','pass','ok'))
        skipped = sum(statuses[x] for x in ('skipped','skip','pending','todo'))
        assert passed == row['passed'] and skipped == row['skipped'], (r['number'],kind,statuses,row)
        assert passed + skipped == len(cases)
        for field in ('files','passed','skipped'):
            totals[side+'_'+field] += row[field]
    return totals

def inspect(repo, r, cache, destination):
    number = r['number']
    with download(r['download'], cache) as z:
        patch = check_patch(repo, r, z)
        manifest = json.loads(z.read('manifest.json'))
        for k in ('base','head','tree'):
            assert manifest[k] == r[k]
        assert manifest['patch_sha256'] == patch
        assert len(manifest['files']) == r['paths']
        sources = check_sources(repo, r, manifest['files'], z)
        stats = check_counts(r, z)
        stats['paths'] = r['paths']
        stats['blobs'] = sources
        stats['archives'] = 1
        folder = destination / f'pr-{number}'
        for member in z.namelist():
            path = Path(member)
            assert not path.is_absolute() and '..' not in path.parts
            if not member.endswith('/'):
                p = folder / path
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(z.read(member))
        (folder / 'review.json').write_text(json.dumps(r, indent=2, ensure_ascii=False)+'\n')
        print(f'#{number} at {r["head"][:10]} verified {r["paths"]} changed files, {sources} source blobs and {stats["before_passed"]} → {stats["after_passed"]} passing cases.', flush=True)
        return stats

def run(source, destination, cache, local_repo=None):
    data = json.loads((source / 'index.json').read_text())
    entries = data['pull_requests']
    cache.mkdir(exist_ok=True,parents=True)
    destination.mkdir(exist_ok=True,parents=True)
    if local_repo is not None:
        repo = local_repo
    else:
        repo = cache / 'subjects.git'
        pins = sorted({e[side] for e in entries for side in ('base','head')})
        assert all(len(pin)==40 and int(pin,16) for pin in pins)
        subprocess.run(['git','init','--bare','--quiet',str(repo)],check=True)
        git(repo,'fetch','--depth=1','--no-tags','--quiet',url+'.git',*pins)
    results = collections.Counter()
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        for stats in pool.map(lambda r: inspect(repo,r,cache,destination), entries):
            results.update(stats)
    assert results['archives'] == len(entries)
    print('Results',json.dumps(results))
    shutil.copyfile(source / 'build.py',destination / 'build.py')
    shutil.copyfile(source / 'index.json',destination / 'index.json')
    (destination / 'totals.json').write_text(json.dumps(results,indent=2)+'\n')
    index = (source / 'README.md').read_text()
    if output := os.getenv('GITHUB_STEP_SUMMARY'):
        base_url = url+'/blob/'+os.environ['GITHUB_SHA']+'/scripts/test-review-index/'
        public = index.replace('](files/',']('+base_url+'files/').replace('](index.json)',']('+base_url+'index.json)').replace('](build.py)',']('+base_url+'build.py)')
        with Path(output).open('a') as f:
            f.write(public)
    for r in entries:
        name = 'pr-'+str(r['number'])
        file = name+'/README.md'
        if local_repo is None:
            assert (source/'files'/(name+'.md')).read_text() == (destination/file).read_text()
        index = index.replace('[Files](files/'+name+'.md)', '[Open locally]('+file+')')
    (destination / 'README.md').write_text(index)

if __name__=='__main__':
    if '--local' in sys.argv:
        root=directory/'catalog-check'
        run(root,root/'bundles',root/'cache',local_repo=directory.parent/'repo.git')
    else:
        temp=Path(os.environ['RUNNER_TEMP'])
        run(directory,temp/'review-index',temp/'archive-cache')

