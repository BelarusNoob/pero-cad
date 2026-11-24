"""Initialize a new single-tenant installation once. Existing credentials are never replaced."""
import os
from pathlib import Path
import secrets
import socket

if os.geteuid() != 0 or socket.gethostname() != 'pero-cad':
    raise SystemExit('Run inside CT115 pero-cad as root.')
root = Path('/opt/pero-cad')
folder = root / 'secrets'
os.umask(0o077)
for path in (root, folder, root/'state', root/'reports'):
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
(root/'textures').mkdir(exist_ok=True)
(root/'textures').chmod(0o755)
names = ['db.env','web.env','opencode.env','engineer.invite','acceptance.invite']
if all((folder/name).is_file() for name in names):
    print('Existing installation credentials retained.')
    raise SystemExit(0)
if any((folder/name).exists() for name in names):
    raise SystemExit('Partial secret initialization. Recover the existing files before continuing.')
db = secrets.token_hex(32)
server = secrets.token_hex(32)
engineer,acceptance = (secrets.token_hex(32) for _ in range(2))
def save(name, text):
    with (folder/name).open('x') as stream:
        stream.write(text+'\n')
save('db.env',f'POSTGRES_DB=pero_cad\nPOSTGRES_USER=pero\nPOSTGRES_PASSWORD={db}')
save('opencode.env',f'OPENCODE_SERVER_USERNAME=pero\nOPENCODE_SERVER_PASSWORD={server}\nOPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX=9007199254740991')
save('web.env','\n'.join([
    'POSTGRES_HOST=postgres','POSTGRES_PORT=5432','POSTGRES_DB=pero_cad','POSTGRES_USER=pero',f'POSTGRES_PASSWORD={db}',
    'API_HOST=0.0.0.0','API_PORT=8787','PUBLIC_API_URL=https://cad.peromebel.by','BAZIS_WEB_SESSION_SECURE=1','WEB_DEMO_ENABLED=0',
    'BAZIS_WEB_INVITES=engineer:'+engineer+',acceptance:'+acceptance,'MASTER_KEY='+secrets.token_hex(32),
    'ADMIN_USERNAME=release-admin','ADMIN_PASSWORD='+secrets.token_hex(32),
    'PERO_OPENCODE_URL=http://opencode:4096','PERO_OPENCODE_USERNAME=pero','PERO_OPENCODE_PASSWORD='+server,
    'PERO_TEXTURE_DIR=/catalog/textures','OPENCODE_GO_REASONING_EFFORT=max','BAZIS_B3D_EXPORTER=/usr/local/bin/pero-b3d-export',
]))
save('engineer.invite',engineer)
save('acceptance.invite',acceptance)
print('New private service credentials and two invitations created.')
