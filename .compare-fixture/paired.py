"""Run the suites touched by one PR at the two commits in its patch replay."""
import collections
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import archive
import files

folder=Path(__file__).resolve().parent
number=sys.argv[1]
record=json.loads((folder/'snapshots.json').read_text())[number]
refs=dict(before=record['base'],after=record['sha'])
workdir=Path.cwd()
temp=Path(os.environ['RUNNER_TEMP'])
report=temp/'bundles'/('pr-'+number)
files.repo=str(workdir)

def invoke(*args,cwd=None):
    command=[str(a) for a in args]
    print('+',' '.join(command),flush=True)
    return subprocess.run(command,cwd=cwd or workdir).returncode

def classify(path):
    if path.endswith(('.browser.ts','.browser.tsx','.browser.test.tsx','.browser.test.ts')):return 'browser'
    if path.endswith('.integration.test.ts'):return 'integration'
    if path.endswith('_test.go'):return 'go'
    if path.startswith('examples/') and path.endswith('.py') and (Path(path).name.startswith('test_') or path.endswith('_test.py')):return 'python'
    if path.startswith('.github/scripts/test_') and path.endswith('.py'):return 'python'
    if path.startswith('src/python/') and path.endswith('_test.py'):return 'python'
    if not path.endswith(('.test.ts','.test.tsx','.spec.ts','.spec.tsx','.test.js','.test.mjs')):return None
    if path.startswith('src/app/'):return 'app'
    if path.startswith('site/'):return 'site'
    if path.startswith('test/smoke/'):return 'smoke'
    if path.startswith('test/'):return 'unit'
    return None

def run_vitest(kind,paths,side,dest):
    cwd=workdir
    options=[]
    if kind in ('app','browser'):cwd=workdir/'src/app'
    if kind=='site':cwd=workdir/'site'
    if kind in ('browser','integration','smoke'):options+=['--config',f'vitest.{kind}.config.ts']
    selected=[os.path.relpath(p,cwd) for p in paths]
    raw=temp/f'{side}-{kind}-raw.json'
    worker_count=1 if kind=='browser' else 2
    cmd=['node',workdir/'node_modules/vitest/vitest.mjs','run',*options,'--maxWorkers='+str(worker_count),'--bail=0','--sequence.shuffle','--sequence.seed=54421','--reporter=json','--outputFile='+str(raw),*selected]
    status=invoke(*cmd,cwd=cwd)
    if kind=='browser' and status and raw.exists() and json.loads(raw.read_text()).get('numTotalTests')==0:
        print('Retry after browser module optimization',flush=True)
        status=invoke(*cmd,cwd=cwd)
    data=json.loads(raw.read_text())
    results=[]
    for suite in data['testResults']:
        name=Path(suite['name']).as_posix().split(workdir.as_posix()+'/')[-1]
        if name not in paths:
            name=next((p for p in paths if name.endswith('/'+p) or (kind=='browser' and name.endswith(p.removeprefix('src/app/')))),name)
        tests=[{'name':t['fullName'],'status':t['status']} for t in suite['assertionResults']]
        results.append(dict(path=name,status=suite['status'],tests=tests))
        if suite['status']=='failed':
            print('Failed suite',name,suite.get('message','')[:500])
        for t in suite['assertionResults']:
            if t['status']=='failed':print('Failed case',name,t['fullName'],str(t.get('failureMessages',''))[:350],flush=True)
    dest.write_text(json.dumps(results,indent=2))
    names={r['path'] for r in results}
    missing=sorted(set(paths)-names)
    return dict(files=len(results),passed=data['numPassedTests'],failed=data['numFailedTests'],skipped=data['numPendingTests'],missing=missing,status=status)

def run_go(paths,dest):
    roots=set()
    for p in paths:
        roots.add(next(d for d in Path(p).parents if (d/'go.mod').exists()))
    cases=[]
    status=0
    for cwd in sorted(roots):
        result=subprocess.run(['go','test','-json','./...'],cwd=cwd,stdout=subprocess.PIPE,text=True)
        status=max(status,result.returncode)
        for line in result.stdout.splitlines():
            row=json.loads(line)
            if 'Test' in row and row['Action'] in ('pass','fail','skip'):
                cases.append(dict(name=row['Test'],status=row['Action']))
    dest.write_text(json.dumps(cases,indent=2))
    totals=collections.Counter(t['status'] for t in cases)
    return dict(files=len(paths),passed=totals['pass'],failed=totals['fail'],skipped=totals['skip'],missing=[],status=status)

def example_interpreter(folder):
    req=workdir/'examples'/folder/'requirements.txt'
    if not req.is_file():return 'python3'
    venv=temp/'runtimes'/folder
    exe=venv/'bin/python'
    if not exe.is_file():
        assert invoke('python3','-m','venv',venv)==0
        assert invoke(exe,'-m','pip','install','--no-cache-dir','-q','-r',req)==0
        assert invoke(exe,'-m','pip','check')==0
    return str(exe)

