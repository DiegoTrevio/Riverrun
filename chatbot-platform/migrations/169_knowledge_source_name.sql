-- Cada archivo, página o nota que se le enseña a un agente guarda sus propios temas: subir otro no pisa lo aprendido antes.
-- NULL: información escrita a mano o importada antes de este cambio.
ALTER TABLE knowledge_items ADD COLUMN IF NOT EXISTS source_name text;
