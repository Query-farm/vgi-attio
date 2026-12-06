#!/usr/bin/env python3
"""Offline Attio v2 fixture: auth, metadata, offset queries, filtering and retries."""
import argparse
import json
import os
import socket
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

WS = "00000000-0000-0000-0000-000000000001"
STAMP = "2026-01-01T12:00:00.123456789Z"
def uid(n): return f"00000000-0000-0000-0000-{n:012d}"
def attribute(slug, kind, multi=False, n=0):
    return {"id": {"workspace_id": WS, "attribute_id": uid(1000+n)}, "api_slug": slug,
            "title": slug.replace('_', ' ').title(), "description": f"Fixture {slug}", "type": kind,
            "is_multiselect": multi, "is_archived": False, "is_writable": kind not in ('interaction', 'future-type'),
            "config": {"currency": {"default_currency_code": "USD" if kind=='currency' else None}}}
def value(kind, **kwargs):
    return {"attribute_type": kind, "active_from": STAMP, "active_until": None,
            "created_by_actor": {"type": "workspace-member", "id": uid(99)}, **kwargs}

COMPANY_ATTRS = [attribute(s, t, m, i) for i, (s,t,m) in enumerate([
    ('name','text',False), ('domains','domain',True), ('score','number',False),
    ('active','checkbox',False), ('renewal','date',False), ('last_seen','timestamp',False),
    ('revenue','currency',False), ('segment','select',False), ('location','location',False),
    ('rating','rating',False), ('owner','actor-reference',False), ('interaction','interaction',False),
    ('record_id','text',False), ('future','future-type',False)])]
PEOPLE_ATTRS = [attribute(s,t,m,i) for i,(s,t,m) in enumerate([
    ('name','personal-name',False), ('email_addresses','email-address',True),
    ('company','record-reference',False), ('phone_numbers','phone-number',True)])]
LIST_ATTRS = [attribute('stage','status'), attribute('tags','select',True,1)]
ATTRS = {'companies': COMPANY_ATTRS, 'people': PEOPLE_ATTRS, 'sales': LIST_ATTRS,
         'projects': [attribute('name','text')], 'many_fields': [attribute(f'f{i:03}', 'text',False,i) for i in range(103)],
         'malformed': COMPANY_ATTRS}

def record(i, obj, vals):
    return {'id': {'workspace_id': WS,'object_id': uid(10 if obj=='companies' else 11),'record_id':uid(i)},
            'created_at': STAMP, 'web_url': f'https://app.attio.com/fixture/{obj}/{uid(i)}', 'values':vals}
COMPANIES=[]
for i in range(1,26):
    vals={'name':[value('text',value='Acme' if i==1 else f'Company {i:02}')],
          'score':[value('number',value=float(i))], 'active':[value('checkbox',value=i%2==0)],
          'domains':[value('domain',domain=f'company{i}.test',root_domain=f'company{i}.test')],
          'record_id':[value('text',value=f'external-{i}')],
          'future':[value('future-type', payload={'n':i})]}
    if i==1:
        vals.update({'renewal':[value('date',value='2027-02-03')],
          'last_seen':[value('timestamp',value=STAMP)],
          'revenue':[value('currency',currency_value=1234.5,currency_code='USD')],
          'segment':[value('select',option={'id':{'option_id':uid(90)},'title':'Enterprise'})],
          'location':[value('location',locality='New York',country_code='US',latitude='40.7',longitude='-74.0')],
          'rating':[value('rating',value=4)],
          'owner':[value('actor-reference',referenced_actor_id=uid(99),referenced_actor_type='workspace-member')],
          'interaction':[value('interaction',interaction_type='email',interacted_at=STAMP,owner_actor={'id':uid(99),'type':'workspace-member'})]})
    if i==25: vals.pop('score'); vals.pop('domains')
    COMPANIES.append(record(i,'companies',vals))
PEOPLE=[record(100+i,'people',{'name':[value('personal-name',full_name=f'Person {i}',first_name='Person',last_name=str(i))],
    'email_addresses':[value('email-address',email_address=f'p{i}@example.test')],
    'company':[value('record-reference',target_object='companies',target_record_id=uid(i))],
    'phone_numbers':[value('phone-number',phone_number=f'+1202555000{i}')]
}) for i in range(1,4)]
ENTRIES=[{'id':{'workspace_id':WS,'list_id':uid(50),'entry_id':uid(200+i)},'parent_record_id':uid(i),'parent_object':'companies','created_at':STAMP,
    'entry_values':{'stage':[value('status',status={'id':{'status_id':uid(60)},'title':'Lead'})],
                    'tags':[value('select',option={'id':{'option_id':uid(70)},'title':'Priority'})]}} for i in range(1,4)]
