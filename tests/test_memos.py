"""MemOS contract, isolation, lifecycle and raw-ledger verification, without API calls."""

import json
from itertools import count

import httpx
import pytest

from protocol.audit import audit
from protocol.fakes import FAKE_ENV, FakeLLM, fake_config
from protocol.ledger import read_ledger
from protocol.memos import search_results
from protocol.pipeline import Run, StageError
from protocol.report import build_report
from protocol.transport import CallFailed
from protocol.verify import verify_run

from .conftest import ToyBenchmark, toy_responder


class FakeMemos:
    def __init__(self, failed=False):
        self.failed = failed
        self.docs = {}
        self.tasks = {}
        self.requests = []
        self.task_ids = count()

    def handle(self, request):
        body = json.loads(request.content)
        self.requests.append((request.url.path, body, request.headers.get('Authorization')))
        if request.url.path == '/add/message':
            task = f'task-{next(self.task_ids)}'
            self.docs.setdefault(body['user_id'], []).append(body)
            self.tasks[task] = 0
            data = {'success': True, 'task_id': task, 'status': 'running'}
        elif request.url.path == '/get/status':
            task = body['task_id']
            self.tasks[task] += 1
            state = 'failed' if self.failed else 'completed' if self.tasks[task] >= 2 else 'running'
            data = {'task_id': task, 'status': state}
        elif request.url.path == '/search/memory':
            data = {'memory_detail_list': [
                {'id': f'mem-{i}', 'memory_value': d['messages'][0]['content'], 'info': d['info']}
                for i, d in enumerate(self.docs.get(body['user_id'], []))
            ], 'preference_detail_list': []}
        elif request.url.path == '/delete/memory':
            self.docs.pop(body['user_id'], None)
            data = None
        else:
            raise AssertionError(f'Unexpected MemOS path {request.url.path}')
        return httpx.Response(200, json={'code': 0, 'message': 'ok', 'data': data})


@pytest.fixture
def memos_run(tmp_path):
    made = []

    def make(*, failed=False, edit=None, handler=None):
        memory, llm = FakeMemos(failed), FakeLLM(toy_responder)
        cfg = fake_config('toy', 'memos-test')
        cfg['memory'] = {'provider': 'memos'}
        cfg['memos'] = {**cfg.pop('supermemory'), 'base_url': 'https://fake.memos.test'}
        cfg['search'] = {'memory_limit_number': 20, 'include_memory_view': ['detail_factual', 'preference'], 'relativity': 0}
        cfg['ingest']['max_in_flight'] = 1
        cfg['ingest']['wait_poll_seconds'] = 0
        if edit:
            edit(cfg)

        def route(request):
            if request.url.host == 'fake.llm.test':
                return llm.handle(request)
            return handler(request) if handler else memory.handle(request)

        http = httpx.Client(transport=httpx.MockTransport(route))
        run = Run(tmp_path / 'run', cfg, ToyBenchmark, http_client=http, env=FAKE_ENV,
                  sleep=lambda s: None, log=lambda s: None)
        made.append((run, http))
        return run, memory, llm

    yield make
    for run, http in made:
        run.close()
        http.close()


def test_memos_full_run_verifies_audits_reports_and_resumes(memos_run):
    run, memory, llm = memos_run()
    run.run()
    report = verify_run(run.dir, ToyBenchmark({}, None).aggregate)
    assert report['ok'], [c for c in report['checks'] if not c['ok']]
    assert all(ok for _, ok, _ in audit(run.dir))
    page = build_report(run.dir, ToyBenchmark({}, None).aggregate)
    assert 'MemOS Cloud' in page.read_text()
    assert 'What MemOS returned' in (page.parent / 'q/q1.html').read_text()
    before = len(memory.requests), len(llm.requests)
    run.run()
    assert before == (len(memory.requests), len(llm.requests))
    ledger = list(read_ledger(run.dir / 'ledger.jsonl'))
    assert all(r['request']['headers'].get('Authorization') == '<redacted>' for r in ledger)
    add = next(r for r in ledger if r['purpose'] == 'ingest.add' and r['tags']['unit'] == 'alice'
               and r['request']['body']['info']['document_id'] == 's1')
    assert add['kind'] == 'memos' and add['request']['url'].endswith('/add/message')
    assert add['request']['body']['messages'][0]['chat_time'] == '2023-01-01T00:00:00Z'
    assert add['response']['body']['data']['task_id']
    assert 'supportingContext' not in add['request']['body']


