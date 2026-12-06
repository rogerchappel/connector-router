import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { RISK_ORDER, planIntent, validatePlan, findCandidates, validateCatalog } from '../src/index.js';
const catalog = { connectors: [JSON.parse(fs.readFileSync('fixtures/connectors/crm.json','utf8')), JSON.parse(fs.readFileSync('fixtures/connectors/social.json','utf8'))] };
test('finds candidates from deterministic keywords', () => assert.equal(findCandidates('create a CRM task', catalog).length, 1));
test('routes a representative issue-tracker catalog action with required fields', () => {
  const tracker = JSON.parse(fs.readFileSync('fixtures/connectors/issue-tracker.json', 'utf8'));
  const fields = JSON.parse(fs.readFileSync('fixtures/fields/issue-tracker.json', 'utf8'));
  const result = planIntent({ intent: 'Please create an issue for this bug', catalog: [tracker], fields, maxRisk: 'internal_write' });
  assert.equal(result.ok, true);
  assert.equal(result.plan.action.connector, 'issue-tracker');
  assert.equal(result.plan.action.operation, 'create_issue');
  assert.deepEqual(result.plan.action.fields, fields);
  assert.deepEqual(result.plan.evidence, [{ source: 'issue-tracker.json', note: 'Matched keywords: create an issue' }]);
});
test('matches keywords case-insensitively at word boundaries', () => {
  const boundaryCatalog = [{
    id: 'crm',
    actions: [{ id: 'create-task', risk: 'draft', keywords: ['task'] }]
  }];
  for (const intent of ['TASK', 'create task, now', '(task)', 'task-based']) {
    assert.equal(findCandidates(intent, boundaryCatalog).length, 1, intent);
  }
  for (const intent of ['multitasking', 'taskforce', 'subtask', 'task_2']) {
    assert.equal(findCandidates(intent, boundaryCatalog).length, 0, intent);
  }
});
test('plans safe draft connector action', () => { const r=planIntent({intent:'create a CRM task', catalog, fields:{title:'Follow up'}, maxRisk:'internal_write'}); assert.equal(r.ok,true); assert.equal(r.plan.action.connector,'crm'); });
test('assigns distinct plan ids when the clock does not advance', (t) => {
  t.mock.method(Date, 'now', () => 1788664903793);
  const ids = Array.from({ length: 100 }, () => planIntent({
    intent: 'create a CRM task',
    catalog,
    fields: { title: 'Follow up' },
    maxRisk: 'internal_write'
  }).plan.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every(id => /^route_[0-9a-z]+_[0-9a-f]{32}$/.test(id)));
});
test('plan evidence lists only keywords that matched the intent', () => {
  const evidenceCatalog = [{
    id: 'crm',
    actions: [{ id: 'open', risk: 'draft', keywords: ['task', 'CRM', 'open'] }]
  }];
  const result = planIntent({ intent: 'Please OPEN the crm, not multitasking.', catalog: evidenceCatalog });
  assert.equal(result.ok, true);
  assert.equal(result.plan.evidence[0].note, 'Matched keywords: CRM, open');
});
test('plan evidence uses keyword boundary semantics for punctuation and larger words', () => {
  const evidenceCatalog = [{
    id: 'work',
    actions: [{ id: 'review', risk: 'draft', keywords: ['task', 'review'] }]
  }];
  const result = planIntent({ intent: 'REVIEW task-based work, not multitasking.', catalog: evidenceCatalog });
  assert.equal(result.ok, true);
  assert.equal(result.plan.evidence[0].note, 'Matched keywords: task, review');
});
test('rejects malformed planning inputs before matching', () => {
  for (const intent of [null, false, 7, {}, [], '', '   ']) {
    assert.deepEqual(planIntent({ intent, catalog }), {
      ok: false,
      errors: ['intent must be a non-empty string'],
      candidates: []
    });
  }
  for (const fields of [null, false, 7, 'title', []]) {
    assert.deepEqual(planIntent({ intent: 'create a CRM task', catalog, fields }), {
      ok: false,
      errors: ['fields must be an object'],
      candidates: []
    });
  }
});
test('reports all malformed planning inputs deterministically', () => {
  assert.deepEqual(planIntent({ intent: null, catalog, fields: [] }), {
    ok: false,
    errors: ['intent must be a non-empty string', 'fields must be an object'],
    candidates: []
  });
});
test('reports allowed matches as a deterministic ambiguity instead of selecting by catalog order', () => {
  const connectors = [
    { id: 'beta', actions: [{ id: 'notify', risk: 'draft', keywords: ['notify customer'] }] },
    { id: 'alpha', actions: [{ id: 'message', risk: 'draft', keywords: ['notify customer'] }] }
  ];
  const expected = {
    ok: false,
    errors: ['multiple connector actions match intent; clarify the request'],
    candidates: ['alpha.message', 'beta.notify']
  };
  for (const ordered of [connectors, [...connectors].reverse()]) {
    assert.deepEqual(planIntent({ intent: 'notify customer', catalog: ordered }), expected);
  }
});
test('orders equal-scoring candidates deterministically when catalog order changes', () => {
  const connectors = [
    { id: 'beta', actions: [{ id: 'notify', risk: 'draft', keywords: ['notify customer', 'notify'] }] },
    { id: 'alpha', actions: [{ id: 'message', risk: 'draft', keywords: ['notify customer', 'notify'] }] },
    { id: 'gamma', actions: [{ id: 'alert', risk: 'draft', keywords: ['notify'] }] }
  ];
  const intent = 'notify customer';
  const results = [connectors, [...connectors].reverse()].map(ordered =>
    findCandidates(intent, { connectors: ordered }).map(candidate => `${candidate.connector.id}.${candidate.action.id}`)
  );
  assert.deepEqual(results[0], ['alpha.message', 'beta.notify', 'gamma.alert']);
  assert.deepEqual(results[1], results[0]);
});
test('applies risk filtering before ambiguity detection', () => {
  const riskCatalog = { connectors: [
    { id: 'safe', actions: [{ id: 'notify', risk: 'draft', keywords: ['notify'] }] },
    { id: 'live', actions: [{ id: 'notify', risk: 'external_write', keywords: ['notify'] }] }
  ] };
  const result = planIntent({ intent: 'notify', catalog: riskCatalog, maxRisk: 'draft' });
  assert.equal(result.ok, true);
  assert.equal(result.plan.action.connector, 'safe');
});
test('reports missing fields', () => { const r=planIntent({intent:'create a CRM task', catalog, fields:{}, maxRisk:'internal_write'}); assert.equal(r.ok,false); assert.match(r.errors[0], /missing field/); });
test('rejects invalid required-field values while planning', () => {
  for (const title of [false, null, '', '   ', 0, [], {}]) {
    const result = planIntent({ intent: 'create a CRM task', catalog, fields: { title }, maxRisk: 'internal_write' });
    assert.deepEqual(result.errors, ['missing field: title'], JSON.stringify(title));
    assert.equal(result.ok, false);
  }
});
test('blocks actions above max risk', () => { const r=planIntent({intent:'publish social post', catalog, fields:{body:'hello'}, maxRisk:'draft'}); assert.equal(r.ok,false); assert.match(r.errors[0], /exceed/); });
test('reports over-risk matches as deterministic connector.action identifiers', () => {
  const connectors = [
    { id: 'social', actions: [{ id: 'post', risk: 'public_publish', keywords: ['post update'] }] },
    { id: 'crm', actions: [{ id: 'post', risk: 'external_write', keywords: ['post update'] }] }
  ];
  const expected = {
    ok: false,
    errors: ['matching actions exceed maxRisk'],
    candidates: ['crm.post', 'social.post']
  };
  for (const ordered of [connectors, [...connectors].reverse()]) {
    assert.deepEqual(planIntent({ intent: 'post update', catalog: ordered, maxRisk: 'draft' }), expected);
  }
});
test('rejects an unsupported maximum risk before planning', () => {
  const result = planIntent({ intent: 'create a CRM task', catalog, fields: { title: 'Follow up' }, maxRisk: 'bogus' });
  assert.deepEqual(result, { ok: false, errors: ['unsupported maxRisk: bogus'], candidates: [] });
});
test('accepts every supported risk as catalog metadata and maxRisk', () => {
  for (const risk of RISK_ORDER) {
    const riskCatalog = { connectors: [{
      id: 'supported',
      actions: [{ id: risk, risk, keywords: [risk] }]
    }] };
    const result = planIntent({ intent: risk, catalog: riskCatalog, maxRisk: risk });
    assert.equal(result.ok, true, risk);
    assert.equal(result.plan.action.risk, risk);
    assert.equal(result.plan.requiresApproval, ['external_write', 'public_publish'].includes(risk));
  }
});
test('rejects unknown and missing catalog risks before planning', () => {
  const malformedCatalog = { connectors: [{
    id: 'malformed',
    actions: [
      { id: 'unknown', risk: 'unrecognized', keywords: ['do it'] },
      { id: 'missing', keywords: ['do it'] }
    ]
  }] };
  const result = planIntent({ intent: 'do it', catalog: malformedCatalog, maxRisk: 'draft' });
  assert.deepEqual(result, {
    ok: false,
    errors: [
      'unsupported catalog risk for malformed.unknown: unrecognized',
      'unsupported catalog risk for malformed.missing: missing'
    ],
    candidates: []
  });
  assert.equal(result.plan, undefined);
});
test('validates catalog connector and action identifiers', () => {
  const malformedCatalog = { connectors: [
    { id: '', actions: [{ id: 'create', risk: 'draft' }] },
    { id: 'crm', actions: [{ id: ' ', risk: 'draft' }] }
  ] };
  assert.deepEqual(validateCatalog(malformedCatalog), [
    'catalog connector[0].id must be a non-empty string',
    'catalog connector[1].actions[0].id must be a non-empty string'
  ]);
});
test('rejects duplicate connector and action identifiers with their locations', () => {
  const duplicateCatalog = { connectors: [
    {
      id: 'crm',
      actions: [
        { id: 'create', risk: 'draft' },
        { id: 'create', risk: 'internal_write' }
      ]
    },
    { id: 'crm', actions: [{ id: 'list', risk: 'read' }] }
  ] };
  assert.deepEqual(validateCatalog(duplicateCatalog), [
    'catalog connector[0].actions[1].id duplicates catalog connector[0].actions[0].id: create',
    'catalog connector[1].id duplicates catalog connector[0].id: crm'
  ]);
});
test('rejects conflicting duplicate metadata before planning or stored-plan lookup', () => {
  const duplicateCatalog = { connectors: [{
    id: 'social',
    actions: [
      { id: 'publish', risk: 'read', keywords: ['publish'] },
      { id: 'publish', risk: 'public_publish', keywords: ['publish'] }
    ]
  }] };
  const errors = [
    'catalog connector[0].actions[1].id duplicates catalog connector[0].actions[0].id: publish'
  ];
  assert.deepEqual(planIntent({ intent: 'publish', catalog: duplicateCatalog, maxRisk: 'read' }), {
    ok: false,
    errors,
    candidates: []
  });
  assert.deepEqual(validatePlan({
    requiresApproval: false,
    action: { connector: 'social', operation: 'publish', risk: 'read', fields: {} }
  }, duplicateCatalog), { ok: false, errors });
});
test('rejects malformed optional action arrays before matching', () => {
  const cases = [
    {
      action: { id: 'create', risk: 'draft', keywords: 'create' },
      error: 'catalog connector[0].actions[0].keywords must be an array of non-empty strings'
    },
    {
      action: { id: 'create', risk: 'draft', keywords: ['create', 7], requiredFields: ['title', ''] },
      errors: [
        'catalog connector[0].actions[0].keywords must be an array of non-empty strings',
        'catalog connector[0].actions[0].requiredFields must be an array of non-empty strings'
      ]
    }
  ];
  for (const { action, error, errors = [error] } of cases) {
    assert.deepEqual(
      planIntent({ intent: 'create', catalog: { connectors: [{ id: 'crm', actions: [action] }] } }),
      { ok: false, errors, candidates: [] }
    );
  }
});
test('accepts missing and valid optional action arrays', () => {
  assert.deepEqual(validateCatalog({ connectors: [{
    id: 'crm',
    actions: [
      { id: 'list', risk: 'read' },
      { id: 'create', risk: 'draft', keywords: ['create'], requiredFields: ['title'] }
    ]
  }] }), []);
});
test('requires valid stored-plan metadata', () => {
  const base = JSON.parse(fs.readFileSync('fixtures/plans/crm-task-plan.json', 'utf8'));
  for (const [field, value, error] of [
    ['id', undefined, 'plan.id must be a non-empty string'],
    ['id', '', 'plan.id must be a non-empty string'],
    ['intent', undefined, 'plan.intent must be a non-empty string'],
    ['intent', 7, 'plan.intent must be a non-empty string'],
    ['evidence', undefined, 'plan.evidence must be a non-empty array'],
    ['evidence', [], 'plan.evidence must be a non-empty array'],
    ['evidence', [{ source: '', note: 'evidence note' }], 'plan.evidence[0].source must be a non-empty string'],
    ['evidence', [{ source: 'catalog.json', note: '' }], 'plan.evidence[0].note must be a non-empty string']
  ]) {
    const plan = { ...base, [field]: value };
    assert.deepEqual(validatePlan(plan, catalog), { ok: false, errors: [error] });
  }
  assert.deepEqual(validatePlan(base, catalog), { ok: true, errors: [] });
});
test('validates stored plans against catalog', () => { const plan=JSON.parse(fs.readFileSync('fixtures/plans/crm-task-plan.json','utf8')); assert.equal(validatePlan(plan,catalog).ok,true); });
test('rejects stored plans whose intent does not match the selected catalog action', () => {
  const plan = JSON.parse(fs.readFileSync('fixtures/plans/crm-task-plan.json', 'utf8'));
  assert.deepEqual(validatePlan({ ...plan, intent: 'publish a social post' }, catalog), {
    ok: false, errors: ['plan.intent does not match catalog action']
  });
  const generated = planIntent({ intent: 'create CRM task', catalog, fields: { title: 'Follow up' }, maxRisk: 'internal_write' });
  assert.equal(generated.ok, true);
  assert.deepEqual(validatePlan(generated.plan, catalog), { ok: true, errors: [] });
});
test('requires exact approval flags for stored external plans', () => {
  const base = { id: 'social-plan', intent: 'publish social post', evidence: [{ source: 'social.json', note: 'Matched publish keyword' }], action:{connector:'social',operation:'publish_post',risk:'public_publish',fields:{body:'hello'}} };
  for (const plan of [
    {...base, requiresApproval:false, approved:true},
    {...base, approved:true},
    {...base, requiresApproval:'true', approved:true},
    {...base, requiresApproval:true, approved:false},
    {...base, requiresApproval:true},
    {...base, requiresApproval:true, approved:'true'}
  ]) assert.equal(validatePlan(plan,catalog).ok, false);
  assert.equal(validatePlan({...base, requiresApproval:true, approved:true},catalog).ok,true);
});
test('rejects wrong-type approval flags for lower-risk stored plans', () => {
  const base = JSON.parse(fs.readFileSync('fixtures/plans/crm-task-plan.json','utf8'));
  assert.equal(validatePlan({...base, requiresApproval:'false'},catalog).ok,false);
  assert.equal(validatePlan({...base, approved:0},catalog).ok,false);
});
test('rejects malformed stored-plan structure before catalog lookup', () => {
  const malformedCatalog = null;
  for (const [plan, errors] of [
    [null, ['plan must be an object']],
    [[], ['plan must be an object']],
    [{}, ['plan.action must be an object']],
    [{ action: null }, ['plan.action must be an object']],
    [{ action: [] }, ['plan.action must be an object']],
    [{ action: { fields: null } }, ['plan.action.fields must be an object']],
    [{ action: { fields: [] } }, ['plan.action.fields must be an object']]
  ]) {
    assert.deepEqual(validatePlan(plan, malformedCatalog), { ok: false, errors });
  }
});
test('rejects invalid required-field values in stored plans', () => {
  for (const title of [false, null, '', '   ', 0, [], {}]) {
    const plan = {
      id: 'invalid-field-plan', intent: 'create a CRM task', evidence: [{ source: 'crm.json', note: 'matched create task' }],
      requiresApproval: false,
      approved: false,
      action: { connector: 'crm', operation: 'create_task', risk: 'internal_write', fields: { title } }
    };
    assert.deepEqual(validatePlan(plan, catalog), { ok: false, errors: ['missing field: title'] }, JSON.stringify(title));
  }
});
test('rejects malformed catalog arrays before validating stored plans', () => {
  const plan = { action: { connector: 'crm', operation: 'create', risk: 'draft', fields: {} } };
  const malformedCatalog = { connectors: [{
    id: 'crm',
    actions: [{ id: 'create', risk: 'draft', requiredFields: ['title', false] }]
  }] };
  assert.deepEqual(validatePlan(plan, malformedCatalog), {
    ok: false,
    errors: ['catalog connector[0].actions[0].requiredFields must be an array of non-empty strings']
  });
});
test('rejects unknown and missing catalog risks when validating stored plans', () => {
  const plan = { requiresApproval: false, action: { connector: 'malformed', operation: 'unknown', risk: 'unrecognized', fields: {} } };
  const malformedCatalog = { connectors: [{
    id: 'malformed',
    actions: [
      { id: 'unknown', risk: 'unrecognized' },
      { id: 'missing' }
    ]
  }] };
  assert.deepEqual(validatePlan(plan, malformedCatalog), {
    ok: false,
    errors: [
      'unsupported catalog risk for malformed.unknown: unrecognized',
      'unsupported catalog risk for malformed.missing: missing'
    ]
  });
});
test('rejects stored plans whose risk understates catalog metadata', () => {
  const plan = {
    id: 'social-plan', intent: 'publish social post', evidence: [{ source: 'social.json', note: 'Matched publish keyword' }],
    requiresApproval: false,
    approved: true,
    action: { connector: 'social', operation: 'publish_post', risk: 'read', fields: { body: 'hello' } }
  };
  const result = validatePlan(plan, catalog);
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, ['action risk does not match catalog', 'approval required']);
});
test('accepts approval-aware plans that match public publish metadata', () => {
  const plan = {
    id: 'social-plan', intent: 'publish social post', evidence: [{ source: 'social.json', note: 'Matched publish keyword' }],
    requiresApproval: true,
    approved: true,
    action: { connector: 'social', operation: 'publish_post', risk: 'public_publish', fields: { body: 'hello' } }
  };
  assert.deepEqual(validatePlan(plan, catalog), { ok: true, errors: [] });
});
test('cli plan emits JSON result', () => { const out=execFileSync('node',['src/cli.js','plan','create a CRM task','--catalog','fixtures/connectors','--fields','fixtures/fields/crm-task.json','--max-risk','internal_write'],{encoding:'utf8'}); assert.match(out,/crm/); });
test('cli applies keyword boundaries while retaining punctuation matches', () => {
  const miss = spawnSync('node', ['src/cli.js', 'plan', 'review multitasking research', '--catalog', 'fixtures/connectors'], { encoding: 'utf8' });
  assert.equal(miss.status, 2);
  assert.deepEqual(JSON.parse(miss.stdout), {
    ok: false,
    errors: ['no matching connector action'],
    candidates: []
  });

  const hit = spawnSync('node', [
    'src/cli.js', 'plan', 'CREATE a CRM task, please', '--catalog', 'fixtures/connectors',
    '--fields', 'fixtures/fields/crm-task.json', '--max-risk', 'internal_write'
  ], { encoding: 'utf8' });
  assert.equal(hit.status, 0);
  const plan = JSON.parse(hit.stdout).plan;
  assert.equal(plan.action.operation, 'create_task');
  assert.deepEqual(plan.evidence, [{ source: 'crm.json', note: 'Matched keywords: crm task, create a crm' }]);
});
test('cli evidence preserves a catalog filename that differs from the connector id', () => {
  const catalogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-router-catalog-'));
  try {
    fs.copyFileSync('fixtures/connectors/crm.json', path.join(catalogDir, 'custom-name.json'));
    const result = spawnSync('node', [
      'src/cli.js', 'plan', 'create a CRM task', '--catalog', catalogDir,
      '--fields', 'fixtures/fields/crm-task.json', '--max-risk', 'internal_write'
    ], { encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.equal(JSON.parse(result.stdout).plan.evidence[0].source, 'custom-name.json');
  } finally {
    fs.rmSync(catalogDir, { recursive: true, force: true });
  }
});
test('cli reports the same ambiguity when catalog file order is reversed', () => {
  const expected = {
    ok: false,
    errors: ['multiple connector actions match intent; clarify the request'],
    candidates: ['alpha.message', 'beta.notify']
  };
  for (const files of [
    [['01-beta.json', 'beta', 'notify'], ['02-alpha.json', 'alpha', 'message']],
    [['01-alpha.json', 'alpha', 'message'], ['02-beta.json', 'beta', 'notify']]
  ]) {
    const catalogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-router-catalog-'));
    try {
      for (const [file, connector, action] of files) {
        fs.writeFileSync(path.join(catalogDir, file), JSON.stringify({
          id: connector,
          actions: [{ id: action, risk: 'draft', keywords: ['notify customer'] }]
        }));
      }
      const result = spawnSync('node', ['src/cli.js', 'plan', 'notify customer', '--catalog', catalogDir], { encoding: 'utf8' });
      assert.equal(result.status, 2);
      assert.equal(result.stderr, '');
      assert.deepEqual(JSON.parse(result.stdout), expected);
    } finally {
      fs.rmSync(catalogDir, { recursive: true, force: true });
    }
  }
});
test('cli preserves connector identity for identical over-risk action IDs', () => {
  const catalogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-router-catalog-'));
  try {
    for (const [file, connector, risk] of [
      ['01-social.json', 'social', 'public_publish'],
      ['02-crm.json', 'crm', 'external_write']
    ]) {
      fs.writeFileSync(path.join(catalogDir, file), JSON.stringify({
        id: connector,
        actions: [{ id: 'post', risk, keywords: ['post update'] }]
      }));
    }
    const result = spawnSync('node', [
      'src/cli.js', 'plan', 'post update', '--catalog', catalogDir, '--max-risk', 'draft'
    ], { encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: false,
      errors: ['matching actions exceed maxRisk'],
      candidates: ['crm.post', 'social.post']
    });
  } finally {
    fs.rmSync(catalogDir, { recursive: true, force: true });
  }
});
test('cli rejects an unsupported --max-risk value', () => {
  const result = spawnSync('node',['src/cli.js','plan','create a CRM task','--catalog','fixtures/connectors','--fields','fixtures/fields/crm-task.json','--max-risk','bogus'],{encoding:'utf8'});
  assert.equal(result.status, 2);
  assert.deepEqual(JSON.parse(result.stdout), { ok: false, errors: ['unsupported maxRisk: bogus'], candidates: [] });
});
test('cli rejects a catalog action with a missing risk', () => {
  const catalogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-router-catalog-'));
  try {
    fs.writeFileSync(path.join(catalogDir, 'malformed.json'), JSON.stringify({
      id: 'malformed',
      actions: [{ id: 'missing', keywords: ['do it'] }]
    }));
    const result = spawnSync('node',['src/cli.js','plan','do it','--catalog',catalogDir],{encoding:'utf8'});
    assert.equal(result.status, 2);
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: false,
      errors: ['unsupported catalog risk for malformed.missing: missing'],
      candidates: []
    });
  } finally {
    fs.rmSync(catalogDir, { recursive: true, force: true });
  }
});
test('cli emits JSON for malformed catalog arrays', () => {
  const catalogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-router-catalog-'));
  try {
    fs.writeFileSync(path.join(catalogDir, 'malformed.json'), JSON.stringify({
      id: 'malformed',
      actions: [{ id: 'create', risk: 'internal_write', keywords: 'create', requiredFields: ['title', 7] }]
    }));
    const result = spawnSync('node',['src/cli.js','plan','create','--catalog',catalogDir],{encoding:'utf8'});
    assert.equal(result.status, 2);
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: false,
      errors: [
        'catalog connector[0].actions[0].keywords must be an array of non-empty strings',
        'catalog connector[0].actions[0].requiredFields must be an array of non-empty strings'
      ],
      candidates: []
    });
  } finally {
    fs.rmSync(catalogDir, { recursive: true, force: true });
  }
});
test('cli emits structured JSON for duplicate catalog identifiers', () => {
  const catalogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-router-catalog-'));
  try {
    fs.writeFileSync(path.join(catalogDir, 'first.json'), JSON.stringify({
      id: 'duplicate',
      actions: [{ id: 'run', risk: 'read', keywords: ['run'] }]
    }));
    fs.writeFileSync(path.join(catalogDir, 'second.json'), JSON.stringify({
      id: 'duplicate',
      actions: [{ id: 'run', risk: 'public_publish', keywords: ['run'] }]
    }));
    const result = spawnSync('node', ['src/cli.js', 'plan', 'run', '--catalog', catalogDir, '--max-risk', 'read'], { encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: false,
      errors: ['catalog connector[1].id duplicates catalog connector[0].id: duplicate'],
      candidates: []
    });
  } finally {
    fs.rmSync(catalogDir, { recursive: true, force: true });
  }
});
test('cli accepts missing and valid optional catalog arrays', () => {
  const catalogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-router-catalog-'));
  try {
    fs.writeFileSync(path.join(catalogDir, 'valid.json'), JSON.stringify({
      id: 'valid',
      actions: [
        { id: 'list', risk: 'read' },
        { id: 'create', risk: 'draft', keywords: ['create'], requiredFields: ['title'] }
      ]
    }));
    const result = spawnSync('node',[
      'src/cli.js', 'plan', 'create', '--catalog', catalogDir,
      '--fields', 'fixtures/fields/crm-task.json', '--max-risk', 'draft'
    ],{encoding:'utf8'});
    assert.equal(result.status, 0);
    assert.equal(JSON.parse(result.stdout).ok, true);
  } finally {
    fs.rmSync(catalogDir, { recursive: true, force: true });
  }
});
test('cli validates an approval-aware public publish plan', () => {
  const result = spawnSync('node',['src/cli.js','validate','fixtures/plans/social-post-plan.json','--catalog','fixtures/connectors'],{encoding:'utf8'});
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, errors: [] });
});
test('cli emits structured JSON for malformed stored plans', () => {
  for (const [contents, errors] of [
    ['null', ['plan must be an object']],
    ['{"action":null}', ['plan.action must be an object']],
    ['{"action":{"fields":[]}}', ['plan.action.fields must be an object']]
  ]) {
    const planDir = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-router-plan-'));
    try {
      const planFile = path.join(planDir, 'plan.json');
      fs.writeFileSync(planFile, contents);
      const result = spawnSync('node', ['src/cli.js', 'validate', planFile, '--catalog', 'fixtures/connectors'], { encoding: 'utf8' });
      assert.equal(result.status, 2);
      assert.equal(result.stderr, '');
      assert.deepEqual(JSON.parse(result.stdout), { ok: false, errors });
    } finally {
      fs.rmSync(planDir, { recursive: true, force: true });
    }
  }
});
test('cli exits nonzero when blocked by risk', () => { const r=spawnSync('node',['src/cli.js','plan','publish social post','--catalog','fixtures/connectors','--fields','fixtures/fields/social.json'],{encoding:'utf8'}); assert.equal(r.status,2); });
test('cli rejects pending and accepts approved stored write plans', () => {
  const pending=spawnSync('node',['src/cli.js','validate','fixtures/plans/social-pending-plan.json','--catalog','fixtures/connectors'],{encoding:'utf8'});
  const approved=spawnSync('node',['src/cli.js','validate','fixtures/plans/social-approved-plan.json','--catalog','fixtures/connectors'],{encoding:'utf8'});
  assert.equal(pending.status,2); assert.match(pending.stdout,/approval not granted/);
  assert.equal(approved.status,0);
});
test('cli help exits cleanly', () => { const r=spawnSync('node',['src/cli.js','--help'],{encoding:'utf8'}); assert.equal(r.status,0); assert.match(r.stdout,/Usage: connector-router/); });
test('cli version prints package version', () => { const pkg=JSON.parse(fs.readFileSync('package.json','utf8')); const r=spawnSync('node',['src/cli.js','--version'],{encoding:'utf8'}); assert.equal(r.status,0); assert.equal(r.stdout.trim(),pkg.version); });
for (const { name, args, message } of [
  { name: 'unknown option', args: ['plan', 'intent', '--typo', 'value'], message: 'unknown option for plan: --typo' },
  { name: 'unexpected positional argument', args: ['validate', 'fixtures/plans/crm-task-plan.json', 'extra.json'], message: 'unexpected positional argument: extra.json' },
  { name: 'duplicate option', args: ['plan', 'intent', '--catalog', 'one', '--catalog', 'two'], message: 'duplicate option: --catalog' },
  { name: 'missing option value', args: ['validate', 'fixtures/plans/crm-task-plan.json', '--catalog'], message: 'missing value for --catalog' }
]) {
  test(`cli rejects ${name} with actionable usage`, () => {
    const result = spawnSync('node', ['src/cli.js', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(result.stderr, /Usage: connector-router <command>/);
  });
}

test('declared Node engine range includes the supported CI baseline and excludes the prior major', () => {
  const { engines } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  assert.ok(engines?.node, 'package.json must declare its Node engine range');
  assert.match(engines.node, /^>=\s*20(?:\.0\.0)?$/);
  assert.ok(engines.node.includes('20'), 'Node 20 must remain the declared minimum supported major');
});
