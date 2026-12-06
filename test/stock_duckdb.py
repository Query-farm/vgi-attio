"""Repeatable stock DuckDB 2.0.0 + signed VGI check using a disposable Attio API."""
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import duckdb

ROOT = Path(__file__).resolve().parents[1]
def sql_string(value): return "'" + str(value).replace("'", "''") + "'"

# No test may inherit live Attio credentials from the developer's shell.
os.environ.pop('ATTIO_API_TOKEN', None)
os.environ.pop('ATTIO_API_URL', None)
mock = subprocess.Popen([sys.executable, str(ROOT / 'test/mock_api/server.py')], stdout=subprocess.PIPE, text=True)
try:
    line = mock.stdout.readline().strip()
    if not line.startswith('PORT:'): raise RuntimeError('Attio fixture failed to start')
    api_url = f'http://127.0.0.1:{int(line[5:])}/v2'
    with tempfile.TemporaryDirectory(prefix='vgi-attio-stock-') as tmp:
        con = duckdb.connect(config={'extension_directory': tmp})
        try:
            con.execute("SET allow_extension_repositories = 'allowed'")
            con.execute("CREATE EXTENSION REPOSITORY IF NOT EXISTS query_farm WITH PREFIX 'https://duckdb-extensions.query.farm'")
            con.execute('INSTALL vgi FROM query_farm')
            con.execute('LOAD vgi FROM query_farm')
            con.execute("SET TimeZone='UTC'")
            worker = shlex.quote(str(ROOT / 'bin/vgi-attio-worker'))
            con.execute(f"ATTACH 'attio' AS crm (TYPE vgi, LOCATION {sql_string(worker)})")
            con.execute(f"CREATE SECRET attio_fixture (TYPE attio, TOKEN 'test-token', API_URL {sql_string(api_url)})")
            checks = [
                ('metadata', 'SELECT api_slug FROM crm.meta.objects ORDER BY api_slug', [('companies',),('many_fields',),('people',),('projects',)]),
                ('all pages', "SELECT count(*), sum(score) FROM crm.main.records('companies', page_size := 3)", [(25,300.0)]),
                ('empty object schema', "SELECT name FROM crm.main.records('projects')", []),
                ('rechecked equality', "SELECT count(*) FROM crm.main.records('companies') WHERE name = 'ACME'", [(0,)]),
                ('null residual', "SELECT name FROM crm.main.records('companies', page_size := 2) WHERE score IS NULL LIMIT 1", [('Company 25',)]),
                ('range filter', "SELECT count(*) FROM crm.main.records('companies') WHERE score > 20", [(4,)]),
                ('relationship join', "SELECT count(*) FROM crm.main.records('people') p JOIN crm.main.records('companies') c ON p.company.target_record_id = c.record_id", [(3,)]),
                ('list fields', "SELECT stage.title, count(*) FROM crm.main.entries('sales') GROUP BY stage.title", [('Lead',3)]),
                ('timestamp precision', "SELECT last_seen::VARCHAR FROM crm.main.records('companies') WHERE name = 'Acme'", [('2026-01-01 12:00:00.123456+00',)]),
                ('nested values', "SELECT revenue.currency_value, revenue.currency_code, domains FROM crm.main.records('companies') WHERE name = 'Acme'", [(1234.5,'USD',['company1.test'])]),
                ('missing multiselect', "SELECT domains FROM crm.main.records('companies') WHERE name = 'Company 25'", [([],)]),
                ('metadata pagination', "SELECT count(*) FROM crm.main.attributes('objects','many_fields')", [(103,)]),
            ]
            con.execute("SET VARIABLE vgi_attio_token = 'test-token'")
            con.execute(f"ATTACH 'attio' AS tables_crm (TYPE vgi, LOCATION {sql_string(worker)}, TOKEN getvariable('vgi_attio_token'), API_URL {sql_string(api_url)})")
            checks += [
                ('catalog tables', "SELECT schema_name, table_name FROM duckdb_tables() WHERE database_name='tables_crm' AND schema_name IN ('objects','lists') ORDER BY 1,2", [('lists','sales'),('objects','companies'),('objects','many_fields'),('objects','people'),('objects','projects')]),
                ('table count', 'SELECT count(*) FROM tables_crm.objects.companies', [(25,)]),
                ('table empty schema', 'SELECT name FROM tables_crm.objects.projects', []),
                ('table equality recheck', "SELECT count(*) FROM tables_crm.objects.companies WHERE name='ACME'", [(0,)]),
                ('table range', 'SELECT count(*) FROM tables_crm.objects.companies WHERE score > 20', [(4,)]),
                ('table relationships', 'SELECT count(*) FROM tables_crm.objects.people p JOIN tables_crm.objects.companies c ON p.company.target_record_id=c.record_id', [(3,)]),
                ('list table', 'SELECT stage.title, count(*) FROM tables_crm.lists.sales GROUP BY stage.title', [('Lead',3)]),
                ('column comments', "SELECT count(*) FROM duckdb_columns() WHERE database_name='tables_crm' AND schema_name IN ('objects','lists') AND coalesce(comment,'')=''", [(0,)]),
                ('token redaction', "SELECT strpos(options::VARCHAR,'test-token') FROM duckdb_databases() WHERE database_name='tables_crm'", [(0,)]),
                ('hidden table scans', "SELECT count(*) FROM duckdb_functions() WHERE database_name='tables_crm' AND function_name IN ('records_scan','entries_scan')", [(0,)]),
            ]
            for name, query, expected in checks:
                actual = con.execute(query).fetchall()
                if actual != expected: raise AssertionError(f'{name}: {actual!r} != {expected!r}')
            writes = [
                ("insert", "INSERT INTO tables_crm.objects.companies (name, score, domains) VALUES ('SQL write', 7, ['one.test','two.test'])", [(1,)]),
                ("insert readback", "SELECT name,score,domains FROM tables_crm.objects.companies WHERE name='SQL write'", [('SQL write',7.0,['one.test','two.test'])]),
                ("update", "UPDATE tables_crm.objects.companies SET name='SQL changed', domains=['three.test'], score=NULL WHERE name='SQL write'", [(1,)]),
                ("update readback", "SELECT name,score,domains FROM tables_crm.objects.companies WHERE name='SQL changed'", [('SQL changed',None,['three.test'])]),
                ("insert entry", "INSERT INTO tables_crm.lists.sales (parent_object,parent_record_id,stage,tags) SELECT 'companies',record_id,{'status_id':NULL,'title':'Lead'},[{'option_id':NULL,'title':'Priority'}] FROM tables_crm.objects.companies WHERE name='SQL changed'", [(1,)]),
                ("update entry", "UPDATE tables_crm.lists.sales SET stage={'status_id':NULL,'title':'Won'},tags=[] WHERE parent_record_id IN (SELECT record_id FROM tables_crm.objects.companies WHERE name='SQL changed')", [(1,)]),
                ("entry readback", "SELECT stage.title,len(tags) FROM tables_crm.lists.sales WHERE stage.title='Won'", [('Won',0)]),
                ("delete entry", "DELETE FROM tables_crm.lists.sales WHERE parent_record_id IN (SELECT record_id FROM tables_crm.objects.companies WHERE name='SQL changed')", [(1,)]),
                ("delete record", "DELETE FROM tables_crm.objects.companies WHERE name='SQL changed'", [(1,)]),
                ("empty update", "UPDATE tables_crm.objects.companies SET score=1 WHERE name='SQL changed'", [(0,)]),
                ("after writes", "SELECT count(*) FROM tables_crm.objects.companies", [(25,)]),
            ]
            for name, query, expected in writes:
                try: actual = con.execute(query).fetchall()
                except Exception as e: raise AssertionError(f'{name} failed') from e
                if actual != expected: raise AssertionError(f'{name}: {actual!r} != {expected!r}')
            info = con.execute("SELECT extension_version FROM duckdb_extensions() WHERE extension_name='vgi'").fetchone()
            print(json.dumps({'engine':'stock DuckDB', 'version':duckdb.__version__, 'vgi_extension':info[0], 'checks_passed':len(checks)+len(writes), 'fixture':'offline Attio REST v2'}, indent=2))
        finally: con.close()
finally:
    mock.terminate()
    try: mock.wait(timeout=5)
    except subprocess.TimeoutExpired: mock.kill(); mock.wait()
