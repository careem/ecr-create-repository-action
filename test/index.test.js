'use strict';

const test = require('ava');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

const { buildOrgPolicy, buildAccountPolicy, DEFAULT_LIFECYCLE_POLICY, lifecyclePolicyText } = require('../index');

// ─── Pure function tests (no mocking needed) ──────────────────────────────────

test('buildOrgPolicy returns AllowOrgWidePull and LambdaECRImageRetrievalPolicy statements', (t) => {
  const policy = buildOrgPolicy('o-0xh5ns90gb');

  t.is(policy.Version, '2008-10-17');
  t.is(policy.Statement.length, 2);

  const pullStmt = policy.Statement.find((s) => s.Sid === 'AllowOrgWidePull');
  t.truthy(pullStmt);
  t.is(pullStmt.Effect, 'Allow');
  t.is(pullStmt.Principal, '*');
  t.is(pullStmt.Condition.StringEquals['aws:PrincipalOrgID'], 'o-0xh5ns90gb');
  t.deepEqual(pullStmt.Action, [
    'ecr:BatchCheckLayerAvailability',
    'ecr:BatchGetImage',
    'ecr:GetDownloadUrlForLayer',
  ]);

  const lambdaStmt = policy.Statement.find((s) => s.Sid === 'LambdaECRImageRetrievalPolicy');
  t.truthy(lambdaStmt);
  t.is(lambdaStmt.Effect, 'Allow');
  t.is(lambdaStmt.Principal.Service, 'lambda.amazonaws.com');
  t.is(lambdaStmt.Condition.StringEquals['aws:PrincipalOrgID'], 'o-0xh5ns90gb');
});

test('buildOrgPolicy uses the org-id passed in, not a hardcoded value', (t) => {
  const policy = buildOrgPolicy('o-differentorgid');
  t.is(policy.Statement[0].Condition.StringEquals['aws:PrincipalOrgID'], 'o-differentorgid');
});

test('buildAccountPolicy returns AllowCrossAccountPull and Lambda statements', (t) => {
  const { policy } = buildAccountPolicy('111111111111,222222222222');

  t.is(policy.Version, '2008-10-17');
  t.is(policy.Statement.length, 2);

  const pullStmt = policy.Statement.find((s) => s.Sid === 'AllowCrossAccountPull');
  t.truthy(pullStmt);
  t.is(pullStmt.Effect, 'Allow');
  t.deepEqual(pullStmt.Principal.AWS, [
    'arn:aws:iam::111111111111:root',
    'arn:aws:iam::222222222222:root',
  ]);

  const lambdaStmt = policy.Statement.find((s) => s.Sid === 'LambdaECRImageRetrievalPolicy');
  t.truthy(lambdaStmt);
  t.is(lambdaStmt.Principal.Service, 'lambda.amazonaws.com');
  t.deepEqual(lambdaStmt.Condition.StringLike['aws:sourceArn'], [
    'arn:aws:lambda:eu-west-1:111111111111:function:*',
    'arn:aws:lambda:eu-west-1:222222222222:function:*',
  ]);
});

test('buildAccountPolicy trims whitespace from account IDs', (t) => {
  const { policy } = buildAccountPolicy(' 111111111111 , 222222222222 ');
  const pullStmt = policy.Statement.find((s) => s.Sid === 'AllowCrossAccountPull');
  t.deepEqual(pullStmt.Principal.AWS, [
    'arn:aws:iam::111111111111:root',
    'arn:aws:iam::222222222222:root',
  ]);
});

test('buildAccountPolicy sorts principals deterministically', (t) => {
  const { policy } = buildAccountPolicy('999999999999,111111111111,555555555555');
  const pullStmt = policy.Statement.find((s) => s.Sid === 'AllowCrossAccountPull');
  t.deepEqual(pullStmt.Principal.AWS, [
    'arn:aws:iam::111111111111:root',
    'arn:aws:iam::555555555555:root',
    'arn:aws:iam::999999999999:root',
  ]);
});

test('buildAccountPolicy returns empty principals array for empty input', (t) => {
  const { principals } = buildAccountPolicy('');
  t.deepEqual(principals, ['arn:aws:iam:::root']);
});

// ─── executeGitHubAction tests (ECR + core mocked) ───────────────────────────

const makeEcrMock = (overrides = {}) => ({
  send: sinon.stub().resolves(),
  getRepositoryPolicy: sinon.stub().rejects({ name: 'RepositoryPolicyNotFoundException' }),
  ...overrides,
});

