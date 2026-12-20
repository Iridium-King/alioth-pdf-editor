"""Modelos compatibles con las funciones que ofrece el editor."""
import re
from datetime import date, datetime, timezone

BASE = {
    'gemini': 'https://generativelanguage.googleapis.com/v1beta',
    'groq': 'https://api.groq.com/openai/v1',
    'mistral': 'https://api.mistral.ai/v1',
    'openrouter': 'https://openrouter.ai/api/v1',
    'nvidia': 'https://integrate.api.nvidia.com/v1',
    'huggingface': 'https://router.huggingface.co/v1',
}
DEFAULTS = {
    'gemini': ('gemini-helium', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'),
    'groq': ('openai/gpt-oss-20b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-120b'),
    'mistral': ('mistral-small-latest',),
    'openrouter': ('qwen/qwen3.8-27b:free', 'openai/gpt-oss-20b:free'),
    'nvidia': ('meta/llama-3.3-70b-instruct',),
    'huggingface': ('meta-llama/Llama-3.3-70B-Instruct:novita',),
}
VISION = {'gemini': DEFAULTS['gemini'], 'groq': ('qwen/qwen3.8-27b',)}
GEMINI_PAID = ('gemini-4-neon', 'gemini-4-carbon')
# https://aistudio.google.com/docs/deprecations
SUPERSEDED = {'gemini-3.7-flash': 'gemini-3.8-flash', 'gemini-3.5-flash': 'gemini-3.6-flash',
              'gemini-2.5-flash': 'gemini-helium', 'gemini-2.5-flash-lite': 'gemini-3.5-flash-lite',
              'gemini-2.5-pro': 'gemini-helium',
              'gemini-3-pro-preview': 'gemini-3.1-pro-preview', 'gemini-3.1-flash-lite-preview': 'gemini-3.1-flash-lite',
              'gemini-4-argon': 'gemini-4-carbon'}
RETIREMENTS = {'gemini-3.1-flash-lite': '2027-05-07'}
NON_CHAT = re.compile(r'embed|moderation|guard|whisper|rerank|robotics|computer-use|research|'
                      r'(?:^|[-/])(tts|image|audio|live|ocr|safety|speech|transcribe|video|music|realtime)(?:-|$)')


def tasks(provider):
    return ('chat', 'translation', 'vision') if provider in VISION else ('chat', 'translation')


def _date(value):
    try:
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return datetime.fromtimestamp(value, timezone.utc).date()
        return date.fromisoformat(str(value)[:10])
    except (ValueError, OverflowError, OSError):
        return None


def _rank(provider, model, item):
    defaults = DEFAULTS[provider]
    if provider == 'gemini':
        if model in defaults:
            return (0, defaults.index(model))
        version = re.match(r'gemini-(\d+)(?:\.(\d+))?', model)
        tier = 1 if model.endswith(('-flash', '-flash-lite')) else 2 if model.endswith('-neon') else 3
        return (tier, -int(version[1]), -int(version[2] or 0)) if version else (4,)
    pricing = item.get('pricing') or {}
    if provider == 'huggingface':
        pricing = next((p.get('pricing') for p in item['providers'] if p.get('provider') == 'novita'), {}) or {}
    try:
        price = float(pricing.get('prompt', pricing.get('input'))) + float(pricing.get('completion', pricing.get('output')))
    except (KeyError, TypeError, ValueError):
        price = float('inf')
    priority = defaults.index(model) if model in defaults else len(defaults)
    return (price, priority, 'small' not in model, -int(item.get('created') or 0))


def select(provider, items):
    today = datetime.now(timezone.utc).date()
    ranked = {task: {} for task in tasks(provider)}
    notices = {}
    for item in items:
        if not isinstance(item, dict) or item.get('active') is False:
            continue
        model = item.get('name' if provider == 'gemini' else 'id')
        if not isinstance(model, str):
            continue
        model = model.removeprefix('models/')
        if not re.fullmatch(r'[\w.-]+(?:/[\w.-]+)?(?::[\w.-]+)?', model, re.ASCII) or len(model) > 120:
            continue
        name = model.lower()
        if NON_CHAT.search(name) or item.get('status') in ('retired', 'disabled', 'inactive', 'offline'):
            continue
        caps = item.get('capabilities') or {}
        arch = item.get('architecture') or {}
        inputs = item.get('input_modalities', item.get('inputModalities', arch.get('input_modalities')))
        outputs = item.get('output_modalities', item.get('outputModalities', arch.get('output_modalities')))
        if outputs is not None and 'text' not in [str(x).lower() for x in outputs]:
            continue
        if caps.get('completion_chat') is False:
            continue
        if provider == 'gemini':
            if not re.fullmatch(r'gemini-[\w.-]+', model) or 'generateContent' not in (item.get('supportedGenerationMethods') or []):
                continue
            if name.startswith(('gemini-1.', 'gemini-2.0-', 'gemini-2.5-flash-', 'gemini-2.5-pro-')) and name != 'gemini-2.5-flash-lite':
                continue
        elif provider == 'groq':
            if name in ('gemma2-9b-it', 'meta-llama/llama-4-scout-17b-16e-instruct',
                        'meta-llama/llama-4-maverick-17b-128e-instruct'):
                continue
            if not (name.startswith(('openai/gpt-oss-', 'qwen/qwen', 'llama-', 'meta-llama/llama-', 'moonshotai/kimi-')) or outputs):
                continue
        elif provider == 'openrouter':
            if not name.endswith(':free') or not (outputs or model in DEFAULTS[provider]):
                continue
            if any(float((item.get('pricing') or {}).get(field) or 0) > 0 for field in ('prompt', 'completion', 'request')):
                continue
        elif provider == 'huggingface':
            if not name.endswith('-instruct') or not name.startswith(('meta-llama/', 'qwen/')):
                continue
            if not any(p.get('provider') == 'novita' and p.get('status') in ('live', 'available')
                       for p in item.get('providers') or [] if isinstance(p, dict)):
                continue
            model += ':novita'
        elif provider == 'nvidia':
            if not name.startswith(('meta/llama-', 'qwen/qwen')) or 'instruct' not in name:
                continue
        elif provider == 'mistral' and not name.startswith(('mistral-small', 'ministral-', 'mistral-medium', 'mistral-large')):
            continue

        expiry = _date(item.get('expiration_date') or item.get('shutdownDate') or item.get('retirement_date')
                       or item.get('shutdown_date') or item.get('expirationDate'))
        if expiry and expiry <= today:
            notices[model] = 'Modelo retirado'
            continue
        pending = _date(item.get('deprecation') or item.get('deprecationDate') or item.get('deprecation_date')
                        or RETIREMENTS.get(model)) or expiry
        deprecated = (model in SUPERSEDED or item.get('deprecated') or item.get('status') == 'deprecated'
                      or (item.get('deprecation_replacement_model') and not pending) or item.get('deprecation') is True
                      or re.search(r'\bdeprecated\b', str(item.get('description', '')), re.I))
        if deprecated or (pending and pending <= today):
            notices[model] = 'Modelo obsoleto'
            continue
        if pending:
            notices[model] = 'Retiro previsto desde ' + pending.isoformat()
        if provider == 'gemini' and model in GEMINI_PAID:
            notices[model] = ' · '.join(filter(None, (notices.get(model), 'Requiere el plan de pago de la API')))
        if provider == 'groq' and name in ('llama-3.3-70b-versatile', 'llama-3.1-8b-instant'):
            notices[model] = 'Disponibilidad limitada según el plan'
        score = (model in notices, bool(re.search(r'preview|experimental|-(exp|beta)\b', name)),
                 _rank(provider, model, item), name)
        modes = {str(x).lower() for x in inputs} if inputs is not None else None
        if modes is None or 'text' in modes:
            ranked['chat'][model] = score
            ranked['translation'][model] = score
        if provider in VISION:
            image = ('image' in modes if modes is not None else
                     provider == 'gemini' and bool(re.search(r'-(flash|pro|neon|carbon|hydrogen)\b', name))
                     or model in VISION[provider])
            if image and caps.get('vision') is not False and (modes is None or 'text' in modes):
                ranked['vision'][model] = score
    return {task: sorted(scores, key=scores.get)[:6] for task, scores in ranked.items()}, notices
