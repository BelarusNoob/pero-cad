"""Check Go entitlement and the default model using the deployment's own network and key."""
import json
import os
import sys
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

def get(endpoint, key=None):
    headers={'User-Agent':'pero-cad-release/1.0'}
    if key: headers['Authorization']='Bearer '+key
    try:
        with urlopen(Request('https://opencode.ai/inference/go/v1/'+endpoint,headers=headers),timeout=25) as response:
            return json.load(response)
    except HTTPError as error:
        raise SystemExit(f'OpenCode {endpoint}: HTTP {error.code}') from None

def main():
    key=os.environ.get('OPENCODE_GO_API_KEY')
    if not key:
        key=Path('/opt/pero-cad/secrets/go.env').read_text().strip().removeprefix('OPENCODE_GO_API_KEY=')
    if not key: raise SystemExit('Server key missing')
    quota=get('usage',key).get('usage',{})
    state={name:value.get('status') for name,value in quota.items() if isinstance(value,dict)}
    model=next((v for v in get('models')['data'] if v.get('id')=='glm-5.3-flash'),None)
    if not model or not {'image/png','image/jpeg'}.issubset(model.get('modalities',{}).get('input',[])):
        raise SystemExit('GLM-5.3-Flash with JPEG/PNG input is unavailable')
    print(json.dumps({'model':model['id'],'limits':model.get('limit',{}),'allowance':state},ensure_ascii=False))
    if not state or any(v!='ok' for v in state.values()): sys.exit('OpenCode allowance is unavailable')
if __name__=='__main__':
    main()