const makeCoreMock = (inputs = {}) => ({
  getInput: sinon.stub().callsFake((name) => inputs[name] ?? ''),
  setOutput: sinon.stub(),
  setFailed: sinon.stub(),
  info: sinon.stub(),
  warning: sinon.stub(),
});

const makeAction = (coreMock, ecrMock) => {
  const ECRClass = class {
    constructor() {
      this.send = ecrMock.send;
      this.getRepositoryPolicy = ecrMock.getRepositoryPolicy;
    }
  };
  return proxyquire('../index', {
    '@actions/core': coreMock,
    '@aws-sdk/client-ecr': {
      ECR: ECRClass,
      DescribeRepositoriesCommand: class {},
      CreateRepositoryCommand: class {},
      PutLifecyclePolicyCommand: class { constructor(p) { this.input = p; } },
      SetRepositoryPolicyCommand: class { constructor(p) { this.input = p; } },
    },
  });
};

test('executeGitHubAction fails fast when allow-org-pull=true but org-id is missing', async (t) => {
  const core = makeCoreMock({ 'allow-org-pull': 'true', 'org-id': '' });
  const ecr = makeEcrMock({
    send: sinon.stub().resolves({ repositories: [{ repositoryName: 'r', repositoryArn: 'a', repositoryUri: 'u' }] }),
  });
  const { executeGitHubAction } = makeAction(core, ecr);

  await executeGitHubAction();

  t.true(core.setFailed.calledOnce);
  t.true(core.setFailed.calledWith("'org-id' is required when 'allow-org-pull' is true."));
});

test('executeGitHubAction applies org-wide policy when allow-org-pull=true', async (t) => {
  const core = makeCoreMock({ 'allow-org-pull': 'true', 'org-id': 'o-0xh5ns90gb', 'ecr-name': 'my-repo' });
  const sendStub = sinon.stub().resolves({
    repositories: [{ repositoryName: 'my-repo', repositoryArn: 'arn', repositoryUri: 'uri' }],
  });
  const ecr = makeEcrMock({ send: sendStub });
  const { executeGitHubAction } = makeAction(core, ecr);

  await executeGitHubAction();

  t.false(core.setFailed.called);

  // Last send() call is SetRepositoryPolicyCommand
  const policyCall = sendStub.args.find((args) => args[0].input?.policyText);
  t.truthy(policyCall, 'SetRepositoryPolicyCommand was called');

  const policy = JSON.parse(policyCall[0].input.policyText);
  t.is(policy.Statement.length, 2);

  const pullStmt = policy.Statement.find((s) => s.Sid === 'AllowOrgWidePull');
  t.truthy(pullStmt);
  t.is(pullStmt.Condition.StringEquals['aws:PrincipalOrgID'], 'o-0xh5ns90gb');
  t.is(pullStmt.Principal, '*');

  const lambdaStmt = policy.Statement.find((s) => s.Sid === 'LambdaECRImageRetrievalPolicy');
  t.truthy(lambdaStmt);
  t.is(lambdaStmt.Principal.Service, 'lambda.amazonaws.com');
  t.is(lambdaStmt.Condition.StringEquals['aws:PrincipalOrgID'], 'o-0xh5ns90gb');
});

test('executeGitHubAction applies per-account policy when allow-org-pull=false', async (t) => {
  const core = makeCoreMock({
    'allow-org-pull': 'false',
    'pull-account-ids': '111111111111,222222222222',
    'ecr-name': 'my-repo',
  });
  const sendStub = sinon.stub().resolves({
    repositories: [{ repositoryName: 'my-repo', repositoryArn: 'arn', repositoryUri: 'uri' }],
  });
  const ecr = makeEcrMock({ send: sendStub });
  const { executeGitHubAction } = makeAction(core, ecr);

  await executeGitHubAction();

  t.false(core.setFailed.called);

  const policyCall = sendStub.args.find((args) => args[0].input?.policyText);
  t.truthy(policyCall, 'SetRepositoryPolicyCommand was called');

  const policy = JSON.parse(policyCall[0].input.policyText);
  const pullStmt = policy.Statement.find((s) => s.Sid === 'AllowCrossAccountPull');
  t.truthy(pullStmt);
  t.deepEqual(pullStmt.Principal.AWS, [
    'arn:aws:iam::111111111111:root',
    'arn:aws:iam::222222222222:root',
  ]);
});