OBJECTS=[{'id':{'workspace_id':WS,'object_id':uid(10+i)},'api_slug':s,'singular_noun':s.rstrip('s'),'plural_noun':s} for i,s in enumerate(['companies','people','projects','many_fields'])]
LISTS=[{'id':{'workspace_id':WS,'list_id':uid(50)},'api_slug':'sales','name':'Sales'}]
MEMBERS=[{'id':{'workspace_id':WS,'workspace_member_id':uid(99)},'first_name':'Ada','last_name':'Lovelace','email_address':'ada@example.test'}]
LOCK=threading.RLock(); SEEN=set(); REQUESTS=[]; WRITES=[]; FAULT={}
SOURCES={'companies':COMPANIES,'people':PEOPLE,'projects':[],'many_fields':[],'sales':ENTRIES}

def encode_values(name, supplied):
    result={}
    for slug, vals in supplied.items():
        attr=next((a for a in ATTRS[name] if a['api_slug']==slug),None)
        if not attr or not attr['is_writable']:raise ValueError('attribute_not_writable')
        if not isinstance(vals,list):raise ValueError('fixture_requires_arrays')
        if not attr['is_multiselect'] and len(vals)>1:raise ValueError('too_many_values')
        converted=[]
        for v in vals:
            kind=attr['type']
            if v is None:raise ValueError('null_element')
            if kind in ('text','number','checkbox','rating','date','timestamp'):data={'value':v}
            elif kind=='domain':data={'domain':v,'root_domain':v}
            elif kind=='email-address':data={'email_address':v}
            elif kind=='phone-number':data={'phone_number':v}
            elif kind in ('status','select'):
                key='status' if kind=='status' else 'option'; title=v[key]
                options={'Lead':uid(60),'Won':uid(61)} if kind=='status' else {'Enterprise':uid(90),'Priority':uid(70),'New':uid(71)}
                reverse={i:t for t,i in options.items()}
                if title in reverse:title=reverse[title]
                if title not in options:raise ValueError('unknown_option')
                data={key:{'id':{key+'_id':options[title]},'title':title}}
            elif kind=='currency':data={**v,'currency_code':'USD'}
            else:data=v
            converted.append(value(kind,**data))
        result[slug]=converted
    if supplied.get('name')==['reject-write']:raise ValueError('fixture_write_rejected')
    return result

def values_for(row, key):
    if key=='record_id': return [row['id']['record_id']]
    values=row.get('values', row.get('entry_values',{})).get(key,[])
    return [v.get('value',v.get('domain',v.get('email_address'))) for v in values]
def matches(row, filt):
    for key, condition in filt.items():
        if key=='$and': ok=all(matches(row,p) for p in condition)
        elif key=='$or': ok=any(matches(row,p) for p in condition)
        else:
            if not isinstance(condition,dict): condition={'$eq':condition}
            def compare(v, op, expected):
                if op=='$eq': return v.lower()==expected.lower() if isinstance(v,str) and isinstance(expected,str) else v==expected
                if op=='$gt': return v is not None and v>expected
                if op=='$gte': return v is not None and v>=expected
                if op=='$lt': return v is not None and v<expected
                if op=='$lte': return v is not None and v<=expected
                if op=='$in': return v in expected
                raise ValueError('unsupported fixture filter operator')
            ok=any(all(compare(v,op,e) for op,e in condition.items()) for v in values_for(row,key))
        if not ok:return False
    return True

