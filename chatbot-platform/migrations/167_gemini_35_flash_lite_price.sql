-- Google retiró gemini-2.5-flash el 1 de diciembre de 2026: el modelo por omisión para audios, fotos y PDF pasa a ser
-- google/gemini-3.5-flash-lite. Sin su precio, las cuentas con tope de IA no lo podrían usar. Precios del catálogo de
-- OpenRouter en USD por millón de tokens (el audio cuesta igual que el texto). El cobro real lo informa OpenRouter.
INSERT INTO ai_prices (model, input_per_mtok, cached_per_mtok, output_per_mtok, per_audio_minute)
VALUES ('google/gemini-3.5-flash-lite', 0.30, 0.03, 2.50, 0)
ON CONFLICT (model) DO NOTHING;