test('executeGitHubAction skips policy update when policy is unchanged', async (t) => {
  const orgPolicy = buildOrgPolicy('o-0xh5ns90gb');
  const core = makeCoreMock({ 'allow-org-pull': 'true', 'org-id': 'o-0xh5ns90gb', 'ecr-name': 'my-repo' });
  const sendStub = sinon.stub().resolves({
    repositories: [{ repositoryName: 'my-repo', repositoryArn: 'arn', repositoryUri: 'uri' }],
  });
  const ecr = makeEcrMock({
    send: sendStub,
    // Return the same policy that would be generated — no update needed
    getRepositoryPolicy: sinon.stub().resolves({ policyText: JSON.stringify(orgPolicy) }),
  });
  const { executeGitHubAction } = makeAction(core, ecr);

  await executeGitHubAction();

  const policyUpdateCalled = sendStub.args.some((args) => args[0].input?.policyText);
  t.false(policyUpdateCalled, 'SetRepositoryPolicyCommand should not be called when policy is unchanged');
});

// ─── Lifecycle policy on new repositories ─────────────────────────────────────

test('lifecyclePolicyText defaults to the Phase 2 policy, accepts none and custom JSON', (t) => {
  const policy = JSON.parse(lifecyclePolicyText(''));
  t.deepEqual(policy, DEFAULT_LIFECYCLE_POLICY);
  const [untagged, tagged] = policy.rules;
  t.deepEqual(untagged.selection, { tagStatus: 'untagged', countType: 'sinceImagePushed', countUnit: 'days', countNumber: 7 });
  t.deepEqual(tagged.selection, { tagStatus: 'tagged', tagPatternList: ['*'], countType: 'imageCountMoreThan', countNumber: 300 });

  t.is(lifecyclePolicyText(' none '), null);
  t.is(lifecyclePolicyText('NONE'), null);
  const custom = '{"rules":[{"rulePriority":1,"selection":{"tagStatus":"any","countType":"imageCountMoreThan","countNumber":50},"action":{"type":"expire"}}]}';
  t.is(lifecyclePolicyText(` ${custom} `), custom);
  t.throws(() => lifecyclePolicyText('{not json'));
});

test('lifecyclePolicyText rejects JSON that is not a policy object', (t) => {
  for (const input of ['123', 'true', 'null', '"none"', '[]', '{}', '{"rule":[]}', '{"rules":{}}', '{"rules":[]}']) {
    t.throws(() => lifecyclePolicyText(input), { message: /"rules" array/ }, input);
  }
});

// Describe says the repository doesn't exist, so the action creates it.
const newRepoSend = () => {
  const send = sinon.stub();
  send.onCall(0).rejects({ name: 'RepositoryNotFoundException' });
  send.onCall(1).resolves({ repository: { repositoryName: 'new-repo', repositoryArn: 'arn', repositoryUri: 'uri' } });
  send.resolves({});
  return send;
};
const lifecycleCalls = (send) => send.args.filter((args) => args[0].input?.lifecyclePolicyText);

test('executeGitHubAction sets the default lifecycle policy on a new repository', async (t) => {
  const core = makeCoreMock({ 'ecr-name': 'new-repo', 'pull-account-ids': '111111111111' });
  const send = newRepoSend();
  const { executeGitHubAction } = makeAction(core, makeEcrMock({ send }));

  await executeGitHubAction();

  t.false(core.setFailed.called);
  const calls = lifecycleCalls(send);
  t.is(calls.length, 1);
  t.is(calls[0][0].input.repositoryName, 'new-repo');
  t.deepEqual(JSON.parse(calls[0][0].input.lifecyclePolicyText), DEFAULT_LIFECYCLE_POLICY);
  t.true(core.setOutput.calledWith('ecr-name', 'new-repo'));
});

test('executeGitHubAction sets a custom lifecycle policy on a new repository', async (t) => {
  const custom = '{"rules":[{"rulePriority":1,"selection":{"tagStatus":"any","countType":"imageCountMoreThan","countNumber":50},"action":{"type":"expire"}}]}';
  const core = makeCoreMock({ 'ecr-name': 'new-repo', 'lifecycle-policy': custom });
  const send = newRepoSend();
  const { executeGitHubAction } = makeAction(core, makeEcrMock({ send }));

  await executeGitHubAction();

  t.is(lifecycleCalls(send)[0][0].input.lifecyclePolicyText, custom);
});

test('executeGitHubAction sets no lifecycle policy when lifecycle-policy is none', async (t) => {
  const core = makeCoreMock({ 'ecr-name': 'new-repo', 'lifecycle-policy': 'none' });
  const send = newRepoSend();
  const { executeGitHubAction } = makeAction(core, makeEcrMock({ send }));

  await executeGitHubAction();

  t.false(core.setFailed.called);
  t.is(lifecycleCalls(send).length, 0);
});

