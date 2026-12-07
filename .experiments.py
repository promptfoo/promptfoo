"""Check the retained tests at each published tip, then change one behavior and rerun them."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

group=sys.argv[1]
data=json.loads(Path('.recipes.json').read_text())
heads=json.loads(Path('.heads.json').read_text())
combined=Path('.combined').read_text().strip() if Path('.combined').is_file() else ''
root=Path.cwd()
vitest=root/'node_modules/vitest/vitest.mjs'
report=Path(tempfile.gettempdir())/'selected-regressions.json'
os.environ.update(PROMPTFOO_PYTHON=sys.executable,NO_COLOR='1')

def git(*args):
    subprocess.run(['git', *args], check=True, stdout=subprocess.DEVNULL)

def check(test,pattern,changed):
    custom=isinstance(test,list)
    cwd=root
    if custom:
        cmd=test
    else:
        if test.startswith('src/app/'):
            cwd=root/'src/app'
        elif test.startswith('site/'):
            cwd=root/'site'
        file=(root/test).relative_to(cwd)
        cmd=['node',str(vitest),'run',str(file),'--bail=0','--maxWorkers=1','--testTimeout=25000','--reporter=json',f'--outputFile={report}']
        if pattern: cmd += ['-t',pattern]
    report.unlink(missing_ok=True)
    run=subprocess.run(cmd,cwd=cwd,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=180,encoding='utf8',errors='replace')
    if custom:
        print(run.stdout[-700:])
        if changed:
            assert run.returncode!=0 and re.search(pattern,run.stdout), 'expected failure missing'
        else:
            assert run.returncode==0, 'control failed'
        return None
    if not report.exists():
        raise RuntimeError(run.stdout[-700:])
    result=json.loads(report.read_text())
    executed=[]
    failures=[]
    for suite in result['testResults']:
        if not suite['assertionResults']:
            print(suite.get('message'))
        for ans in suite['assertionResults']:
            if ans['status'] in ('passed','failed'): executed.append(ans['fullName'])
            if ans['status']=='failed':
                failures.append(ans['fullName'])
                print(ans['fullName'],str(ans.get('failureMessages',[''])[0])[:600])
    assert executed, 'no cases ran'
    print(len(executed),'ran,',len(failures),'failed')
    if changed:
        assert failures and run.returncode==1, 'test missed the defect'
    else:
        assert not failures and not run.returncode, 'control failed'
    return sorted(executed)

rows=[]
errors=[]
for number,label,source,before,after,test,pattern in data[group]:
    tip=combined or heads[str(number)]
    print(f'::group::#{number} at {tip} — {label}',flush=True)
    try:
        git('checkout','-q','-f','--detach',tip)
        path=Path(source)
        s=path.read_text()
        assert before and s.count(before)==1 and before!=after, f'expected a unique match in {source}'
        print('Control',test,pattern)
        names=check(test,pattern,False)
        print('Experiment',source,before,'→',after)
        path.write_text(s.replace(before,after))
        assert names==check(test,pattern,True), 'different cases ran'
        desc=label.replace('|','\\|')
        rows.append(f'| #{number} | {tip[:12]} | {desc} |')
    except Exception as exc:
        print('::error::',number,exc)
        errors.append(number)
    print('::endgroup::',flush=True)
if 'GITHUB_STEP_SUMMARY' in os.environ:
    with open(os.environ['GITHUB_STEP_SUMMARY'],'a',encoding='utf-8') as dst:
        print("For each experiment the selected tests passed at the listed commit. After changing the behavior described below, at least one of those same tests failed. Each log group records the source edit and the failure.",file=dst)
        print('\n| PR | Commit | Deliberate change |\n| --- | --- | --- |',file=dst)
        print('\n'.join(rows),file=dst)
assert not errors,errors

