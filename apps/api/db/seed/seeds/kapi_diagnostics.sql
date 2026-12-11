-- Additive diagnostics: preserve existing requests, copies, environments and host overrides.
INSERT INTO kapi.collections(handle,name) VALUES ('khef','khef') ON CONFLICT(handle) DO NOTHING;
DO $seed$
DECLARE
  collection uuid;
  folder uuid;
BEGIN
  SELECT id INTO collection FROM kapi.collections WHERE handle='khef';
  INSERT INTO kapi.environments(collection_id,handle,name,is_active)
  SELECT collection,'local','Local',true WHERE NOT EXISTS (SELECT 1 FROM kapi.environments e WHERE e.collection_id=collection)
  ON CONFLICT(collection_id,handle) DO NOTHING;
  INSERT INTO kapi.env_vars(environment_id,key,value,is_secret,description)
  SELECT e.id,'host','http://localhost:3201',false,'API origin; adjust to this machine.'
  FROM kapi.environments e WHERE e.collection_id=collection AND e.handle='local'
  ON CONFLICT(environment_id,key) DO NOTHING;
  INSERT INTO kapi.folders(collection_id,handle,name,description,base_url)
  VALUES(collection,'khef-diagnostics','Khef · Diagnostics',
    'Read-only queue, job, backend, scheduler and infrastructure diagnostics. Uses the active environment host; set job_id for a specific job.', '{{host}}')
  ON CONFLICT(collection_id,handle) DO NOTHING;
  SELECT id INTO folder FROM kapi.folders WHERE collection_id=collection AND handle='khef-diagnostics';
  INSERT INTO kapi.requests(folder_id,name,method,path,query_params,order_index)
  SELECT folder, seed.name, 'GET', seed.path, seed.params::jsonb, seed.position
  FROM (VALUES
    ('Kdag queue and worker capacity','/api/kdag/queue','[]',0),
    ('Queued jobs','/api/kdag/jobs','[{"key":"status","value":"queued","enabled":true},{"key":"limit","value":"20","enabled":true}]',1),
    ('Pending jobs','/api/kdag/jobs','[{"key":"status","value":"pending","enabled":true},{"key":"limit","value":"20","enabled":true}]',2),
    ('Running jobs','/api/kdag/jobs','[{"key":"status","value":"running","enabled":true},{"key":"limit","value":"20","enabled":true}]',3),
    ('Recent failed jobs','/api/kdag/jobs','[{"key":"status","value":"failed","enabled":true},{"key":"limit","value":"20","enabled":true}]',4),
    ('Job details and runs','/api/kdag/job/{{job_id}}','[]',5),
    ('Kdag backend availability','/api/kdag/backends','[]',6),
    ('Task runner status','/api/task-runner/status','[]',7),
    ('Task runner stuck claims','/api/task-runner/stuck-claims','[]',8),
    ('Schedules and last results','/api/task-runner/schedules','[]',9),
    ('API liveness','/health','[]',10),
    ('Infrastructure health','/api/system/health','[]',11),
    ('Runtime configuration','/api/settings/runtime','[]',12)
  ) AS seed(name,path,params,position)
  WHERE NOT EXISTS(SELECT 1 FROM kapi.requests r WHERE r.folder_id=folder AND r.name=seed.name);
  -- Do not reset host or activate an environment on an existing installation.
  INSERT INTO kapi.env_vars(environment_id,key,value,is_secret,description)
  SELECT e.id,'job_id','',false,'Job UUID to inspect with Job details and runs.'
    FROM kapi.environments e WHERE e.collection_id=collection
  ON CONFLICT(environment_id,key) DO NOTHING;
END $seed$;
