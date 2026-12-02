-- Modelo del asistente por omisión: DeepSeek V4 Flash 0731 (antes gpt-4.1-mini). Con el tope de IA de la plataforma, una
-- llamada a un modelo sin precio se bloquea, así que el precio tiene que existir antes de usarlo. Catálogo de OpenRouter
-- (diciembre de 2026), USD por millón de tokens: el precio cambia según el proveedor que atienda (0.045 a 0.37 de entrada);
-- se guarda uno de los proveedores comunes (0.14 / 0.028 / 0.28), más alto que el promedio (0.05 / 0.26), para que la
-- reserva no se quede corta. El cobro real lo informa OpenRouter en cada respuesta.
INSERT INTO ai_prices (model, input_per_mtok, cached_per_mtok, output_per_mtok, per_audio_minute)
VALUES ('deepseek/deepseek-v4-flash-0731', 0.14, 0.028, 0.28, 0)
ON CONFLICT (model) DO NOTHING;
