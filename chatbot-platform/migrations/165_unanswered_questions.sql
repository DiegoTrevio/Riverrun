-- Lo que los clientes preguntan y el agente no supo contestar, para enseñárselo con un clic.
-- Ver src/engine/unanswered.ts y docs/agente.md.
--  - Una fila por mensaje. Las preguntas parecidas comparten `question_key` y en el panel se ven como una sola.
--  - `reason`: `sin_dato` (el dato no está en la información del negocio) o `bloqueada` (la IA quiso dar un dato sin
--    respaldo y salió el mensaje de respaldo).
--  - Se borra con el mensaje del cliente: la retención de mensajes y el derecho de supresión también la alcanzan.
-- Para deshacerla: DROP TABLE unanswered_questions.

CREATE TABLE IF NOT EXISTS unanswered_questions (
  message_id        bigint PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  chatbot_id        uuid NOT NULL REFERENCES chatbots(id) ON DELETE CASCADE,
  conversation_id   uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  question          text NOT NULL CHECK (length(question) BETWEEN 1 AND 200),
  question_key      text NOT NULL CHECK (length(question_key) BETWEEN 1 AND 200),
  reason            text NOT NULL CHECK (reason IN ('sin_dato', 'bloqueada')),
  status            text NOT NULL DEFAULT 'pendiente' CHECK (status IN ('pendiente', 'ensenada', 'descartada')),
  knowledge_item_id uuid REFERENCES knowledge_items(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  resolved_at       timestamptz,
  CHECK ((status = 'pendiente') = (resolved_at IS NULL))
);
CREATE INDEX IF NOT EXISTS unanswered_questions_open_idx ON unanswered_questions (chatbot_id, created_at DESC) WHERE status = 'pendiente';
CREATE INDEX IF NOT EXISTS unanswered_questions_conversation_idx ON unanswered_questions (conversation_id);
CREATE INDEX IF NOT EXISTS unanswered_questions_knowledge_idx ON unanswered_questions (knowledge_item_id) WHERE knowledge_item_id IS NOT NULL;
