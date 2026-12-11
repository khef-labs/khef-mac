import { afterAll, beforeAll, expect, it } from 'vitest';
import Fastify from 'fastify';
import { Client } from 'pg';
import { readFile } from 'node:fs/promises';
import { TEST_DATABASE_URL } from '../setup';
process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.KAPI_SECRET_KEY ||= Buffer.alloc(32, 7).toString('base64');
import kapiRoutes from '../../src/routes/kapi';
import { getRequestRawById } from '../../src/services/kapi/requests';

const app = Fastify();
let collectionId: string;
let folderId: string;
beforeAll(async () => {
  app.register(kapiRoutes, { prefix: '/api/kapi' });
  const collection = await app.inject({ method:'POST',url:'/api/kapi/collections',payload:{ handle:'duplicate-test',name:'Duplicate test' } });
  collectionId = collection.json().collection.id;
  const folder = await app.inject({ method:'POST',url:`/api/kapi/collections/${collectionId}/folders`,payload:{handle:'service',name:'Service'} });
  folderId = folder.json().folder.id;
});
afterAll(async () => { await app.inject({ method:'DELETE',url:`/api/kapi/collections/${collectionId}` }); await app.close(); });

it('duplicates all saved settings and secret headers, keeps grouping and does not copy identity or runs', async () => {
  const section = (await app.inject({method:'POST',url:`/api/kapi/folders/${folderId}/sections`,payload:{name:'Diagnostics'}})).json().section;
  const input = { name:'Configured request',method:'POST',path:'/inspect',subfolder_id:section.id,
    headers:[{key:'X-Secret',value:'private-value',enabled:true,is_secret:true}],query_params:[{key:'page',value:'2',enabled:false}],
    body_type:'raw',body_content:'{"test":true}',body_language:'json',auth_override:{kind:'bearer',tokenVar:'token'},
    pre_script_content:'console.log("pre")',pre_script_language:'shell',post_script_content:'console.log("post")',post_script_language:'javascript',
    test_script_content:'khef.expect(true,"ok")',test_script_language:'javascript',order_index:7 };
  const original = (await app.inject({method:'POST',url:`/api/kapi/folders/${folderId}/requests`,payload:input})).json().request;
  const response = await app.inject({method:'POST',url:`/api/kapi/requests/${original.id}/duplicate`});
  expect(response.statusCode,response.payload).toBe(201);
  const copy = response.json().request;
  expect(copy.id).not.toBe(original.id);
  expect(copy.name).toBe('Configured request (copy)');
  expect(copy.order_index).toBe(8);
  for (const field of Object.keys(input).filter(field => !['name','headers','order_index'].includes(field))) expect(copy[field]).toEqual(original[field]);
  expect(copy.headers[0]).toMatchObject({key:'X-Secret',value:'',is_secret:true});
  expect(response.payload).not.toContain('private-value');
  expect(response.payload).not.toContain('secret_ciphertext');
  const storedOriginal = await getRequestRawById(original.id);
  expect((await getRequestRawById(copy.id))!.headers).toEqual(storedOriginal!.headers);
  await app.inject({method:'PATCH',url:`/api/kapi/requests/${copy.id}`,payload:{body_content:'changed'}});
  expect((await app.inject({method:'GET',url:`/api/kapi/requests/${original.id}`})).json().request.body_content).toBe(input.body_content);
  expect((await app.inject({method:'POST',url:'/api/kapi/requests/00000000-0000-4000-8000-000000000000/duplicate'})).statusCode).toBe(404);
  expect((await app.inject({method:'POST',url:'/api/kapi/requests/not-a-uuid/duplicate'})).statusCode).toBe(400);
});

it('adds diagnostic seeds idempotently and preserves custom requests and local host', async () => {
  const client = new Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();
  try {
    const sql = await readFile(new URL('../../db/seed/seeds/kapi_diagnostics.sql',import.meta.url),'utf8');
    await client.query(sql);
    const collection = (await app.inject({method:'GET',url:'/api/kapi/collections'})).json().collections.find((row:any)=>row.handle==='khef');
    const folder = (await app.inject({method:'GET',url:`/api/kapi/collections/${collection.id}/folders`})).json().folders.find((row:any)=>row.handle==='khef-diagnostics');
    const before = (await app.inject({method:'GET',url:`/api/kapi/folders/${folder.id}/requests`})).json().requests;
    expect(before).toHaveLength(13);
    expect(before.every((row:any)=>row.method==='GET')).toBe(true);
    expect(before.some((row:any)=>row.path==='/api/kdag/queue')).toBe(true);
    await app.inject({method:'POST',url:`/api/kapi/folders/${folder.id}/requests`,payload:{name:'My custom copy',method:'GET',path:'/custom'}});
    await client.query("UPDATE kapi.env_vars SET value='http://localhost:9999' WHERE key='host' AND environment_id IN (SELECT id FROM kapi.environments WHERE collection_id=$1)",[collection.id]);
    await client.query(sql);
    const after = (await app.inject({method:'GET',url:`/api/kapi/folders/${folder.id}/requests`})).json().requests;
    expect(after).toHaveLength(14);
    expect(before.every((row:any)=>after.some((other:any)=>other.id===row.id))).toBe(true);
    expect((await client.query("SELECT value FROM kapi.env_vars WHERE key='host' AND environment_id IN (SELECT id FROM kapi.environments WHERE collection_id=$1)",[collection.id])).rows[0].value).toBe('http://localhost:9999');
    await app.inject({method:'DELETE',url:`/api/kapi/collections/${collection.id}`});
  } finally { await client.end(); }
});
