import io
import json
from pathlib import Path
import sys
import unittest
import urllib.error
import threading
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import _proxy as proxy


class AIChatFallbackTests(unittest.TestCase):
    def setUp(self):
        self.attempts = []
        self.gemini_models = ['gemini-principal', 'gemini-respaldo']
        self.reported_model = None
        self.failures = set()
        self.cancelled = None
        self.enterContext(patch.multiple(
            proxy, GEMINI_KEYS=['gemini-test-key'],
            _TEXT_PROVIDER_SPECS=(('groq', ['groq-test-key'], 'https://api.groq.com/openai/v1/chat/completions', ('groq-texto',)),),
            _TRANSLATION_MODEL_STATES={}, _TRANSLATION_CREDENTIAL_STATES={},
            _TRANSLATION_PROVIDER_COOLDOWNS={}, _TRANSLATION_PROVIDER_RATE_LIMITS={},
            _TRANSLATION_PROVIDER_QUOTA_STRIKES={}, _TRANSLATION_PROVIDER_PROBES={},
        ))
        self.enterContext(patch.object(proxy, '_list_gemini_models', return_value=self.gemini_models))
        self.enterContext(patch.object(proxy, '_list_gemini_vision_models', return_value=self.gemini_models))
        self.enterContext(patch.object(proxy, '_list_groq_vision_models', return_value=['groq-imagen']))
        self.enterContext(patch.object(proxy.urllib.request, 'urlopen', side_effect=self.reply))

    def reply(self, request, **kwargs):
        body = json.loads(request.data)
        is_gemini = 'googleapis' in request.host
        model = request.selector.split('/models/')[1].split(':')[0] if is_gemini else body['model']
        self.attempts.append((model, body))
        self.assertLessEqual(kwargs['timeout'], 15 if 'tools' in body else 9 if 'inline_data' in str(body) else 10)
        if self.cancelled:
            self.cancelled.set()
        if model in self.failures:
            raise urllib.error.HTTPError(request.full_url, 503, 'High demand', {}, io.BytesIO(b'{}'))
        data = (
            {'candidates': [{'content': {'parts': [{'text': 'Respuesta de prueba.'}]}}]}
            if is_gemini else {'choices': [{'message': {'content': 'Respuesta de prueba.'}}]}
        )
        if self.reported_model is not None:
            data['modelVersion' if is_gemini else 'model'] = self.reported_model
        if is_gemini and 'tools' in body:
            data['candidates'][0]['groundingMetadata'] = getattr(self, 'grounding', {})
        return io.BytesIO(json.dumps(data).encode())

    def test_busqueda_solo_google_con_fuentes_del_proveedor(self):
        self.grounding = {'groundingChunks': [
            {'web': {'uri': 'https://example.org/guia', 'title': 'Guía oficial'}},
            {'web': {'uri': 'javascript:invalid', 'title': 'No abrir'}}],
            'searchEntryPoint': {'renderedContent': '<div>Google</div>'}}
        handler = object.__new__(proxy.AliothHandler)
        handler.headers = {}
        handler._read_body = lambda: b'{"prompt":"incendios","web":true,"preferredProvider":"groq"}'
        handler._send_json = lambda code, data: (code, data)
        code, data = handler._generate_ai_chat()
        self.assertEqual(code, 200)
        self.assertEqual(data['provider'], 'gemini')
        self.assertEqual(data['sources'], [{'url': 'https://example.org/guia', 'title': 'Guía oficial'}])
        self.assertEqual(data['suggestions'], '<div>Google</div>')
        body = self.attempts[0][1]
        self.assertEqual(body['tools'], [{'google_search': {}}])
        self.assertEqual(body['contents'], [{'parts': [{'text': 'incendios'}]}])

    def test_sin_fuentes_o_clave_no_sustituye_busqueda_con_chat(self):
        with self.assertRaisesRegex(RuntimeError, 'WEB_NO_SOURCES'):
            proxy._generate_chat_with_fallback('incendios', [], 'groq', web=True)
        with patch.object(proxy, 'GEMINI_KEYS', []), self.assertRaisesRegex(RuntimeError, 'WEB_KEY_REQUIRED'):
            proxy._generate_chat_with_fallback('incendios', [], 'groq', web=True)
        self.assertEqual(len(self.attempts), 1)

    def test_busqueda_bloquea_adjuntos_y_consultas_extensas(self):
        handler = object.__new__(proxy.AliothHandler)
        handler.headers = {}
        handler._send_json = lambda code, data: code
        for prompt, images in [('texto', ['/9j/2Q==']), ('x'*221, []), ('texto\narchivo', []), ('a@example.org', [])]:
            handler._read_body = lambda: json.dumps(dict(prompt=prompt, images=images, web=True)).encode()
            self.assertEqual(handler._generate_ai_chat(), 400)
        self.assertFalse(self.attempts)

    def assert_chat_response(self, provider, model, alternative):
        handler = object.__new__(proxy.AliothHandler)
        handler.headers = {}
        handler._read_body = lambda: b'{"prompt":"Pregunta","preferredProvider":"gemini"}'
        handler._send_json = lambda code, data: (code, data)
        self.assertEqual(handler._generate_ai_chat(), (200, {
            'ok': True, 'text': 'Respuesta de prueba.', 'provider': provider,
            'model': model, 'alternative': alternative,
        }))

    def test_chat_informa_version_confirmada_sin_marcar_cambio_de_alias(self):
        self.reported_model = 'gemini-principal-001'
        self.assert_chat_response('gemini', 'gemini-principal-001', False)

    def test_chat_informa_modelo_alternativo_sin_version_reportada(self):
        self.failures.add('gemini-principal')
        self.assert_chat_response('gemini', 'gemini-respaldo', True)

    def test_chat_informa_modelo_del_proveedor_alternativo_sin_claves(self):
        self.failures.update(self.gemini_models)
        self.reported_model = 'groq-texto-002'
        self.assert_chat_response('groq', 'groq-texto-002', True)

    def test_servicio_ocupado_prueba_otro_modelo_de_gemini(self):
        self.failures.add('gemini-principal')
        self.assertEqual(proxy._generate_chat_with_fallback('Pregunta', [], 'gemini'), 'Respuesta de prueba.')
        self.assertEqual([model for model, _ in self.attempts], self.gemini_models)

    def test_todos_los_modelos_ocupados_prueba_otro_proveedor_configurado(self):
        self.failures.update(self.gemini_models)
        self.assertEqual(proxy._generate_chat_with_fallback('Pregunta', [], 'gemini'), 'Respuesta de prueba.')
        self.assertEqual([model for model, _ in self.attempts], self.gemini_models + ['groq-texto'])
        self.assertEqual(self.attempts[0][1]['systemInstruction']['parts'][0]['text'], proxy.CHAT_INSTRUCTIONS)
        self.assertEqual(self.attempts[-1][1]['messages'], [
            {'role': 'system', 'content': proxy.CHAT_INSTRUCTIONS}, {'role': 'user', 'content': 'Pregunta'}])

    def test_fallback_de_vision_conserva_la_imagen(self):
        self.failures.update(self.gemini_models)
        sample = '/9j/2Q=='
        self.assertEqual(proxy._generate_chat_with_fallback('Pregunta visual', [sample], 'gemini'), 'Respuesta de prueba.')
        model, body = self.attempts[-1]
        self.assertEqual(model, 'groq-imagen')
        self.assertEqual(body['messages'][-1]['content'][1]['image_url']['url'], 'data:image/jpeg;base64,' + sample)

    def test_preferencia_del_usuario_se_usa_primero(self):
        self.assertEqual(proxy._generate_chat_with_fallback('Pregunta', [], 'groq'), 'Respuesta de prueba.')
        self.assertEqual([model for model, _ in self.attempts], ['groq-texto'])

    def test_ausencia_de_claves_no_contacta_proveedores(self):
        with patch.multiple(proxy, GEMINI_KEYS=[], _TEXT_PROVIDER_SPECS=()):
            with self.assertRaisesRegex(RuntimeError, 'PROVIDER_KEY_REQUIRED'):
                proxy._generate_chat_with_fallback('Pregunta', [], 'gemini')
        self.assertEqual(self.attempts, [])

    def test_detener_evita_intentos_posteriores(self):
        self.cancelled = threading.Event()
        self.failures.add('gemini-principal')
        with self.assertRaises(proxy._AIChatCancelled):
            proxy._generate_chat_with_fallback('Pregunta', [], 'gemini', cancelled=self.cancelled)
        self.assertEqual([model for model, _ in self.attempts], ['gemini-principal'])


if __name__ == '__main__':
    unittest.main()
