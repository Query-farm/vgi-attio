"""Run all metadata and execution checks against an authenticated offline workspace."""
import os
from pathlib import Path
import subprocess
import sys

root = Path(__file__).resolve().parents[1]
env = {k:v for k,v in os.environ.items() if k not in {'ATTIO_API_TOKEN','ATTIO_API_URL'}}
mock = subprocess.Popen([sys.executable,str(root/'test/mock_api/server.py')],stdout=subprocess.PIPE,text=True,env={**env,'MOCK_API_TOKEN':'test-token'})
try:
    line=mock.stdout.readline().strip()
    if not line.startswith('PORT:'): raise RuntimeError('Attio fixture failed to start')
    url=f'http://127.0.0.1:{int(line[5:])}/v2'
    result=subprocess.run(sys.argv[1:],env={**env,'ATTIO_API_TOKEN':'test-token','ATTIO_API_URL':url},cwd=root)
    sys.exit(result.returncode)
finally:
    mock.terminate()
    try:mock.wait(timeout=5)
    except subprocess.TimeoutExpired:mock.kill();mock.wait()
