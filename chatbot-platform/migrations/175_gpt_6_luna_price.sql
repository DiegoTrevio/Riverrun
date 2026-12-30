-- Modelo del asistente por omisión: GPT-6 Luna (antes DeepSeek V4 Flash 0731, que queda de respaldo). Con el tope de IA de la
-- plataforma, una llamada a un modelo sin precio se bloquea, así que el precio tiene que existir antes de usarlo. Precio de
-- lista de OpenAI y OpenRouter (diciembre de 2026), USD por millón de tokens. El cobro real lo informa OpenRouter.
INSERT INTO ai_prices (model, input_per_mtok, cached_per_mtok, output_per_mtok, per_audio_minute)
VALUES ('gpt-6-luna', 0.10, 0.01, 0.50, 0)
ON CONFLICT (model) DO NOTHING;
