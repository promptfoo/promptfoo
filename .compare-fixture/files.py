"""Render each PR from the precise Git trees in its review manifest."""
import os,subprocess
from urllib.parse import quote
url='https://github.com/promptfoo/promptfoo'
repo=os.getenv('REVIEW_SUBJECT','../repo.git')
def git(*args):
    return subprocess.check_output(['git','-C',repo,*args])
def diff(base,head):
    entries=[]
    for item in git('diff','--no-renames','--numstat','-z',base,head).decode().split('\0'):
        if not item:continue
        a,d,path=item.split('\t',2)
        entries.append(dict(path=path,added=0 if a=='-' else int(a),removed=0 if d=='-' else int(d)))
    steps=git('diff','--no-renames','--raw','--abbrev=40','-z',base,head).decode().rstrip('\0').split('\0')
    assert len(steps)==len(entries)*2
    for i,item in enumerate(entries):
        metadata,name=steps[i*2:i*2+2]
        assert name==item['path']
        m1,m2,s1,s2,action=metadata[1:].split(' ')
        item.update(action=action,before=dict(mode=m1,blob=s1) if action!='A' else None,after=dict(mode=m2,blob=s2) if action!='D' else None)
    return entries
def source(sha,path):
    return url+'/blob/'+sha+'/'+quote(path,safe='/')
def table(base,head,entries):
    lines=[f"| File | Before (`{base[:10]}`) | After (`{head[:10]}`) |",'| --- | --- | --- |']
    for entry in entries:
        path=entry['path']
        before='Added' if not entry['before'] else '[Open]('+source(base,path)+')'
        after='Removed' if not entry['after'] else '[Open]('+source(head,path)+')'
        lines.append(f'| `{path}` | {before} | {after} |')
    return '\n'.join(lines)

