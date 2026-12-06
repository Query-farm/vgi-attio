"""Explicit live SQL write test: modifies only one record created by this run."""
import getpass
import json
import os
from pathlib import Path
import shlex
import sys
import tempfile
import urllib.error
import urllib.request
import uuid
import duckdb

ROOT = Path(__file__).resolve().parents[1]
os.environ.pop('ATTIO_API_TOKEN', None)
os.environ.pop('ATTIO_API_URL', None)
key = getpass.getpass('Attio token (hidden): ')
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs): return None
opener = urllib.request.build_opener(NoRedirect)

def api(method, path, data=None):
    body = None if data is None else json.dumps(data).encode()
    req = urllib.request.Request('https://api.attio.com/v2'+path, data=body, method=method,
        headers={'Authorization':'Bearer '+key, 'Accept':'application/json','Content-Type':'application/json'})
    try:
        with opener.open(req, timeout=30) as response:
            raw=response.read()
            return response.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as exc:
        raw=exc.read()
        try: payload=json.loads(raw)
        except Exception: payload={}
        return exc.code,payload

def require(status, response, phase):
    if not 200 <= status < 300:
        raise RuntimeError(f'{phase}: HTTP {status}, code={response.get("code","upstream_error")}')
def emit(value): print(json.dumps(value), flush=True)
def literal(value): return "'"+str(value).replace("'","''")+"'"

label = 'VGI temporary SQL write verification '+str(uuid.uuid4())
updated = label+' updated'
record_id = None
created_attempted = False
cleaned = False
con = None
success = False
try:
    with tempfile.TemporaryDirectory(prefix='vgi-attio-live-write-') as tmp:
        con=duckdb.connect(config={'extension_directory':tmp})
        con.execute("SET allow_extension_repositories = 'allowed'")
        con.execute("CREATE EXTENSION REPOSITORY IF NOT EXISTS query_farm WITH PREFIX 'https://duckdb-extensions.query.farm'")
        con.execute('INSTALL vgi FROM query_farm')
        con.execute('LOAD vgi FROM query_farm')
        con.execute('SET VARIABLE attio_live_token = ?', [key])
        worker=shlex.quote(str(ROOT/'bin/vgi-attio-worker'))
        con.execute(f"ATTACH 'attio' AS live_crm (TYPE vgi, LOCATION {literal(worker)}, TOKEN getvariable('attio_live_token'), API_URL 'https://api.attio.com/v2', OBJECTS 'companies', LISTS '')")
        status,result=api('POST','/objects/companies/records/query',{'filter':{'name':{'$eq':label}},'limit':2})
        require(status,result,'preflight')
        if result['data']: raise RuntimeError('Temporary test name already exists; refusing to continue')
        created_attempted = True
        if con.execute('INSERT INTO live_crm.objects.companies (name) VALUES (?)', [label]).fetchall()!=[(1,)]:
            raise RuntimeError('SQL INSERT count mismatch')
        status,result=api('POST','/objects/companies/records/query',{'filter':{'name':{'$eq':label}},'limit':2})
        require(status,result,'verify SQL insert through API')
        if len(result['data'])!=1: raise RuntimeError('Expected exactly one temporary record')
        record_id=str(uuid.UUID(result['data'][0]['id']['record_id']))
        emit({'phase':'create','passed':True,'temporary_record_id':record_id})
        query='SELECT name FROM live_crm.objects.companies WHERE record_id = ?'
        if con.execute(query,[record_id]).fetchall()!=[(label,)]: raise RuntimeError('Created record did not match through SQL')
        emit({'phase':'read_created_through_sql','passed':True})
        if con.execute('UPDATE live_crm.objects.companies SET name=? WHERE record_id=?', [updated, record_id]).fetchall()!=[(1,)]:
            raise RuntimeError('SQL UPDATE count mismatch')
        status,result=api('GET','/objects/companies/records/'+record_id)
        require(status,result,'verify SQL update through API')
        if result['data']['values']['name'][0]['value']!=updated: raise RuntimeError('API readback of SQL update mismatch')
        if con.execute(query,[record_id]).fetchall()!=[(updated,)]: raise RuntimeError('Updated record did not match through SQL')
        emit({'phase':'update_and_read_through_sql','passed':True})
        if con.execute('UPDATE live_crm.objects.companies SET name=NULL WHERE record_id=?', [record_id]).fetchall()!=[(1,)]:
            raise RuntimeError('SQL clear count mismatch')
        if con.execute(query,[record_id]).fetchall()!=[(None,)]: raise RuntimeError('SQL NULL did not clear the name')
        emit({'phase':'clear_attribute_through_sql','passed':True})
        if con.execute('DELETE FROM live_crm.objects.companies WHERE record_id=?', [record_id]).fetchall()!=[(1,)]:
            raise RuntimeError('SQL DELETE count mismatch')
        status,result=api('GET','/objects/companies/records/'+record_id)
        if status!=404: raise RuntimeError(f'Deletion verification returned HTTP {status}')
        cleaned=True
        if con.execute(query,[record_id]).fetchall()!=[]: raise RuntimeError('Deleted record still appeared through SQL')
        emit({'phase':'delete_and_verify_absent','passed':True})
        success=True
except Exception as exc:
    emit({'phase':'error','error':str(exc).replace(key,'[REDACTED]')})
finally:
    if created_attempted and not cleaned:
        try:
            if record_id is None:
                status,result=api('POST','/objects/companies/records/query',{'filter':{'name':{'$eq':label}},'limit':2})
                require(status,result,'find temporary record for cleanup')
                found=result['data']
                if len(found)>1: raise RuntimeError('Ambiguous temporary-record recovery; no records deleted')
                if found: record_id=str(uuid.UUID(found[0]['id']['record_id']))
                else: cleaned=True
            if record_id:
                status,result=api('DELETE','/objects/companies/records/'+record_id)
                if status!=404: require(status,result,'cleanup delete')
                status,result=api('GET','/objects/companies/records/'+record_id)
                cleaned=status==404
                if not cleaned: raise RuntimeError(f'Cleanup verification HTTP {status}')
            emit({'phase':'cleanup','passed':cleaned,'temporary_record_id':record_id})
        except Exception as exc:
            emit({'phase':'cleanup','passed':False,'temporary_record_id':record_id,'temporary_name':label,'error':str(exc).replace(key,'[REDACTED]')})
    if con is not None: con.close()
    key=''
    emit({'phase':'complete','live_sql_write_roundtrip_passed':success,'temporary_record_removed':cleaned,'sql_writes_implemented':True})
    if not success or not cleaned: sys.exit(1)
