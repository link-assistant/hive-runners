"""Collect npm latest tags for all locked packages, retaining baseline names."""
import json, pathlib, concurrent.futures, subprocess
paths = ['.', 'examples/universal-app', '.github/actions/artifact-transport']
names=set('npm bun deno node esbuild secretlint browser-commander playwright npm-check-updates'.split())
for path in paths:
    for k,v in json.load(open(path+'/package-lock.json'))['packages'].items():
        if k and not v.get('link'):
            names.add(v.get('name', k.split('node_modules/')[-1]))
out=pathlib.Path('/tmp/i35/npm.json')
result=json.loads(out.read_text()) if out.exists() else {}
def fetch(name):
    try:
        data=json.loads(subprocess.check_output(['curl','-fsSL','--retry','2','https://registry.npmjs.org/'+name+'/latest']))
        return name,data['version']
    except Exception:
        return name,None
with concurrent.futures.ThreadPoolExecutor(5) as pool:
    for name,v in pool.map(fetch,sorted(names-set(result))):
        if v:
            result[name]=v
            out.write_text(json.dumps(result,indent=2,sort_keys=True))
        else:
            print(name)
