"""Stock DuckDB + real HTTP worker: concurrent writes, lost replies and interruption.
All data and credentials are disposable fixtures; never contacts live Attio.
"""
import concurrent.futures
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import urllib.request
import duckdb

ROOT = Path(__file__).resolve().parents[1]
HTTP_TOKEN = 'fixture-http-credential-not-for-production'
def literal(value): return "'" + str(value).replace("'", "''") + "'"
def json_request(url, body=None):
    data = None if body is None else json.dumps(body).encode()
    with urllib.request.urlopen(urllib.request.Request(url, data=data, headers={'Content-Type':'application/json'}), timeout=10) as r:
        return json.load(r)
def port(process):
    line=process.stdout.readline().strip()
    if not line.startswith('PORT:'): raise RuntimeError('Fixture/worker did not start: '+line)
    return int(line[5:])
def stop(process):
    if process and process.poll() is None:
        process.terminate()
        try: process.wait(timeout=5)
        except subprocess.TimeoutExpired: process.kill(); process.wait(timeout=5)

with tempfile.TemporaryDirectory(prefix='vgi-attio-hardening-') as tmp:
    env={k:v for k,v in os.environ.items() if not k.startswith(('ATTIO_', 'VGI_'))}
    env.update({'MOCK_API_TOKEN':'test-token','MOCK_API_FAULTS':'1','ATTIO_HTTP_TOKEN':HTTP_TOKEN,
                'VGI_SIGNING_KEY':'17'*32,'VGI_WORKER_SQLITE_PATH':str(Path(tmp)/'vgi.sqlite')})
    api=None; worker=None; con=None; passed=[]
    log=open(Path(tmp)/'worker.log','w+')
    try:
        api=subprocess.Popen([sys.executable,str(ROOT/'test/mock_api/server.py')],env=env,stdout=subprocess.PIPE,stderr=log,text=True)
        api_url=f'http://127.0.0.1:{port(api)}'
        def launch(http_port=0):
            p=subprocess.Popen([str(ROOT/'bin/vgi-attio-worker'),'--http','--port',str(http_port)],env=env,stdout=subprocess.PIPE,stderr=log,text=True)
            return p,port(p)
        worker,http_port=launch()
        location=f'http://127.0.0.1:{http_port}'
        extension_dir=str(Path(tmp)/'extensions')
        bootstrap=duckdb.connect(config={'extension_directory':extension_dir})
        bootstrap.execute("SET allow_extension_repositories='allowed'")
        bootstrap.execute("CREATE EXTENSION REPOSITORY IF NOT EXISTS query_farm WITH PREFIX 'https://duckdb-extensions.query.farm'")
        bootstrap.execute('INSTALL vgi FROM query_farm');bootstrap.close()
        def connect(token=HTTP_TOKEN):
            db=duckdb.connect(config={'extension_directory':extension_dir})
            try:
                db.execute("SET allow_extension_repositories='allowed'")
                db.execute("CREATE EXTENSION REPOSITORY IF NOT EXISTS query_farm WITH PREFIX 'https://duckdb-extensions.query.farm'")
                db.execute('LOAD vgi FROM query_farm')
                db.execute(f"ATTACH 'attio' AS crm (TYPE vgi, LOCATION {literal(location)}, bearer_token {literal(token)}, TOKEN 'test-token', API_URL {literal(api_url+'/v2')})")
                return db
            except Exception:db.close();raise
        con=connect()
        try: bad=connect('wrong-token');bad.close();raise AssertionError('Wrong HTTP token accepted')
        except duckdb.Error:passed.append('HTTP authentication rejects incorrect tokens')
        assert con.execute("SELECT strpos(options::VARCHAR,?) FROM duckdb_databases() WHERE database_name='crm'",[HTTP_TOKEN]).fetchone()==(0,)
        passed.append('HTTP and Attio credentials redacted')
        def control(mode='', **kwargs):json_request(api_url+'/_control',{'mode':mode,**kwargs})
        def writes():return json_request(api_url+'/_writes')['data']
        def count(prefix):return con.execute('SELECT count(*) FROM crm.objects.projects WHERE starts_with(name,?)',[prefix]).fetchone()[0]
        def await_write(previous):
            deadline=time.monotonic()+10
            while time.monotonic()<deadline:
                if len(writes())>previous:return
                time.sleep(.02)
            raise AssertionError('Timed out waiting for mutation')
        def concurrent_cycle(i):
            db=connect();prefix=f'concurrent-{i}-'
            try:
                assert db.execute('INSERT INTO crm.objects.projects (name) SELECT ? || i FROM range(40) t(i)',[prefix]).fetchone()==(40,)
                assert db.execute('UPDATE crm.objects.projects SET name=? WHERE starts_with(name,?)',[prefix+'updated',prefix]).fetchone()==(40,)
                assert db.execute('DELETE FROM crm.objects.projects WHERE starts_with(name,?)',[prefix]).fetchone()==(40,)
            finally:db.close()
        start=time.monotonic()
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:list(pool.map(concurrent_cycle, range(4)))
        assert count('concurrent-')==0
        passed.append('4 simultaneous SQL connections: 480 mutations, isolated execution state')
        concurrent_seconds=round(time.monotonic()-start,3)
        # Every unknown response must stop the statement; committed creates must
        # never be automatically replayed, including after an HTTP 503.
        for mode in ['drop_after_write','http_after_write']:
            control(mode,remaining=1)
            before=len(writes())
            try:
                con.execute('INSERT INTO crm.objects.projects (name) VALUES (?),(?)',[mode+'-first',mode+'-second'])
                raise AssertionError('Expected uncertain write failure')
            except duckdb.Error as exc:
                assert 'outcome unknown' in str(exc),str(exc)
            control()
            assert len(writes())==before+1
            assert count(mode)==1
            assert con.execute('DELETE FROM crm.objects.projects WHERE starts_with(name,?)',[mode]).fetchone()==(1,)
            passed.append(mode+': one commit, no replay, second row not dispatched')
        # Cancellation while the API has committed but has not responded.
        control('delay_after_write',remaining=1,delay_ms=1500)
        before=len(writes())
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            future=pool.submit(lambda:con.execute("INSERT INTO crm.objects.projects (name) SELECT 'cancel-'||i FROM range(20) t(i)").fetchall())
            await_write(before);con.interrupt()
            try:future.result(timeout=15);raise AssertionError('Expected SQL interruption')
            except duckdb.Error:pass
        time.sleep(1.7);control()
        # DuckDB's interrupt need not close the outstanding RPC. Its error is
        # an unknown outcome, not proof the remote statement stopped. Read back
        # and ensure each original row was attempted at most once.
        cancelled_rows=con.execute("SELECT name FROM crm.objects.projects WHERE starts_with(name,'cancel-')").fetchall()
        assert 1 <= len(cancelled_rows) <= 20
        assert len(set(cancelled_rows))==len(cancelled_rows)
        assert len(writes())==before+len(cancelled_rows)
        assert con.execute("DELETE FROM crm.objects.projects WHERE starts_with(name,'cancel-')").fetchone()==(len(cancelled_rows),)
        passed.append(f'SQL interruption reconciled by readback: {len(cancelled_rows)} commits, no duplicate replay')
        # Kill the actual serving process mid-write, restart against the same
        # state store, and prove that reconnecting does not replay failed SQL.
        control('delay_after_write',remaining=1,delay_ms=1500)
        before=len(writes())
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            future=pool.submit(lambda:con.execute("INSERT INTO crm.objects.projects (name) SELECT 'crash-'||i FROM range(20) t(i)").fetchall())
            await_write(before);worker.kill();worker.wait(timeout=5)
            try:future.result(timeout=15);raise AssertionError('Expected worker failure')
            except duckdb.Error:pass
        con.close();con=None
        time.sleep(1.7);control()
        worker,http_port=launch(http_port)
        con=connect()
        assert len(writes())==before+1
        assert count('crash-')==1
        assert con.execute("DELETE FROM crm.objects.projects WHERE starts_with(name,'crash-')").fetchone()==(1,)
        passed.append('Worker kill/restart reports failure and does not replay partially committed SQL')
        assert count('')==0
        print(json.dumps({'engine':'stock DuckDB '+duckdb.__version__, 'checks_passed':passed,
                          'concurrent_480_mutations_seconds':concurrent_seconds, 'fixture_only':True},indent=2))
    except Exception:
        log.flush();log.seek(0);print(log.read()[-10000:],file=sys.stderr)
        raise
    finally:
        if con is not None:con.close()
        stop(worker);stop(api);log.close()
