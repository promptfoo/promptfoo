"""Build a reproducible review bundle for each published PR and apply its patch to the target tree."""
import hashlib,json,os,subprocess,sys,tempfile
from pathlib import Path
import files

def replay(base,head,patch):
    with tempfile.TemporaryDirectory() as temp:
        env=dict(os.environ,GIT_INDEX_FILE=temp+'/index')
        def git(*args,input=None):
            return subprocess.check_output(['git','-C',files.repo,*args],input=input,env=env)
        git('read-tree',base)
        git('apply','--cached','--binary','--whitespace=nowarn','-',input=patch)
        tree=git('write-tree').decode().strip()
    assert tree==files.git('rev-parse',head+'^{tree}').decode().strip()
    return tree

def build(n,entry):
    base,head=entry['base'],entry['sha']
    out=Path('bundles')/('pr-'+n)
    out.mkdir(parents=True)
    patch=files.git('diff','--binary','--full-index','--no-renames',base,head)
    tree=replay(base,head,patch)
    entries=files.diff(base,head)
    (out/'review.patch').write_bytes(patch)
    with subprocess.Popen(['git','-C',files.repo,'cat-file','--batch'],stdin=subprocess.PIPE,stdout=subprocess.PIPE) as cat:
        for meta in entries:
            path=Path(meta['path'])
            assert not path.is_absolute() and '..' not in path.parts
            for side in ('before','after'):
                if not meta[side]:continue
                blob=meta[side]['blob']
                cat.stdin.write(blob.encode()+b'\n')
                cat.stdin.flush()
                oid,kind,size=cat.stdout.readline().decode().split()
                assert oid==blob and kind=='blob'
                content=cat.stdout.read(int(size))
                assert cat.stdout.read(1)==b'\n'
                dest=out/side/path
                dest.parent.mkdir(parents=True,exist_ok=True)
                dest.write_bytes(content)
                actual=dest.read_bytes()
                assert hashlib.sha1(f'blob {len(actual)}\0'.encode()+actual).hexdigest()==blob
        cat.stdin.close()
    payload=dict(pr=int(n),base=base,head=head,tree=tree,files=entries,patch_sha256=hashlib.sha256(patch).hexdigest())
    (out/'manifest.json').write_text(json.dumps(payload,indent=2)+'\n')
    count=len(entries)
    markdown=(f'## PR #{n}\n\n'
              f'The patch covers all {count} changed paths from `{base}` to `{head}`. Applying it to the target reproduced tree `{tree}`. Each file in `before` and `after` has the Git blob ID recorded in `manifest.json`.\n\n'
              +files.table(base,head,entries)+'\n')
    (out/'README.md').write_text(markdown)
    if summary:=os.getenv('GITHUB_STEP_SUMMARY'):
        with Path(summary).open('a') as f:f.write(markdown+'\n')
    print(n,count,'verified',tree,flush=True)

if __name__=='__main__':
    folder=Path(__file__).resolve().parent
    manifest=json.loads((folder/'snapshots.json').read_text())
    numbers=sys.argv[1:] or list(manifest)
    if os.getenv('GITHUB_ACTIONS')=='true':
        files.repo='subjects'
        subprocess.run(['git','init','--bare','--quiet',files.repo],check=True)
        refs=sorted(set(manifest[n][side] for n in numbers for side in ['base','sha']))
        assert all(len(s)==40 and int(s,16) for s in refs)
        files.git('fetch','--no-tags','--quiet','--depth=1',files.url+'.git',*refs)
    for n in numbers:build(n,manifest[n])