def test_user_scoped_search_and_cleanup(memos_run):
    run, memory, _ = memos_run()
    run.run()
    alice, bob = run.namespace('alice'), run.namespace('bob')
    assert alice != bob
    bodies = [b for p, b, _ in memory.requests if p == '/add/message']
    assert len({b['conversation_id'] for b in bodies}) == 3
    assert all(b['allow_public'] is False and b['async_mode'] is True for b in bodies)
    run.sm.delete_namespace(alice)
    assert alice not in memory.docs and bob in memory.docs
    result = run.sm.search(bob, {'query': 'tea'})
    assert 'oolong' in search_results(result.body)[0]['memory']


def test_task_failure_stops_before_freeze_and_model_calls(memos_run):
    run, _, llm = memos_run(failed=True)
    with pytest.raises(StageError, match='MemOS task'):
        run.run()
    assert not (run.dir / 'freeze.json').exists()
    assert not llm.requests


def test_business_errors_retry_and_are_recorded(memos_run):
    def error(request):
        return httpx.Response(200, json={'code': 40309, 'message': 'rate limit', 'data': None})

    run, _, _ = memos_run(handler=error)
    with pytest.raises(CallFailed):
        run.sm.search('test-user', {'query': 'tea'})
    ledger = list(read_ledger(run.dir / 'ledger.jsonl'))
    assert len(ledger) == 3
    assert all(r['error'] and r['response']['body']['code'] == 40309 for r in ledger)


def test_forged_ready_record_fails_raw_status_verification(memos_run):
    run, _, _ = memos_run()
    run.run()
    path = next((run.dir / 'ingest').glob('*.json'))
    data = json.loads(path.read_text())
    for state in data['ready']['docs'].values():
        state['ledger_seq'] = data['docs'][0]['ledger_seq']
    path.write_text(json.dumps(data))
    report = verify_run(run.dir, ToyBenchmark({}, None).aggregate)
    assert not report['ok']
    assert any(not c['ok'] and 'reported done' in c['check'] for c in report['checks'])


def test_readiness_cannot_be_borrowed_from_another_task(memos_run):
    run, _, _ = memos_run()
    run.run()
    path = run.dir / 'ingest/alice.json'
    data = json.loads(path.read_text())
    data['docs'][0]['server_id'] = data['docs'][1]['server_id']
    path.write_text(json.dumps(data))
    report = verify_run(run.dir, ToyBenchmark({}, None).aggregate)
    assert not report['ok']
    assert any(not c['ok'] and 'planned document' in c['check'] for c in report['checks'])


@pytest.mark.parametrize('setting,value', [('memory_limit_number', 26), ('memory_limit_number', 0),
                                          ('relativity', -0.1), ('relativity', 1.1), ('limit', 20)])
def test_invalid_search_settings_fail_before_calls(memos_run, setting, value):
    with pytest.raises(StageError):
        memos_run(edit=lambda cfg: cfg['search'].update({setting: value}))


def test_empty_results_and_original_metadata_are_preserved():
    assert search_results({'code': 0, 'data': {}}) == []
    results = search_results({'data': {
        'memory_detail_list': [{'memory_value': 'Alice moved in May.', 'create_time': '2026-12-18'}],
        'preference_detail_list': [{'preference': 'Tea', 'preference_type': 'implicit_preference'}],
        'preference_note': 'Preference summary',
    }})
    assert [r['memory'] for r in results] == ['Alice moved in May.', 'Tea', 'Preference summary']
    assert results[0]['metadata'] == {}  # Creation time is not the historical session date.
    assert results[1]['isInference'] is True


def test_session_dates_are_recovered_only_from_exact_source_ids():
    response = {'data': {'memory_detail_list': [
        {'memory_value': 'Moved to Lisbon.', 'conversation_id': 'run-alice:s1'},
        {'memory_value': 'Unlinked memory.', 'conversation_id': 'other-user:s1'},
    ]}}
    results = search_results(response, {'run-alice:s1': {'sessionDate': '1 January 2023'}})
    assert results[0]['metadata']['sessionDate'] == '1 January 2023'
    assert results[1]['metadata'] == {}