test('executeGitHubAction does not touch the lifecycle policy of an existing repository', async (t) => {
  const core = makeCoreMock({ 'ecr-name': 'my-repo', 'pull-account-ids': '111111111111' });
  const send = sinon.stub().resolves({ repositories: [{ repositoryName: 'my-repo', repositoryArn: 'arn', repositoryUri: 'uri' }] });
  const { executeGitHubAction } = makeAction(core, makeEcrMock({ send }));

  await executeGitHubAction();

  t.is(lifecycleCalls(send).length, 0);
});

test('executeGitHubAction warns and carries on when the lifecycle policy cannot be set', async (t) => {
  const core = makeCoreMock({ 'ecr-name': 'new-repo', 'pull-account-ids': '111111111111' });
  const send = newRepoSend();
  send.onCall(2).rejects({ name: 'AccessDeniedException', message: 'not allowed' });
  const { executeGitHubAction } = makeAction(core, makeEcrMock({ send }));

  await executeGitHubAction();

  t.false(core.setFailed.called);
  t.true(core.warning.calledOnce);
  t.regex(core.warning.firstCall.args[0], /AccessDeniedException/);
  t.truthy(send.args.find((args) => args[0].input?.policyText), 'the repository policy is still set');
  t.true(core.setOutput.calledWith('ecr-uri', 'uri'));
});

// ECR reports a policy it rejects as a thrown InvalidParameterException, not in the response.
test('executeGitHubAction warns with the reason when ECR rejects the lifecycle policy', async (t) => {
  const custom = '{"rules":[{"rulePriority":1,"selection":{"tagStatus":"any","countType":"bogus","countNumber":1},"action":{"type":"expire"}}]}';
  const core = makeCoreMock({ 'ecr-name': 'new-repo', 'lifecycle-policy': custom });
  const send = newRepoSend();
  send.onCall(2).rejects({ name: 'InvalidParameterException', message: 'Lifecycle policy validation failure' });
  const { executeGitHubAction } = makeAction(core, makeEcrMock({ send }));

  await executeGitHubAction();

  t.false(core.setFailed.called);
  t.true(core.warning.calledOnce);
  t.regex(core.warning.firstCall.args[0], /InvalidParameterException: Lifecycle policy validation failure/);
  t.regex(core.warning.firstCall.args[0], /Later runs don't retry/);
  t.true(core.setOutput.calledWith('ecr-uri', 'uri'));
});

test('executeGitHubAction fails before calling ECR when lifecycle-policy is JSON but not a policy', async (t) => {
  const core = makeCoreMock({ 'ecr-name': 'new-repo', 'lifecycle-policy': '[]' });
  const send = newRepoSend();
  const { executeGitHubAction } = makeAction(core, makeEcrMock({ send }));

  await executeGitHubAction();

  t.true(core.setFailed.calledOnce);
  t.regex(core.setFailed.firstCall.args[0], /'lifecycle-policy' must be empty, 'none' or a JSON lifecycle policy: expected a JSON object with a non-empty "rules" array/);
  t.false(send.called);
});

test('executeGitHubAction says that a custom lifecycle policy is not applied to an existing repository', async (t) => {
  const custom = '{"rules":[{"rulePriority":1,"selection":{"tagStatus":"any","countType":"imageCountMoreThan","countNumber":50},"action":{"type":"expire"}}]}';
  const core = makeCoreMock({ 'ecr-name': 'my-repo', 'pull-account-ids': '111111111111', 'lifecycle-policy': custom });
  const send = sinon.stub().resolves({ repositories: [{ repositoryName: 'my-repo', repositoryArn: 'arn', repositoryUri: 'uri' }] });
  const { executeGitHubAction } = makeAction(core, makeEcrMock({ send }));

  await executeGitHubAction();

  t.false(core.setFailed.called);
  t.is(lifecycleCalls(send).length, 0);
  t.true(core.info.calledWithMatch(/'lifecycle-policy' is not applied/));
});

test('executeGitHubAction fails before calling ECR when lifecycle-policy is not JSON', async (t) => {
  const core = makeCoreMock({ 'ecr-name': 'new-repo', 'lifecycle-policy': '{not json' });
  const send = newRepoSend();
  const { executeGitHubAction } = makeAction(core, makeEcrMock({ send }));

  await executeGitHubAction();

  t.true(core.setFailed.calledOnce);
  t.regex(core.setFailed.firstCall.args[0], /'lifecycle-policy' must be empty, 'none' or a JSON lifecycle policy/);
  t.false(send.called);
});
