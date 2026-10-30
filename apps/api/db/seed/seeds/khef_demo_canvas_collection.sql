-- Keep the Khef demo canvas presentation as thirty ordered memory slides.
DO $$
DECLARE
  demo_project_id UUID;
  canvas_collection_id UUID;
BEGIN
  SELECT id INTO demo_project_id FROM projects WHERE handle = 'khef-demo';
  IF demo_project_id IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO collections (project_id, handle, name, description, view_mode)
  VALUES (
    demo_project_id,
    'animated-canvas-slides',
    'Khef — Animated Canvas Slides',
    'Thirty individual canvas memories for the Khef presentation, in slide order.',
    'grid'
  )
  ON CONFLICT (project_id, handle) DO UPDATE SET
    name = EXCLUDED.name,
    description = EXCLUDED.description
  RETURNING id INTO canvas_collection_id;

  INSERT INTO collection_memories (collection_id, memory_id, position)
  SELECT canvas_collection_id, id, right(handle, 2)::integer
  FROM memories
  WHERE project_id = demo_project_id
    AND handle ~ '^canvas-slide-(0[0-9]|1[0-9]|2[0-9])$'
  ON CONFLICT (collection_id, memory_id) DO UPDATE SET
    position = EXCLUDED.position;
END $$;