class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def setup(self):
        super().setup()
        self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    def log_message(self,*args): pass
    def send(self,status,body,headers=None):
        if getattr(self,'is_mutation',False) and status==200:
            self.is_mutation=False
            WRITES.append({'method':self.command,'path':self.path,'body':getattr(self,'input_body',None)})
            if FAULT.get('remaining',0)>0:
                FAULT['remaining']-=1
                mode=FAULT.get('mode')
                if mode=='delay_after_write':time.sleep(FAULT.get('delay_ms',1000)/1000)
                if mode=='drop_after_write':
                    self.close_connection=True
                    self.connection.shutdown(socket.SHUT_RDWR)
                    self.connection.close()
                    return
                if mode=='http_after_write':status=503;body={'code':'fixture_uncertain'}
        data=json.dumps(body).encode();self.send_response(status)
        self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(data)))
        for k,v in (headers or {}).items():self.send_header(k,v)
        try:self.end_headers();self.wfile.write(data)
        except (BrokenPipeError,ConnectionResetError):self.close_connection=True
    def handle_api(self,body=None):
        self.is_mutation=False
        url=urlparse(self.path); parts=[unquote(p) for p in url.path.strip('/').split('/')]; q=parse_qs(url.query)
        if url.path=='/health':return self.send(200,{'ok':True})
        if url.path=='/_requests':return self.send(200,{'data':REQUESTS})
        if os.environ.get('MOCK_API_FAULTS')=='1':
            if url.path=='/_writes':return self.send(200,{'data':WRITES})
            if url.path=='/_control' and self.command=='POST':
                with LOCK:FAULT.clear();FAULT.update(body or {})
                return self.send(200,{'ok':True})
        token=os.environ.get('MOCK_API_TOKEN','test-token')
        if self.headers.get('Authorization')!=f'Bearer {token}':return self.send(401,{'code':'unauthorized'})
        with LOCK:
            REQUESTS.append({'method':self.command,'path':url.path,'query':q,'body':body})
            key=(self.command,self.path,json.dumps(body,sort_keys=True))
            if os.environ.get('MOCK_API_FLAKY')=='1' and key not in SEEN:
                SEEN.add(key);return self.send(429,{'code':'rate_limit_exceeded'},{'Retry-After':'Thu, 01 Jan 1970 00:00:00 GMT'})
        if parts==['v2','objects']:return self.send(200,{'data':OBJECTS})
        if parts==['v2','lists']:return self.send(200,{'data':LISTS})
        if parts==['v2','workspace_members']:return self.send(200,{'data':MEMBERS})
        if len(parts)>=3 and parts[1] in ['objects','lists']:
            for entity in OBJECTS if parts[1]=='objects' else LISTS:
                if parts[2]==entity['id'].get('object_id',entity['id'].get('list_id')):
                    parts[2]=entity['api_slug'];break
        if len(parts)==4 and parts[0]=='v2' and parts[1] in ['objects','lists'] and parts[3]=='attributes':
            if parts[2] not in ATTRS:return self.send(404,{'code':'not_found'})
            off=int(q.get('offset',['0'])[0]); lim=int(q.get('limit',['100'])[0])
            return self.send(200,{'data':ATTRS[parts[2]][off:off+lim]})
        if len(parts) in (4,5) and parts[0]=='v2' and parts[1] in ('objects','lists') and parts[3] in ('records','entries') and (len(parts)==4 or parts[4]!='query'):
            self.is_mutation=self.command in ('POST','PUT','DELETE');self.input_body=body
            source=SOURCES.get(parts[2]); entries=parts[1]=='lists'; idkey='entry_id' if entries else 'record_id'; valkey='entry_values' if entries else 'values'
            if source is None:return self.send(404,{'code':'not_found'})
            with LOCK:
                existing=next((r for r in source if len(parts)==5 and r['id'][idkey]==parts[4]),None)
                if self.command!='POST' and existing is None:return self.send(404,{'code':'not_found'})
                if self.command=='GET':return self.send(200,{'data':existing})
                if self.command=='DELETE':source.remove(existing);return self.send(200,{})
                if self.command not in ('POST','PUT'):return self.send(405,{'code':'wrong_method'})
                try:
                    data=body['data']; vals=encode_values(parts[2],data[valkey])
                    if self.command=='PUT':existing[valkey].update(vals);return self.send(200,{'data':existing})
                    rid=str(uuid.uuid4())
                    if entries:
                        parent=next((r for r in SOURCES.get(data['parent_object'],[]) if r['id']['record_id']==data['parent_record_id']),None)
                        if parent is None:raise ValueError('invalid_parent')
                        row={'id':{'workspace_id':WS,'list_id':uid(50),'entry_id':rid},'created_at':STAMP,'parent_object':data['parent_object'],'parent_record_id':data['parent_record_id'],'entry_values':vals}
                    else:
                        oid=next(o['id']['object_id'] for o in OBJECTS if o['api_slug']==parts[2])
                        row={'id':{'workspace_id':WS,'object_id':oid,'record_id':rid},'created_at':STAMP,'web_url':f'https://app.attio.com/fixture/{rid}','values':vals}
                    source.append(row);return self.send(200,{'data':row})
                except (ValueError,KeyError,TypeError) as e:return self.send(400,{'code':str(e) if isinstance(e,ValueError) else 'invalid_payload'})
        if len(parts)==5 and parts[0]=='v2' and parts[4]=='query' and isinstance(body,dict):
            if set(body)-{'filter','sorts','limit','offset'}:return self.send(400,{'code':'unsupported_parameter'})
            if parts[2]=='malformed':return self.send(200,{'wrong':'shape'})
            source=SOURCES.get(parts[2])
            if source is None:return self.send(404,{'code':'not_found'})
            try:
                data=[r for r in source if matches(r,body.get('filter',{}))]
                for sort in reversed(body.get('sorts',[])):
                    data.sort(key=lambda r:values_for(r,sort['attribute'])[0],reverse=sort['direction']=='desc')
                off=body.get('offset',0);lim=body.get('limit',500)
                if not isinstance(off,int) or not isinstance(lim,int) or off<0 or not 1<=lim<=500:raise ValueError('bad pagination')
                return self.send(200,{'data':data[off:off+lim]})
            except (ValueError,KeyError,TypeError):return self.send(400,{'code':'filter_error'})
        return self.send(404,{'code':'not_found'})
    def do_GET(self):self.handle_api()
    def do_DELETE(self):self.handle_api()
    def do_POST(self):
        try:body=json.loads(self.rfile.read(int(self.headers.get('Content-Length',0))))
        except ValueError:return self.send(400,{'code':'invalid_json'})
        self.handle_api(body)
    do_PUT=do_POST

if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--port',type=int,default=0);args=parser.parse_args()
    server=ThreadingHTTPServer(('127.0.0.1',args.port),Handler)
    print(f'PORT:{server.server_port}',flush=True)
    server.serve_forever()