def prepare_examples(paths):
    folders=sorted({p.split('/')[1] for p in paths if p.startswith('examples/')})
    if not folders:return {}
    import concurrent.futures
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        interpreters=dict(zip(folders,pool.map(example_interpreter,folders)))
    assert invoke('npx','tsdown')==0
    assert invoke('npm','run','postbuild')==0
    return interpreters

def run_python(paths,dest):
    all_tests=[]
    interpreters=prepare_examples(paths)
    status=0
    for p in paths:
        path=Path(p)
        exe=interpreters.get(path.parts[1],'python3')
        result=subprocess.run([exe,'-m','unittest','-v',path.name],cwd=path.parent,capture_output=True,text=True)
        print(p,result.returncode,flush=True)
        status=max(status,result.returncode)
        passed=re.findall(r'\b(test\w*) \(([^)]+)\).*?(?:\.\.\. )?(ok|skipped\b[^\n]*|FAIL|ERROR)\s*$',result.stderr,re.S|re.M)
        if result.returncode:print(result.stderr[-1200:])
        expected=re.search(r'Ran (\d+) tests? in ',result.stderr)
        if not expected or len(passed)!=int(expected[1]):
            raise ValueError('Missing unittest results for '+p+' '+result.stderr[:350])
        all_tests.extend(dict(path=p,name=full,status=state.split()[0]) for name,full,state in passed)
    dest.write_text(json.dumps(all_tests,indent=2))
    counts=collections.Counter(t['status'] for t in all_tests)
    return dict(files=len(paths),passed=counts['ok'],failed=counts['FAIL']+counts['ERROR'],skipped=counts['skipped'],missing=[],status=status)

def main():
    files.git('fetch','--depth=1','--quiet','--no-tags','origin',*refs.values())
    lock=files.git('rev-parse','HEAD:package-lock.json')
    for sha in refs.values():assert lock==files.git('rev-parse',sha+':package-lock.json')
    api='GITHUB_STEP_SUMMARY'
    summary=os.environ.pop(api)
    os.chdir(temp)
    archive.build(number,record)
    os.chdir(workdir)
    os.environ[api]=summary
    inventory=files.diff(*refs.values())
    touched=[f['path'] for f in inventory]
    if any(classify(path)=='browser' for path in touched):
        assert invoke('node','node_modules/playwright/cli.js','install','--with-deps','chromium')==0
    if number=='12959':
        assert invoke('sudo','apt-get','update','-qq')==0
        assert invoke('sudo','apt-get','install','--no-install-recommends','-y','ffmpeg','fonts-dejavu-core')==0
        filters=subprocess.check_output(['ffmpeg','-filters'],text=True)
        assert 'drawtext' in filters
    if number=='12884':
        assert invoke('npm','run','ensure-stats',cwd=workdir/'site')==0
    if number=='12886':
        assert invoke('npm','ci','--prefix','code-scan-action','--ignore-scripts','--no-audit','--no-fund')==0
    all_results=[]
    for side,sha in refs.items():
        files.git('checkout','--quiet','--detach','--force',sha)
        for path in ('node_modules/.vite','src/app/node_modules/.vite','site/node_modules/.vite'):
            shutil.rmtree(path,ignore_errors=True)
        os.environ['npm_package_version']=json.loads(Path('package.json').read_text())['version']
        groups=collections.defaultdict(list)
        for path in touched:
            kind=classify(path)
            if kind and Path(path).exists():groups[kind].append(path)
        for kind,paths in groups.items():
            dest=report/f'{side}-{kind}.json'
            if kind=='go':stat=run_go(paths,dest)
            elif kind=='python':stat=run_python(paths,dest)
            else:stat=run_vitest(kind,paths,side,dest)
            info=dict(n=number,version=side,sha=sha,kind=kind,expected=len(paths),**stat)
            print('PAIR_RESULT '+json.dumps(info),flush=True)
            all_results.append(info)
    lines=['## Affected suites', '', 'Vitest runs the changed suites in shuffled order with seed `54421`. The archive includes test names and results, the full patch and the source files from each commit. Files added in the PR run at its head, and deleted files run at its target.', '', '| Commit | Suite | Files | Passed | Failed | Skipped |','| --- | --- | ---: | ---: | ---: | ---: |']
    for item in all_results:
        lines.append('| '+ ' | '.join(str(item[k])[:10] for k in ('sha','kind','files','passed','failed','skipped'))+' |')
    content='\n'.join(lines)+'\n\n'+(report/'README.md').read_text()
    (report/'counts.json').write_text(json.dumps(all_results,indent=2))
    (report/'README.md').write_text(content)
    with Path(summary).open('a') as f:f.write(content)
    assert all(item['status']==0 and not item['missing'] and not item['failed'] for item in all_results)

if __name__=='__main__':main()

