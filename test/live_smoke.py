"""Read-only live verification. Token is entered without echo and kept in memory."""
import getpass
import json
import os
from pathlib import Path
import shlex
import sys
import tempfile
import time
import duckdb

ROOT = Path(__file__).resolve().parents[1]
# Explicit credentials and endpoint; do not inherit alternative API destinations.
os.environ.pop('ATTIO_API_TOKEN', None)
os.environ.pop('ATTIO_API_URL', None)
secret = getpass.getpass('Attio token (hidden): ')
if not secret.strip():
    raise SystemExit('No token supplied')

def literal(value): return "'" + str(value).replace("'", "''") + "'"
def identifier(value): return '"' + value.replace('"','""') + '"'
def emit(value): print(json.dumps(value, default=str), flush=True)

start = time.monotonic()
with tempfile.TemporaryDirectory(prefix='vgi-attio-live-') as tmp:
    con = duckdb.connect(config={'extension_directory': tmp})
    try:
        con.execute("SET allow_extension_repositories = 'allowed'")
        con.execute("CREATE EXTENSION REPOSITORY IF NOT EXISTS query_farm WITH PREFIX 'https://duckdb-extensions.query.farm'")
        con.execute('INSTALL vgi FROM query_farm')
        con.execute('LOAD vgi FROM query_farm')
        con.execute("SET TimeZone='UTC'")
        con.execute('SET VARIABLE attio_live_token = ?', [secret])
        worker = shlex.quote(str(ROOT / 'bin/vgi-attio-worker'))
        emit({'phase':'attach', 'engine':'stock DuckDB', 'version':duckdb.__version__, 'api':'https://api.attio.com/v2'})
        con.execute(f"ATTACH 'attio' AS live_crm (TYPE vgi, LOCATION {literal(worker)}, TOKEN getvariable('attio_live_token'), API_URL 'https://api.attio.com/v2')")
        tables = con.execute("SELECT schema_name, table_name, column_count FROM duckdb_tables() WHERE database_name='live_crm' AND schema_name IN ('objects','lists') ORDER BY 1,2").fetchall()
        emit({'phase':'discovery', 'tables':[{'schema':s,'table':n,'columns':c} for s,n,c in tables]})
        db_options = con.execute("SELECT options::VARCHAR FROM duckdb_databases() WHERE database_name='live_crm'").fetchone()[0]
        if secret in db_options: raise RuntimeError('Attach token was not redacted')
        comments = con.execute("SELECT count(*) FROM duckdb_columns() WHERE database_name='live_crm' AND schema_name IN ('objects','lists') AND coalesce(comment,'')=''").fetchone()[0]
        if comments: raise RuntimeError('Missing catalog column comments')
        emit({'phase':'metadata', 'token_redacted':True, 'all_columns_documented':True})
        ordered = sorted(tables, key=lambda t: (0 if t[0]=='objects' and t[1] in ('companies','people') else 1, t[0],t[1]))
        failures = []
        verified = 0
        for schema, name, columns in ordered[:8]:
            target = f'live_crm.{identifier(schema)}.{identifier(name)}'
            try:
                result = con.execute(f'SELECT * FROM {target} LIMIT 3').fetchall()
                emit({'phase':'table_scan', 'table':f'{schema}.{name}', 'sample_rows':len(result), 'columns':columns, 'passed':True})
                if result:
                    key = 'entry_id' if schema=='lists' else 'record_id'
                    again = con.execute(f'SELECT {key} FROM {target} WHERE {key} = ? LIMIT 1', [result[0][2]]).fetchall()
                    if again != [(result[0][2],)]: raise RuntimeError('Record ID predicate did not match the sample')
                    emit({'phase':'filtered_scan', 'table':f'{schema}.{name}', 'passed':True})
                verified += 1
            except Exception as exc:
                error = str(exc).replace(secret,'[REDACTED]')
                failures.append({'table':f'{schema}.{name}', 'error':error})
                emit({'phase':'table_scan','table':f'{schema}.{name}','passed':False,'error':error})
        ext = con.execute("SELECT extension_version FROM duckdb_extensions() WHERE extension_name='vgi'").fetchone()[0]
        emit({'phase':'complete', 'engine':'stock DuckDB', 'version':duckdb.__version__, 'vgi_extension':ext, 'discovered_tables':len(tables), 'tested_tables':min(8,len(tables)), 'passed_tables':verified, 'failures':len(failures), 'elapsed_seconds':round(time.monotonic()-start,1)})
        if failures: sys.exit(1)
    except Exception as exc:
        emit({'phase':'error','error':str(exc).replace(secret,'[REDACTED]')})
        sys.exit(1)
    finally:
        con.close()
        secret = ''
