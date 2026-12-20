import configparser
import io
import json
import sys
import unittest
import urllib.error
from collections import OrderedDict
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import _proxy as proxy
from _ai_models import DEFAULTS, select


def response(data):
    return io.BytesIO(json.dumps(data).encode())


def gemini(name, **extra):
    return {'name': 'models/' + name, 'supportedGenerationMethods': ['generateContent'], **extra}


def failure(code=404, reason='model_not_found'):
    return urllib.error.HTTPError('mock', code, 'mock', {}, response({'error': {'code': reason}}))


class ModelChecks(unittest.TestCase):
    def setUp(self):
        self.opener = self.enterContext(patch.object(proxy.urllib.request, 'build_opener')).return_value
        self.send = self.enterContext(patch.object(proxy.urllib.request, 'urlopen', side_effect=AssertionError('network')))
        self.enterContext(patch.multiple(proxy, _KEY_HEALTH=OrderedDict(), _KEY_CHECKS={}, _EVENT_QUEUES={},
            _MODEL_CATALOGUES=OrderedDict(), _TRANSLATION_MODEL_STATES={}, _TRANSLATION_MODEL_RESULTS={},
            _TRANSLATION_PROVIDER_RATE_LIMITS={}, _TRANSLATION_PROVIDER_PROBES={}, _TRANSLATION_PROVIDER_COOLDOWNS={}))
        self.cfg = configparser.ConfigParser()
        self.cfg.read_dict({'gemini': {'api_key': 'fake-a', 'api_key_2': 'fake-b'}})
        self.enterContext(patch.object(proxy, 'load_config', return_value=self.cfg))
        self.handler = object.__new__(proxy.AliothHandler)
        self.handler._send_json = lambda code, data: (code, data)

    def rows(self):
        result = proxy._secure_credential_status(self.cfg)
        self.assertNotIn('fake-', json.dumps(result))
        return result['slots']['gemini']

    def check(self, expected=200, **extra):
        data = {'provider': 'gemini', 'slot': self.rows()[0]['slot'], **extra}
        self.handler._read_body = lambda: json.dumps(data).encode()
        code, result = self.handler._check_secure_credential()
        self.assertEqual(code, expected)
        return result

    def test_pages_capabilities_and_key_isolation(self):
        self.opener.open.side_effect = [
            response({'models': [gemini('gemini-3.7-flash'), gemini('gemini-embedding')], 'nextPageToken': 'x&y'}),
            response({'models': [gemini('gemini-3.8-flash'), gemini('gemini-4-neon', inputModalities=['TEXT']),
                                 gemini('gemini-5-flash', deprecated=True), gemini('gemini-6-flash', shutdownDate='2000-01-01')]})]
        self.assertEqual(self.check()['checkStatus'], 'verified')
        first, second = self.rows()
        models = first['models']
        self.assertEqual(models['vision']['model'], 'gemini-3.8-flash')
        self.assertFalse(models['vision']['previous'])
        self.assertEqual(models['chat']['model'], 'gemini-3.8-flash')
        self.assertEqual(models['translation']['backup'], 'gemini-4-neon')
        self.assertIn('pago', models['translation']['backupWarning'])
        self.assertNotIn('models', second)
        self.assertEqual(proxy._list_gemini_models('fake-a'), ['gemini-3.8-flash', 'gemini-4-neon'])
        self.assertEqual(proxy._list_gemini_vision_models('fake-a'), ['gemini-3.8-flash'])
        self.assertIn('pageToken=x%26y', self.opener.open.call_args.args[0].full_url)
        for call in self.opener.open.call_args_list:
            request = call.args[0]
            self.assertEqual(request.get_header('X-goog-api-key'), 'fake-a')
            self.assertNotIn('fake-', request.full_url)
            self.assertIsNone(request.data)
        self.send.assert_not_called()

    def test_helium_before_hydrogen_and_flash_only_when_compatible(self):
        items = [gemini(name) for name in ('gemini-4-carbon', 'gemini-4-neon', 'gemini-3.6-flash',
                                           'gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-helium')]
        groups, notices = select('gemini', items)
        for models in groups.values():
            self.assertEqual(models[:4], ['gemini-helium', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash'])
        self.assertIn('pago', notices['gemini-4-neon'])
        self.assertNotIn('gemini-4-neon', DEFAULTS['gemini'])
        items[-1]['inputModalities'] = ['TEXT']
        self.assertEqual(select('gemini', items)[0]['vision'][0], 'gemini-4-hydrogen')
        items[-1]['active'] = False
        self.assertEqual(select('gemini', items)[0]['chat'][0], 'gemini-4-hydrogen')

    def test_gemini_limits_show_only_provider_evidence_and_respect_delay(self):
        proxy._cache_models('gemini', 'fake-a', [gemini('gemini-helium'), gemini('gemini-4-hydrogen')])
        payload = {'error': {'message': 'fake-private', 'details': [
            {'violations': [{'quotaId': 'GenerateContentInputTokensPerMinutePerProjectPerModel'}]},
            {'retryDelay': '71.2s'}]}}
        self.opener.open.side_effect = urllib.error.HTTPError('mock', 429, 'mock', {}, response(payload))
        result = self.check(task='chat', expectedModel='gemini-helium')
        self.assertEqual(result['tests']['chat']['limitKind'], 'tokens')
        self.assertNotIn('fake-private', json.dumps(result))
        self.assertEqual(result['models']['chat']['model'], 'gemini-4-hydrogen')
        self.assertEqual(result['models']['chat']['retryAfter'], 72)
        self.assertEqual(json.loads(self.opener.open.call_args.args[0].data)['generationConfig']['thinkingConfig'],
                         {'thinkingLevel': 'minimal'})
        self.opener.open.assert_called_once()
        self.assertEqual(proxy._gemini_limit(b'{"error":{"message":"quota exceeded, limit: 0"}}'), ('zero', 0))
        self.assertEqual(proxy._gemini_limit(b'{"error":{"message":"RESOURCE_EXHAUSTED"}}'), ('', 0))
        self.assertEqual(proxy._gemini_limit(b'not-json'), ('', 0))
        for suffix, kind in [('Day', 'day'), ('Minute', 'minute')]:
            payload['error']['details'][0]['violations'][0]['quotaId'] = 'RequestsPer' + suffix
            self.assertEqual(proxy._gemini_limit(json.dumps(payload)), (kind, 72))

    def test_no_compatible_model_never_generates_or_invents_defaults(self):
        self.opener.open.return_value = response({'models': [gemini('gemini-embedding-2'), gemini('gemini-4-image'),
            gemini('gemini-7-flash', supportedGenerationMethods=['embedContent']), gemini('gemini-2.5-flash')]})
        result = self.check()
        self.assertEqual(result['checkStatus'], 'verified')
        self.assertTrue(all(not x['model'] for x in result['models'].values()))
        self.assertEqual(self.check(task='vision')['checkStatus'], 'resource')
        with self.assertRaises(RuntimeError):
            proxy._gemini_generate_json(b'{}', ['fake-a'])
        self.opener.open.assert_called_once()
        self.send.assert_not_called()

    def test_functional_checks_are_explicit_and_independent(self):
        self.check(400, task='url')
        self.check(400, task='chat', model='other')
        self.check(400, task='translation', prompt='private')
        self.opener.open.assert_not_called()
        self.opener.open.side_effect = [response({'models': [gemini('gemini-4-neon')]})] + [
            response({'candidates': [{'content': {'parts': [{'text': answer}]}}]})
            for answer in ('OK', 'hola', 'rojo', '', 'Azul')]
        self.check()
        for task in ('chat', 'translation', 'vision'):
            self.assertEqual(self.check(task=task)['checkStatus'], 'responded')
            request = self.opener.open.call_args.args[0]
            self.assertEqual(request.get_header('X-goog-api-key'), 'fake-a')
            self.assertEqual(b'inline_data' in request.data, task == 'vision')
            self.assertIn('/gemini-4-neon:generateContent', request.full_url)
        self.assertEqual(self.check(task='chat')['checkStatus'], 'response')
        self.assertEqual(self.check(task='vision')['checkStatus'], 'unexpected')
        self.assertEqual(self.rows()[0]['tests']['translation']['status'], 'responded')
        self.assertEqual(self.opener.open.call_count, 6)

    def test_retired_on_generation_retries_same_key_and_does_not_ban_another(self):
        for key in ('fake-a', 'fake-b'):
            proxy._cache_models('gemini', key, [gemini('gemini-helium'), gemini('gemini-3.8-flash')])
        self.send.side_effect = [failure(400, 'model_decommissioned'),
            response({'candidates': [{'content': {'parts': [{'text': 'OK'}]}}]})]
        self.assertEqual(proxy._gemini_generate_json(b'{}', ['fake-a'], vision=True)[1], 'gemini-3.8-flash')
        a, b = self.rows()
        self.assertEqual(a['models']['vision']['previous'], 'gemini-helium')
        self.assertEqual(b['models']['vision']['model'], 'gemini-helium')
        self.assertTrue(all(call.args[0].get_header('X-goog-api-key') == 'fake-a' for call in self.send.call_args_list))

    def test_probe_timeout_changes_only_one_task_and_verified_backup_is_used(self):
        first, backup = 'gemini-helium', 'gemini-4-hydrogen'
        clock = self.enterContext(patch.object(proxy.time, 'monotonic', return_value=100))
        for key in ('fake-a', 'fake-b'):
            proxy._cache_models('gemini', key, [gemini(first), gemini(backup)])
        self.opener.open.side_effect = [TimeoutError(),
            response({'candidates': [{'content': {'parts': [{'text': 'hola'}]}}]})]
        result = self.check(task='translation', expectedModel=first)
        self.assertEqual(result['checkStatus'], 'timeout')
        self.assertEqual(result['tests']['translation']['model'], first)
        self.assertEqual(result['models']['translation']['model'], backup)
        self.assertTrue(result['models']['translation']['temporary'])
        self.assertEqual(result['models']['translation']['retryAfter'], 60)
        self.assertEqual(result['models']['vision']['model'], first)
        self.assertEqual(self.rows()[1]['models']['translation']['model'], first)
        self.assertEqual(self.check(409, task='translation', expectedModel=first)['error'], 'MODEL_CHANGED')
        self.opener.open.assert_called_once()
        self.assertEqual(self.check(task='translation', expectedModel=backup)['checkStatus'], 'responded')
        clock.return_value = 162
        self.assertEqual(self.rows()[0]['models']['translation']['model'], backup)
        self.send.side_effect = [response({'candidates': [{'content': {'parts': [{'text': 'texto'}]}}]})]
        self.assertEqual(proxy._gemini_generate_json(b'{}', ['fake-a'], translation=True)[1], backup)
        self.send.assert_called_once()
        clock.return_value = 1001
        self.assertEqual(self.check(409, task='translation', expectedModel=backup)['error'], 'MODEL_CHANGED')
        self.assertEqual(self.opener.open.call_count, 2)

    def test_quota_pause_covers_model_across_functions_and_respects_retry_after(self):
        clock = self.enterContext(patch.object(proxy.time, 'monotonic', return_value=100))
        first, backup = 'gemini-helium', 'gemini-4-hydrogen'
        proxy._cache_models('gemini', 'fake-a', [gemini(first), gemini(backup)])
        error = failure(429, 'quota')
        error.headers['Retry-After'] = '97'
        self.opener.open.side_effect = error
        result = self.check(task='chat', expectedModel=first)
        self.assertEqual(result['tests']['chat']['status'], 'quota')
        for data in result['models'].values():
            self.assertEqual((data['model'], data['previous'], data['retryAfter']), (backup, first, 97))
        self.opener.open.assert_called_once()
        clock.return_value = 198
        self.assertEqual(self.rows()[0]['models']['chat']['model'], first)

    def test_generation_timeout_uses_one_backup_within_budget(self):
        first, backup = 'gemini-helium', 'gemini-4-hydrogen'
        proxy._cache_models('gemini', 'fake-a', [gemini(first), gemini(backup)])
        self.opener.open.side_effect = [response({'candidates': [{'content': {'parts': [{'text': 'OK'}]}}]})]
        self.assertEqual(self.check(task='chat')['checkStatus'], 'responded')
        self.send.side_effect = [urllib.error.URLError(TimeoutError()),
            response({'candidates': [{'content': {'parts': [{'text': 'OK'}]}}]})]
        budget = proxy._ChatGenerationBudget(None, False)
        self.assertEqual(proxy._gemini_generate_json(b'{}', ['fake-a'], budget=budget)[1], backup)
        self.assertEqual(budget.attempts, 2)
        self.assertTrue(self.rows()[0]['tests']['chat']['invalidated'])
        self.assertEqual(self.rows()[0]['models']['chat']['model'], backup)
        self.assertEqual(self.rows()[0]['models']['translation']['model'], first)

    def test_groq_timeout_and_empty_probe_match_live_selection(self):
        first, backup = DEFAULTS['groq'][:2]
        proxy._cache_models('groq', 'fake-g', [{'id': first}, {'id': backup}])
        self.opener.open.return_value = response({'choices': [{'message': {'content': ''}}]})
        self.assertEqual(proxy._probe_credential('groq', 'fake-g', task='chat'), 'response')
        self.assertEqual(proxy._model_diagnostics('groq', 'fake-g')['chat']['model'], backup)
        self.send.side_effect = [failure(504), response({'choices': [{'message': {'content': 'OK'}}]})]
        result = proxy._openai_generate_json('groq', ['fake-g'], 'https://mock.invalid/chat', DEFAULTS['groq'],
            'test', 0, translation=True, budget=proxy._TranslationGenerationBudget())
        self.assertEqual(result[2], backup)
        self.assertEqual(proxy._model_diagnostics('groq', 'fake-g')['translation']['model'], backup)

    def test_rejected_key_does_not_retry_other_models(self):
        proxy._cache_models('gemini', 'fake-a', [gemini('gemini-4-neon'), gemini('gemini-3.8-flash')])
        self.send.side_effect = failure(401, 'invalid_key')
        with self.assertRaises(RuntimeError):
            proxy._gemini_generate_json(b'{}', ['fake-a'], budget=proxy._ChatGenerationBudget(None, False))
        self.send.assert_called_once()
        self.assertEqual(self.rows()[0]['status'], 'rejected')

    def test_legacy_gemini_retries_catalogue_choice(self):
        self.send.side_effect = [response({'models': [gemini('gemini-helium'), gemini('gemini-3.8-flash')]}),
            failure(), response({'candidates': [{'content': {'parts': [{'text': 'OK'}]}}]})]
        self.handler.path = '/v1beta/models/auto:generateContent?key=fake-a'
        self.handler._read_body = lambda: b'{}'
        self.assertEqual(self.handler._proxy_gemini()[0], 200)
        urls = [call.args[0].full_url for call in self.send.call_args_list]
        self.assertIn('/gemini-helium:', urls[1])
        self.assertIn('/gemini-3.8-flash:', urls[2])

    def test_catalogue_success_does_not_hide_a_failed_model(self):
        catalog = {'models': [gemini('gemini-4-neon')]}
        self.opener.open.side_effect = [response(catalog), failure(), response(catalog)]
        self.check()
        self.assertEqual(self.check(task='chat')['checkStatus'], 'resource')
        self.check()
        active = self.rows()[0]
        self.assertEqual(active['status'], 'resource')
        self.assertTrue(active['models']['chat']['waiting'])
        self.assertFalse(active['models']['chat']['model'])

    def test_groq_legacy_and_other_providers_use_catalogue(self):
        self.send.side_effect = [response({'data': [{'id': 'openai/gpt-oss-20b', 'active': False},
            {'id': 'qwen/qwen3.8-27b'}]}), response({'choices': [{'message': {'content': 'OK'}}]})]
        self.handler.headers = {'Authorization': 'Bearer fake-groq'}
        self.handler._read_body = lambda: b'{"model":"ignored","messages":[{"role":"user","content":"OK"}],"max_tokens":123}'
        self.assertEqual(self.handler._proxy_completions('groq')[1]['model'], 'qwen/qwen3.8-27b')
        self.assertEqual(json.loads(self.send.call_args.args[0].data)['max_tokens'], 123)
        self.assertEqual(self.handler._proxy_completions('external')[0], 400)
        self.assertEqual(proxy._model_diagnostics('groq', 'fake-groq')['translation']['model'], 'qwen/qwen3.8-27b')

    def test_missing_and_paid_models_are_excluded(self):
        groups, _ = select('openrouter', [{'id': 'paid', 'output_modalities': ['text']},
            {'id': DEFAULTS['openrouter'][0], 'pricing': {'prompt': '1'}}, {'id': DEFAULTS['openrouter'][1]}])
        self.assertEqual(groups['chat'], [DEFAULTS['openrouter'][1]])
        self.assertNotIn('vision', groups)
        groups, _ = select('huggingface', [{'id': 'meta-llama/Llama-3.3-70B-Instruct',
            'providers': [{'provider': 'novita', 'status': 'live'}]}])
        self.assertEqual(groups['chat'], list(DEFAULTS['huggingface']))
        groups, notices = select('mistral', [{'id': 'mistral-small-latest', 'capabilities': {'completion_chat': False}},
            {'id': 'ministral-8b', 'deprecation': '2099-01-01'}, {'id': 'mistral-medium-latest'}])
        self.assertEqual(groups['chat'], ['mistral-medium-latest', 'ministral-8b'])
        self.assertIn('2099-01-01', notices['ministral-8b'])

    def test_nvidia_listing_is_not_proof_of_authorization(self):
        self.opener.open.return_value = response({'data': [{'id': DEFAULTS['nvidia'][0]}]})
        self.assertEqual(proxy._probe_credential('nvidia', 'fake-nv'), 'catalog')
        self.assertIsNone(self.opener.open.call_args.args[0].data)

    def test_reloading_credentials_preserves_all_free_alternatives(self):
        self.cfg.read_dict({'openrouter': {'api_key': 'fake-or'}})
        for name in ('_CFG', '_TEXT_PROVIDER_SPECS', 'AZURE_ENDPOINTS', 'FISHAUDIO_KEYS', 'AZURE_KEYS',
                     'GEMINI_KEYS', 'GROQ_KEYS', 'NVIDIA_KEYS', 'MISTRAL_KEYS', 'OPENROUTER_KEYS', 'HUGGINGFACE_KEYS'):
            self.enterContext(patch.object(proxy, name, getattr(proxy, name)))
        self.handler._reload_credentials()
        _, keys, _, models = next(spec for spec in proxy._TEXT_PROVIDER_SPECS if spec[0] == 'openrouter')
        self.assertEqual(list(keys), ['fake-or'])
        self.assertEqual(models, DEFAULTS['openrouter'])
        self.assertGreater(len(models), 1)
        self.assertTrue(all(model.endswith(':free') for model in models))

    def test_failing_catalogue_pagination_never_publishes_incomplete_models(self):
        page = {'models': [gemini('gemini-4-neon')], 'nextPageToken': 'repeat'}
        self.opener.open.side_effect = [response(page), response(page)]
        self.assertEqual(self.check()['checkStatus'], 'response')
        self.assertNotIn('models', self.rows()[0])
